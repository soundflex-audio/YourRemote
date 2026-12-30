#![allow(non_snake_case)]
//! LV1 WMSD v6 control-surface DLL hosting YourRemote's embedded HTTPS + WebTransport + WS server.
//!
//! Exports the exact 18 `WMSD_*` C functions expected by eMotion LV1's
//! `WCMixerCore::LoadSurfaceDrivers` loader (DLL filename must end with `Control.dll`).

mod lv1_mixer;
mod win_safe;

use std::ffi::c_void;
use std::fs::OpenOptions;
use std::io::Write;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use yourremote_core::{parse_wmsd_topology, MixerBackend, MixerStore, ProbeState};
use yourremote_server::YourRemoteServerHandle;

use crate::lv1_mixer::Lv1Bridge;

const WMSD_INTERFACE_VERSION: i32 = 6;
const DEFAULT_PORT: u16 = 19460;
const TOPOLOGY_SCAN_BYTES: usize = 32 * 8;

/// Static controller sentinel returned to LV1 from `WMSD_CreateControllerForType`.
static CONTROLLER_SENTINEL: usize = 0x5952_4D54; // "YRMT"

struct DriverRuntime {
    probe: Arc<ProbeState>,
    store: Arc<MixerStore>,
    bridge: Arc<Lv1Bridge>,
    log_lock: Mutex<()>,
    log_path: String,
    server: Mutex<Option<YourRemoteServerHandle>>,
}

static RUNTIME: OnceLock<DriverRuntime> = OnceLock::new();

fn runtime() -> &'static DriverRuntime {
    RUNTIME.get_or_init(|| {
        let log_path = std::env::temp_dir()
            .join("yourremote_lv1.log")
            .to_string_lossy()
            .into_owned();
        let probe = Arc::new(ProbeState::new(log_path.clone()));
        let store = Arc::new(MixerStore::new());
        let bridge = Arc::new(Lv1Bridge::new(Arc::clone(&store), log_line));
        DriverRuntime {
            probe,
            store,
            bridge,
            log_lock: Mutex::new(()),
            log_path,
            server: Mutex::new(None),
        }
    })
}

pub(crate) fn log_line(msg: &str) {
    let rt = runtime();
    let _guard = rt.log_lock.lock().ok();
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&rt.log_path)
    {
        let _ = writeln!(file, "[{secs}] {msg}");
    }
}

fn resolve_port() -> u16 {
    std::env::var("YOURREMOTE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_PORT)
}

fn write_cstr_slot(base: *mut u8, offset: usize, max_len: usize, text: &str) {
    if base.is_null() || max_len == 0 {
        return;
    }
    unsafe {
        let dst = base.add(offset);
        std::ptr::write_bytes(dst, 0, max_len);
        let bytes = text.as_bytes();
        let copy_len = bytes.len().min(max_len - 1);
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, copy_len);
    }
}

fn guard_ffi<T: Default, F: FnOnce() -> T>(name: &str, f: F) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(val) => val,
        Err(_) => {
            log_line(&format!("PANIC caught at FFI boundary in {name}"));
            T::default()
        }
    }
}

// ---------------------------------------------------------------------------
// Required WMSD v6 Exports (18 functions, verified against MIDI_Control.dll)
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn WMSD_QueryInterfaceVersion() -> i32 {
    guard_ffi("WMSD_QueryInterfaceVersion", || {
        log_line("WMSD_QueryInterfaceVersion -> 6");
        WMSD_INTERFACE_VERSION
    })
}

#[no_mangle]
pub extern "C" fn WMSD_GetAvailableControllerInfo(info: *mut u8) -> i32 {
    guard_ffi("WMSD_GetAvailableControllerInfo", || {
        log_line(&format!(
            "WMSD_GetAvailableControllerInfo(info={:p})",
            info
        ));
        if info.is_null() || !win_safe::is_writable(info, 0x201) {
            return -1;
        }
        write_cstr_slot(info, 0x000, 0x80, "YourRemote");
        write_cstr_slot(info, 0x080, 0x80, "Surface");
        write_cstr_slot(info, 0x100, 0x80, "YourRemote");
        unsafe {
            *info.add(0x200) = 1;
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_TestControllerForType(
    a: usize,
    b: usize,
    c: usize,
    d: usize,
) -> i32 {
    guard_ffi("WMSD_TestControllerForType", || {
        log_line(&format!(
            "WMSD_TestControllerForType({:#x}, {:#x}, {:#x}, {:#x}) -> 0",
            a, b, c, d
        ));
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_CreateControllerForType(
    a: usize,
    b: usize,
    c: usize,
    d: usize,
    e: usize,
    f: usize,
) -> *mut c_void {
    guard_ffi("WMSD_CreateControllerForType", || {
        let rt = runtime();
        log_line(&format!(
            "WMSD_CreateControllerForType(a={:#x}, core={:#x}, api={:#x}, d={:#x}, topo={:#x}, f={:#x})",
            a, b, c, d, e, f
        ));

        // Copy the 7 host callback pointers immediately (LV1 passes `c` on stack).
        let mut copied_api = [0usize; 7];
        let api_ptr = c as *const usize;
        let api_bytes = 7 * std::mem::size_of::<usize>();
        if c != 0 && win_safe::is_readable(api_ptr as *const u8, api_bytes) {
            unsafe {
                std::ptr::copy_nonoverlapping(
                    api_ptr.cast::<u8>(),
                    copied_api.as_mut_ptr().cast::<u8>(),
                    api_bytes,
                );
            }
            let non_null = copied_api.iter().filter(|&&p| p != 0).count();
            rt.probe.set_host_api_slots(non_null);
            log_line(&format!(
                "Copied host API table ({non_null}/7 non-null): {:x?}",
                copied_api
            ));
        }

        // Parse LV1 track topology snapshot and queue real strip polling on LV1 callback thread.
        let mut groups = Vec::new();
        let topo_ptr = e as *const u8;
        if e != 0 && win_safe::is_readable(topo_ptr, TOPOLOGY_SCAN_BYTES) {
            let slice = unsafe { std::slice::from_raw_parts(topo_ptr, TOPOLOGY_SCAN_BYTES) };
            groups = parse_wmsd_topology(slice);
            log_line(&format!(
                "Parsed LV1 topology ({} groups): {:?}",
                groups.len(),
                groups
            ));
            rt.probe.set_topology(groups.clone());
        } else {
            log_line("Topology pointer not readable or null");
        }

        rt.bridge.attach_host(b, copied_api, &groups);
        rt.probe.set_controller_active(true);

        if let Ok(mut srv) = rt.server.lock() {
            if srv.is_none() {
                let port = resolve_port();
                #[cfg(feature = "dev-local-ui")]
                let ui_override_dir = win_safe::current_module_dir();
                #[cfg(not(feature = "dev-local-ui"))]
                let ui_override_dir: Option<std::path::PathBuf> = None;

                if let Some(ref dir) = ui_override_dir {
                    log_line(&format!(
                        "dev-local-ui enabled: checking {} for YourRemote.html / index.html",
                        dir.display()
                    ));
                }

                match YourRemoteServerHandle::start_with_ui_dir(
                    port,
                    Arc::clone(&rt.probe),
                    Arc::clone(&rt.store),
                    Arc::clone(&rt.bridge) as Arc<dyn MixerBackend>,
                    win_safe::lower_current_thread_priority,
                    ui_override_dir,
                ) {
                    Ok(handle) => {
                        rt.bridge.attach_publisher(handle.publisher());
                        log_line(&format!(
                            "YourRemote HTTPS+WT+WS server listening on https://127.0.0.1:{} (cert sha256={})",
                            handle.port(),
                            handle.cert_sha256_hex(),
                        ));
                        *srv = Some(handle);
                    }
                    Err(err) => {
                        log_line(&format!(
                            "Failed to start YourRemote server on port {port}: {err}"
                        ));
                    }
                }
            }
        }

        (&CONTROLLER_SENTINEL as *const usize) as *mut c_void
    })
}

#[no_mangle]
pub extern "C" fn WMSD_DestroyController(
    ctl: usize,
    b: usize,
    c: usize,
    d: usize,
) -> isize {
    guard_ffi("WMSD_DestroyController", || {
        log_line(&format!(
            "WMSD_DestroyController(ctl={:#x}, {:#x}, {:#x}, {:#x})",
            ctl, b, c, d
        ));
        let rt = runtime();
        rt.probe.set_controller_active(false);
        rt.bridge.detach_host();
        if let Ok(mut srv) = rt.server.lock() {
            if let Some(handle) = srv.take() {
                handle.stop();
                log_line("YourRemote server stopped cleanly");
            }
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_InitControllerForType(
    ctl: usize,
    b: usize,
    c: usize,
    d: usize,
) -> isize {
    guard_ffi("WMSD_InitControllerForType", || {
        log_line(&format!(
            "WMSD_InitControllerForType(ctl={:#x}, {:#x}, {:#x}, {:#x})",
            ctl, b, c, d
        ));
        runtime().bridge.mark_initialized();
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_GetTypeForController(
    ctl: usize,
    b: usize,
    c: usize,
    d: usize,
) -> isize {
    guard_ffi("WMSD_GetTypeForController", || {
        log_line(&format!(
            "WMSD_GetTypeForController(ctl={:#x}, {:#x}, {:#x}, {:#x})",
            ctl, b, c, d
        ));
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_IdentifyController(
    ctl: usize,
    b: usize,
    c: usize,
    d: usize,
) -> isize {
    guard_ffi("WMSD_IdentifyController", || {
        log_line(&format!(
            "WMSD_IdentifyController(ctl={:#x}, {:#x}, {:#x}, {:#x})",
            ctl, b, c, d
        ));
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_ShowConfigWindow(
    ctl: usize,
    b: usize,
    c: usize,
    d: usize,
) -> isize {
    guard_ffi("WMSD_ShowConfigWindow", || {
        let count = runtime().probe.record_config_window();
        log_line(&format!(
            "WMSD_ShowConfigWindow #{count} (ctl={:#x}, {:#x}, {:#x}, {:#x})",
            ctl, b, c, d
        ));
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_LockConfigWindow(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_LockConfigWindow", || 0)
}

#[no_mangle]
pub extern "C" fn WMSD_UnlockConfigWindow(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_UnlockConfigWindow", || 0)
}

#[no_mangle]
pub extern "C" fn WMSD_GetPreset(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_GetPreset", || 0)
}

#[no_mangle]
pub extern "C" fn WMSD_SetPreset(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_SetPreset", || 0)
}

#[no_mangle]
pub extern "C" fn WMSD_MixerParamWasChanged(
    _ctl: usize,
    b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_MixerParamWasChanged", || {
        let rt = runtime();
        let mut param_id = None;
        let pm = b as *const u8;
        if b != 0 && win_safe::is_readable(pm, 0x40) {
            let id = unsafe { std::ptr::read_unaligned(pm.add(0x28) as *const u32) };
            param_id = Some(id);
            match id {
                0x1b7a => rt.bridge.on_meters_batch(pm),
                1 => rt.bridge.on_cur_scene_param(pm),
                9 => rt.bridge.on_scene_dirty_param(pm),
                0 | 2 | 3 | 4 | 5 | 10 | 11 | 0xbbe => rt.bridge.mark_scenes_dirty(),
                1003 | 1004 => rt.bridge.mark_show_filters_dirty(),
                2001 | 2004 | 2014 | 2019 => rt.bridge.mark_session_dirty(),
                4002 | 4003 | 4005 | 4015 | 4019 | 4027 | 7056 => {
                    rt.bridge.mark_mixer_settings_dirty()
                }
                6001 | 6004 | 6029 | 7004 | 7030 => rt.bridge.mark_health_dirty(),
                0x2329 | 0x232b => rt.bridge.mark_patch_dirty(true),
                4014 | 4018 => rt.bridge.on_cue_param_changed(id, pm),
                _ => {}
            }
        }
        // Only drain host write/query queues on LV1's periodic heartbeat/meter timer
        // callbacks (0x1b93 / 0x1b7a). Other param notifications fire synchronously on
        // the track/job worker thread that changed the param, where re-entering
        // SetMixerParam/SetMixerControl can deadlock that worker.
        if matches!(param_id, Some(0x1b93 | 0x1b7a)) {
            rt.bridge.on_driver_tick();
        }
        let total = rt.probe.record_param_changed(param_id);
        if total <= 5 || total % 5000 == 0 {
            log_line(&format!(
                "WMSD_MixerParamWasChanged #{total} param_id={:?}",
                param_id.map(|id| format!("0x{id:x}"))
            ));
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_ControllerDisplayUpdate(
    _ctl: usize,
    b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_ControllerDisplayUpdate", || {
        let rt = runtime();
        let total = rt.probe.record_display_update();
        if b != 0 {
            rt.bridge.on_display_update(b as *const u8);
        }
        if total <= 5 || total % 500 == 0 {
            log_line(&format!("WMSD_ControllerDisplayUpdate #{total}"));
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_MixerMessageSent(
    _ctl: usize,
    b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_MixerMessageSent", || {
        if b != 0 {
            runtime().bridge.on_mixer_message(b as *const u8);
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_MixerAssignmentsChanged(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_MixerAssignmentsChanged", || {
        let rt = runtime();
        let total = rt.probe.record_assignments_changed();
        if total <= 5 {
            log_line(&format!("WMSD_MixerAssignmentsChanged #{total}"));
        }
        rt.bridge.mark_patch_dirty(false);
        rt.bridge.request_resync();
        0
    })
}

#[no_mangle]
pub extern "C" fn WMSD_CommandStatusUpdate(
    _ctl: usize,
    _b: usize,
    _c: usize,
    _d: usize,
) -> isize {
    guard_ffi("WMSD_CommandStatusUpdate", || 0)
}
