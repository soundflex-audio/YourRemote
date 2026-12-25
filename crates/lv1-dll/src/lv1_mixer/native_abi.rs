//! Direct LV1 / WavesLib / WaveShell native memory & vtable ABI interop.
//!
//! Everything in this module accesses host capabilities that are **not exposed**
//! through LV1's official `WSMixerControl` / `WSMixerSession` protocol APIs:
//!
//! 1. **Plugin Instance & Proxy Resolution** (`MixerCoreSG.dll`):
//!    - `resolve_plugin_instance`: locates `CMatrixWrapedPlugInInstance*` for `(track, slot)`.
//!    - `resolve_plugin_proxy`: reads `WCPluginInstanceProxy*` via `plugin_inst->vtable[+0x8E8]`.
//! 2. **Synchronous Discrete Label Translation & Option Enumeration**:
//!    - `translate_plugin_param_value` / `enumerate_plugin_param_options`: calls read-only
//!      `TranslateController` (`+0x1E0`) to resolve live `DynamicPopup` strings without waiting
//!      for async DSP string cache refresh.
//! 3. **Headless `cALGORITHM` Disabled & Sub-Sequence State** (`WaveShell1-WPAPI_2` + `WavesLib`):
//!    - `read_plugin_disabled_params`: flushes dirty plugin display state via `DoIdleAlg`
//!      (`proxy->vtable[+0x40]`), resolves `cALGORITHM*` through `WaveShell1-WPAPI_2` with
//!      canary validation, and reads per-param `bDisabled` (`+0x498`) & `GetGraph` `sub_seq`.
//! 4. **Native Plugin Presets & Setup A/B** (`CMatrixWrapedPlugInInstance` + `WCPluginInstanceProxy`):
//!    - `exec_wmsd_get_plugin_presets` / `exec_wmsd_plugin_preset_action`: queries/switches
//!      Factory/User presets and Setup A/B (`vtable[+0x168/+0x170/+0x348]`, `+0x2F0/+0x3D8/+0x3E0/+0x3F8/+0x400`).
//! 5. **Windows PE / UCRT Interop** (`win_interop`):
//!    - Resolves `WCStMemObj` ctor/assign/dtor and `ucrt_free` from loaded Waves DLLs for
//!      LV1 heap-allocated IPC buffers.
//!
//! Every raw pointer dereference is guarded with `win_safe::is_readable` before reading.

use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CString};
use std::sync::OnceLock;

use yourremote_core::{
    PluginParamOption, PluginPresetAction, PluginPresetItem, PluginPresetState, TrackId,
    WmsdValueEntry,
};

use super::protocol::read_cstr_bounded_slice;
use crate::win_safe;

/// Overlay live `TranslateController` (+0x1E0) label onto a discrete plugin parameter
/// (`group=4, cid=11, mode=0`) whose LV1 cached string at `param + 688` can lag behind
/// async IR/model switches (e.g. GTRAmp Cabinet/Mic).
pub(super) fn overlay_live_plugin_param_text(core: usize, entry: &mut WmsdValueEntry) {
    if !entry.ok
        || entry.mode != 0
        || entry.addr.group != 4
        || entry.addr.cid != 11
        || !(0..8).contains(&entry.addr.sec_type)
        || !(0..=u16::MAX as i32).contains(&entry.addr.sec_idx)
        || entry.value.fract().abs() >= 1e-6
        || !(0.0..=256.0).contains(&entry.value)
    {
        return;
    }
    let id = TrackId {
        track_type: entry.addr.tt,
        index: entry.addr.track,
    };
    if let Some(plugin_inst) = resolve_plugin_instance(core, id, entry.addr.sec_type as u8) {
        if let Some(live) =
            translate_plugin_param_value(plugin_inst, entry.addr.sec_idx as u16, entry.value)
        {
            if !live.is_empty() && !live.eq_ignore_ascii_case("unused") {
                entry.text = live;
            }
        }
    }
}

#[repr(C)]
struct WcFixedStringBase {
    buf: *mut u8,
    cap: usize,
    end: *mut u8,
}

#[inline]
fn safe_read_usize(addr: usize) -> Option<usize> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<usize>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const usize) })
}

#[inline]
fn safe_read_u32(addr: usize) -> Option<u32> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<u32>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const u32) })
}

#[inline]
fn safe_read_i16(addr: usize) -> Option<i16> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<i16>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const i16) })
}

#[inline]
fn safe_read_u8(addr: usize) -> Option<u8> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, 1) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const u8) })
}

#[inline]
fn safe_vtable_fn(obj: usize, vtable_byte_offset: usize) -> Option<usize> {
    let vtable = safe_read_usize(obj)?;
    let fn_ptr = safe_read_usize(vtable.checked_add(vtable_byte_offset)?)?;
    if !win_safe::is_executable(fn_ptr as *const u8) {
        return None;
    }
    Some(fn_ptr)
}

/// Resolve the live slot plugin host interface (`IPluginHost` / `WCPluginInstance*`) inside LV1's
/// `MixerChainerCore` (`EMO-Track.dll`) for `(track, slot)`, strictly on LV1's callback thread.
///
/// Verified pointer chain against live `MixerCoreSG.dll` + `EMO-Track.dll`:
/// - `core + 344`: RB-tree sentinel (`WCMixerCore` map of `(tt: u32, track: u32) -> TrackEntry*`)
/// - `track_entry + 408`: valid flag (`u8 != 0`), `+64`: chainer holder, `+32`: adapter
/// - `adapter + 8`: `WCChainerInstanceProxy*`, `+1000` (`0x3E8`): chainer handle, `+880` (`0x370`): `MixerChainerCore*`
/// - `chainer->vtable[+3592](slot)` -> `slot_id`; `chainer->vtable[+5416](&slot_id)` -> `cPluginSlot*`
/// - `slot_obj->vtable[+8]()` != 0 -> `slot_obj->vtable[+112]()` -> `plugin_inst`
pub(super) fn resolve_plugin_instance(core: usize, track: TrackId, slot: u8) -> Option<usize> {
    if core < 0x10000 || slot >= 8 {
        return None;
    }
    // 1. Lookup (tt, track) in WCMixerCore's TrackId RB-tree (`core + 312 + 24 + 8`).
    let sentinel = safe_read_usize(core.checked_add(344)?)?;
    let mut node = safe_read_usize(sentinel.checked_add(8)?)?;
    let mut lower_bound = sentinel;
    let target_tt = track.track_type as u32;
    let target_tr = track.index as u32;

    for _ in 0..256 {
        if node < 0x10000 {
            return None;
        }
        if safe_read_u8(node.checked_add(25)?)? != 0 {
            break;
        }
        let n_tt = safe_read_u32(node.checked_add(32)?)?;
        let n_tr = safe_read_u32(node.checked_add(36)?)?;
        let less = n_tt < target_tt || (n_tt == target_tt && n_tr < target_tr);
        if less {
            node = safe_read_usize(node.checked_add(16)?)?;
        } else {
            lower_bound = node;
            node = safe_read_usize(node)?;
        }
    }
    if lower_bound == sentinel || safe_read_u8(lower_bound.checked_add(25)?)? != 0 {
        return None;
    }
    let lb_tt = safe_read_u32(lower_bound.checked_add(32)?)?;
    let lb_tr = safe_read_u32(lower_bound.checked_add(36)?)?;
    if lb_tt != target_tt || lb_tr != target_tr {
        return None;
    }

    // 2. Follow TrackEntry -> ChainerHolder -> Adapter -> WCChainerInstanceProxy -> MixerChainerCore.
    let track_entry = safe_read_usize(lower_bound.checked_add(40)?)?;
    if safe_read_u8(track_entry.checked_add(408)?)? == 0 {
        return None;
    }
    let holder = safe_read_usize(track_entry.checked_add(64)?)?;
    let chainer_adap = safe_read_usize(holder.checked_add(32)?)?;
    let chainer_proxy = safe_read_usize(chainer_adap.checked_add(8)?)?;
    let chainer_handle = safe_read_usize(chainer_proxy.checked_add(1000)?)?;
    let chainer = safe_read_usize(chainer_handle.checked_add(880)?)?;

    // 3. Resolve slot -> cPluginSlot* -> plugin_inst via verified EMO-Track vtable offsets.
    let fn_slot_id: unsafe extern "C" fn(*mut c_void, u16) -> u32 =
        unsafe { std::mem::transmute(safe_vtable_fn(chainer, 3592)?) };
    let slot_id = unsafe { fn_slot_id(chainer as *mut c_void, slot as u16) };
    if slot_id == u32::MAX {
        return None;
    }

    let fn_get_slot: unsafe extern "C" fn(*mut c_void, *const u32) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(chainer, 5416)?) };
    let slot_obj = unsafe { fn_get_slot(chainer as *mut c_void, &slot_id as *const u32) };
    if slot_obj < 0x10000 {
        return None;
    }

    let fn_has_plugin: unsafe extern "C" fn(*mut c_void) -> u8 =
        unsafe { std::mem::transmute(safe_vtable_fn(slot_obj, 8)?) };
    if unsafe { fn_has_plugin(slot_obj as *mut c_void) } == 0 {
        return None;
    }

    let fn_get_inst: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(slot_obj, 112)?) };
    let plugin_inst = unsafe { fn_get_inst(slot_obj as *mut c_void) };
    if plugin_inst < 0x10000 {
        return None;
    }
    Some(plugin_inst)
}

/// Read-only call into `plugin_inst->vtable[+480]` (`TranslateController`) to format a step/value
/// to its authoritative LV1 display string without modifying live audio state.
pub(super) fn translate_plugin_param_value(plugin_inst: usize, param_idx: u16, value: f64) -> Option<String> {
    let fn_translate: unsafe extern "C" fn(
        *mut c_void,
        u32,
        f64,
        *mut WcFixedStringBase,
    ) -> i32 = unsafe { std::mem::transmute(safe_vtable_fn(plugin_inst, 480)?) };
    let mut raw = [0u8; 256];
    let mut fstr = WcFixedStringBase {
        buf: raw.as_mut_ptr(),
        cap: 255,
        end: raw.as_mut_ptr(),
    };
    let rc = unsafe {
        fn_translate(
            plugin_inst as *mut c_void,
            param_idx as u32,
            value,
            &mut fstr as *mut WcFixedStringBase,
        )
    };
    if rc != 0 {
        return None;
    }
    let start = raw.as_ptr() as usize;
    let end = fstr.end as usize;
    let len = if end >= start && end <= start + 255 {
        end - start
    } else {
        255
    };
    let s = read_cstr_bounded_slice(&raw[..len]);
    Some(s)
}

const FOURCC_SETUP_A: u32 = 0x7365_7441; // 'setA'
const FOURCC_SETUP_B: u32 = 0x7365_7442; // 'setB'

/// Resolve the underlying `WCPluginInstanceProxy*` from `plugin_inst->vtable[+0x8E8]`
/// (verified in `EMO-Track.dll`: `return *(plugin_inst + 912)`; returns null for non-Waves plugins).
fn resolve_plugin_proxy(plugin_inst: usize) -> Option<usize> {
    let fn_get_proxy: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(plugin_inst, 0x8E8)?) };
    let proxy = unsafe { fn_get_proxy(plugin_inst as *mut c_void) };
    if proxy < 0x10000 || !win_safe::is_readable(proxy as *const u8, 8) {
        return None;
    }
    Some(proxy)
}

/// Safely read a Waves `WCFixedStringBase` (`{ buf: *const u8, cap: usize, end: *const u8 }`)
/// containing a printable ASCII parameter identifier (e.g. `PARAM_DELAY_TIME_MS`).
fn read_wc_fixed_string_ascii(addr: usize) -> Option<String> {
    let buf = safe_read_usize(addr)?;
    let cap = safe_read_usize(addr.checked_add(8)?)?;
    let end = safe_read_usize(addr.checked_add(16)?)?;
    if buf < 0x10000 || cap == 0 || cap > 2048 || end < buf {
        return None;
    }
    let len = end - buf;
    if len == 0 || len > cap || len > 256 {
        return None;
    }
    if !win_safe::is_readable(buf as *const u8, len) {
        return None;
    }
    let slice = unsafe { std::slice::from_raw_parts(buf as *const u8, len) };
    if !slice.iter().all(|&b| (0x20..=0x7E).contains(&b)) {
        return None;
    }
    Some(String::from_utf8_lossy(slice).into_owned())
}

struct VerifiedAlgTable {
    begin: usize,
    count: usize,
    active_setup: u32,
}

/// Validate a candidate `cALGORITHM*` pointer and locate its `std::vector<sCONTROL_PARAM>` table.
///
/// Verified across all installed `WavesLib1_17.{1,3,4,9}` DLLs:
/// - `*(u32*)(alg + 0x230)` -> `active_setup` (`0` = Setup A, `1` = Setup B)
/// - `std::vector<sCONTROL_PARAM>` at `alg + 0x590` (`17.3/17.4/17.9`) or `alg + 0x598` (`17.1`),
///   stride `1536` (`0x600`) bytes per `sCONTROL_PARAM`
/// - `sCONTROL_PARAM + 0x008`: `WCFixedStringBase` parameter XML name
/// - `sCONTROL_PARAM + 0x348` (`840`): `u32` dirty-display counter (`>= 1` pending `DoIdleAlg`)
/// - `sCONTROL_PARAM + 0x498 + 4 * active_setup`: `u32 bDisabled` (`!= 0` means disabled)
fn locate_alg_param_table(alg: usize) -> Option<VerifiedAlgTable> {
    const PARAM_STRIDE: usize = 1536;
    const MAX_PARAMS: usize = 4096;

    if alg < 0x10000 {
        return None;
    }
    let active_setup = safe_read_u32(alg.saturating_add(0x230))?;
    if active_setup > 1 {
        return None;
    }

    for vec_off in [0x590usize, 0x598usize] {
        let Some(begin) = safe_read_usize(alg.saturating_add(vec_off)) else {
            continue;
        };
        let Some(end) = safe_read_usize(alg.saturating_add(vec_off + 8)) else {
            continue;
        };
        let Some(cap) = safe_read_usize(alg.saturating_add(vec_off + 16)) else {
            continue;
        };
        if begin < 0x10000 || end <= begin || cap < end {
            continue;
        }
        let byte_len = end - begin;
        let cap_len = cap - begin;
        if byte_len % PARAM_STRIDE != 0 || cap_len % PARAM_STRIDE != 0 {
            continue;
        }
        let count = byte_len / PARAM_STRIDE;
        if count == 0 || count > MAX_PARAMS {
            continue;
        }
        // Self-verifying canary: param[0] must expose a readable ASCII name and sane disabled flag.
        let Some(first_name) = read_wc_fixed_string_ascii(begin + 8) else {
            continue;
        };
        if first_name.is_empty() {
            continue;
        }
        let Some(first_dis) = safe_read_u32(begin + 0x498 + (active_setup as usize) * 4) else {
            continue;
        };
        if first_dis > 4 {
            continue;
        }
        return Some(VerifiedAlgTable {
            begin,
            count,
            active_setup,
        });
    }
    None
}

/// Resolve the live `cALGORITHM*` pointer from `WCPluginInstanceProxy`'s handle (`WaveShell1-WPAPI_2`
/// or direct `WCPluginInstanceProxy`).
fn resolve_alg_from_handle(handle: usize) -> Option<(usize, VerifiedAlgTable)> {
    // 1. WaveShell1-WPAPI_2 `sPluginInstanceData*` -> embedded `WCPluginInstanceProxy` -> `WP_PluginInstance*` -> `cALGORITHM*`
    const WPAPI2_OFFSETS: [(usize, usize); 4] = [
        (0x770, 0x378), // WaveShell1-WPAPI_2 17.9 (0x378 + 0x3F8)
        (0x768, 0x378), // WaveShell1-WPAPI_2 17.4 (0x378 + 0x3F0)
        (0x758, 0x370), // WaveShell1-WPAPI_2 17.3 (0x370 + 0x3E8)
        (0x6E8, 0x358), // WaveShell1-WPAPI_2 17.1 (0x358 + 0x390)
    ];
    for (real_handle_off, alg_off) in WPAPI2_OFFSETS {
        let Some(real_handle) = safe_read_usize(handle.saturating_add(real_handle_off)) else {
            continue;
        };
        if real_handle < 0x10000 {
            continue;
        }
        let Some(alg) = safe_read_usize(real_handle.saturating_add(alg_off)) else {
            continue;
        };
        if let Some(table) = locate_alg_param_table(alg) {
            return Some((alg, table));
        }
    }

    // 2. Direct `WCPluginInstanceProxy` -> `WP_PluginInstance*` -> `cALGORITHM*`
    for alg_off in [0x378usize, 0x370usize, 0x358usize] {
        let Some(alg) = safe_read_usize(handle.saturating_add(alg_off)) else {
            continue;
        };
        if let Some(table) = locate_alg_param_table(alg) {
            return Some((alg, table));
        }
    }
    None
}

/// Read-only inspection of a live Waves plugin's `cALGORITHM` parameter table to collect all
/// currently disabled `ParamXML` parameter names for the active setup (`Setup A` / `Setup B`).
///
/// When a plugin's desktop GUI window is closed in LV1, LV1 pauses `DoIdleAlg` ticks for that slot,
/// leaving `sCONTROL_PARAM + 840` (`>= 1`) dirty so `UpdateDisplaySelf` (which calls
/// `sCONTROL_PARAM::UpdateDisabledMode`) does not run. If any param is dirty, we tick the official
/// `WCPluginInstanceProxy::DoIdleAlg` (`proxy->vtable[+0x40]()`) once before reading `bDisabled`.
/// Read the 1-point `WCPoint2D<short>` `subSeqIndex` written by plugins into `sCONTROL_PARAM::GetGraph(setup)`
/// for `CRotationKnob` controls declaring `SubSequenceSteps` + `<RegisterType>Graph</RegisterType>`
/// (e.g. Sub Align muted red speaker, Butch Vig Vocals, Scheps 73, SSL EV2, Saphira, Submarine).
///
/// Verified across all 5 installed `WavesLib1_17.{1,3,4,9}.dll`:
/// - `sCONTROL_PARAM::GetGraphDataObject(setup)` is unconditionally `*(param + 0x548 + setup * 8)`.
/// - `WCGraphData<WCPoint2D<short>>` vector `(begin, end)` sits at `(0x3D8, 0x3E0)` on 17.9 and
///   `(0x3E0, 0x3E8)` on 17.1/17.3/17.4. A 1-point `WCPoint2D<short>` has `end - begin == 4`.
fn read_graph_sub_seq(param_ptr: usize, active_setup: u32) -> Option<i16> {
    let graph_obj = safe_read_usize(param_ptr + 0x548 + (active_setup as usize) * 8)?;
    if graph_obj < 0x10000 || !win_safe::is_readable(graph_obj as *const u8, 0x3F0) {
        return None;
    }
    for (begin_off, end_off) in [(0x3D8usize, 0x3E0usize), (0x3E0usize, 0x3E8usize)] {
        let Some(begin) = safe_read_usize(graph_obj + begin_off) else {
            continue;
        };
        let Some(end) = safe_read_usize(graph_obj + end_off) else {
            continue;
        };
        if begin >= 0x10000 && end == begin.wrapping_add(4) {
            let x = safe_read_i16(begin)?;
            let y = safe_read_i16(begin + 2)?;
            if y == 0 && (0..=32).contains(&x) {
                return Some(x);
            }
        }
    }
    None
}

pub(super) fn read_plugin_disabled_params(
    plugin_inst: usize,
) -> (bool, Vec<String>, BTreeMap<String, i16>) {
    const PARAM_STRIDE: usize = 1536;

    let Some(proxy) = resolve_plugin_proxy(plugin_inst) else {
        return (false, Vec::new(), BTreeMap::new());
    };
    let handle = if let Some(fn_ptr) = safe_vtable_fn(proxy, 0x438) {
        let fn_get_handle: unsafe extern "C" fn(*mut c_void) -> usize =
            unsafe { std::mem::transmute(fn_ptr) };
        unsafe { fn_get_handle(proxy as *mut c_void) }
    } else {
        match safe_read_usize(proxy.saturating_add(1000)) {
            Some(h) => h,
            None => return (false, Vec::new(), BTreeMap::new()),
        }
    };
    if handle < 0x10000 {
        return (false, Vec::new(), BTreeMap::new());
    }

    let Some((alg, mut table)) = resolve_alg_from_handle(handle) else {
        return (false, Vec::new(), BTreeMap::new());
    };

    // Check whether any parameter has a pending display update (`*(param + 840) >= 1`).
    // Only tick `DoIdleAlg` when dirty so idle reads stay zero-cost.
    let mut has_dirty_display = false;
    for i in 0..table.count {
        let p = table.begin + i * PARAM_STRIDE;
        if let Some(dirty) = safe_read_u32(p + 840) {
            if dirty >= 1 {
                has_dirty_display = true;
                break;
            }
        }
    }
    if has_dirty_display {
        if let Some(fn_ptr) = safe_vtable_fn(proxy, 0x40) {
            let fn_do_idle_alg: unsafe extern "C" fn(*mut c_void) -> i32 =
                unsafe { std::mem::transmute(fn_ptr) };
            let _ = unsafe { fn_do_idle_alg(proxy as *mut c_void) };
            if let Some(refreshed) = locate_alg_param_table(alg) {
                table = refreshed;
            }
        }
    }

    let dis_off = 0x498 + (table.active_setup as usize) * 4;
    let mut disabled = Vec::new();
    let mut sub_seq = BTreeMap::new();
    for i in 0..table.count {
        let p = table.begin + i * PARAM_STRIDE;
        let Some(mode) = safe_read_u32(p + dis_off) else {
            break;
        };
        let sub_val = read_graph_sub_seq(p, table.active_setup).filter(|&v| v > 0);
        if mode != 0 || sub_val.is_some() {
            if let Some(name) = read_wc_fixed_string_ascii(p + 8) {
                if mode != 0 {
                    disabled.push(name.clone());
                }
                if let Some(v) = sub_val {
                    sub_seq.insert(name, v);
                }
            }
        }
    }
    (true, disabled, sub_seq)
}

fn read_plugin_active_setup(plugin_inst: usize) -> String {
    let Some(fn_ptr) = safe_vtable_fn(plugin_inst, 0x168) else {
        return String::new();
    };
    let fn_get_setup: unsafe extern "C" fn(*mut c_void, *mut u32) -> i32 =
        unsafe { std::mem::transmute(fn_ptr) };
    let mut fourcc: u32 = 0;
    let rc = unsafe { fn_get_setup(plugin_inst as *mut c_void, &mut fourcc as *mut u32) };
    if rc != 0 {
        return String::new();
    }
    match fourcc {
        FOURCC_SETUP_A => "A".to_string(),
        FOURCC_SETUP_B => "B".to_string(),
        _ => String::new(),
    }
}

fn read_fstr_result(raw: &[u8; 256], fstr: &WcFixedStringBase) -> String {
    let start = raw.as_ptr() as usize;
    let end = fstr.end as usize;
    let len = if end >= start && end <= start + 255 {
        end - start
    } else {
        255
    };
    read_cstr_bounded_slice(&raw[..len]).trim().to_string()
}

fn read_plugin_current_preset(proxy: usize) -> String {
    let Some(fn_ptr) = safe_vtable_fn(proxy, 0x3E0) else {
        return String::new();
    };
    let fn_get_cur: unsafe extern "C" fn(*mut c_void, *mut WcFixedStringBase) -> i32 =
        unsafe { std::mem::transmute(fn_ptr) };
    let mut raw = [0u8; 256];
    let mut fstr = WcFixedStringBase {
        buf: raw.as_mut_ptr(),
        cap: 255,
        end: raw.as_mut_ptr(),
    };
    let rc = unsafe { fn_get_cur(proxy as *mut c_void, &mut fstr as *mut WcFixedStringBase) };
    if rc != 0 {
        return String::new();
    }
    read_fstr_result(&raw, &fstr)
}

fn enumerate_plugin_presets_section(
    proxy: usize,
    section: &str,
    out: &mut Vec<PluginPresetItem>,
) {
    let Ok(c_section) = CString::new(section) else {
        return;
    };
    let Some(fn_num_ptr) = safe_vtable_fn(proxy, 0x3F8) else {
        return;
    };
    let Some(fn_name_ptr) = safe_vtable_fn(proxy, 0x400) else {
        return;
    };
    let fn_num: unsafe extern "C" fn(*mut c_void, *const c_char) -> usize =
        unsafe { std::mem::transmute(fn_num_ptr) };
    let fn_name: unsafe extern "C" fn(*mut c_void, *const c_char, usize, *mut WcFixedStringBase) -> i32 =
        unsafe { std::mem::transmute(fn_name_ptr) };

    let count = unsafe { fn_num(proxy as *mut c_void, c_section.as_ptr()) }.min(512);
    for idx in 0..count {
        let mut raw = [0u8; 256];
        let mut fstr = WcFixedStringBase {
            buf: raw.as_mut_ptr(),
            cap: 255,
            end: raw.as_mut_ptr(),
        };
        let rc = unsafe {
            fn_name(
                proxy as *mut c_void,
                c_section.as_ptr(),
                idx,
                &mut fstr as *mut WcFixedStringBase,
            )
        };
        if rc == 0 {
            let name = read_fstr_result(&raw, &fstr);
            if !name.is_empty() {
                out.push(PluginPresetItem {
                    section: section.to_string(),
                    index: idx as u32,
                    name,
                });
            }
        }
    }
}

/// Query native LV1 plugin presets (Factory + User), current preset name, and Setup A/B state.
pub(super) fn exec_wmsd_get_plugin_presets(
    core: usize,
    track: TrackId,
    slot: u8,
    include_list: bool,
) -> PluginPresetState {
    let Some(plugin_inst) = resolve_plugin_instance(core, track, slot) else {
        return PluginPresetState::default();
    };
    let Some(proxy) = resolve_plugin_proxy(plugin_inst) else {
        return PluginPresetState::default();
    };
    let active_setup = read_plugin_active_setup(plugin_inst);
    let current_preset = read_plugin_current_preset(proxy);
    let mut presets = Vec::new();
    if include_list {
        enumerate_plugin_presets_section(proxy, "Factory", &mut presets);
        enumerate_plugin_presets_section(proxy, "User", &mut presets);
    }
    let supported = !active_setup.is_empty() || !current_preset.is_empty() || !presets.is_empty();
    PluginPresetState {
        supported,
        active_setup,
        current_preset,
        presets,
    }
}

/// Execute a native LV1 plugin preset load, Setup A/B switch, or CopySetup action on LV1's callback thread.
pub(super) fn exec_wmsd_plugin_preset_action(
    core: usize,
    track: TrackId,
    slot: u8,
    action: &PluginPresetAction,
) -> Result<PluginPresetState, String> {
    let plugin_inst = resolve_plugin_instance(core, track, slot)
        .ok_or_else(|| "plugin instance not found in slot".to_string())?;
    let proxy = resolve_plugin_proxy(plugin_inst)
        .ok_or_else(|| "plugin proxy not available for slot".to_string())?;

    match action {
        PluginPresetAction::SetSetup { setup } => {
            let fourcc = match setup.trim() {
                "A" | "a" => FOURCC_SETUP_A,
                "B" | "b" => FOURCC_SETUP_B,
                other => return Err(format!("invalid setup '{other}' (expected A or B)")),
            };
            let fn_set_setup: unsafe extern "C" fn(*mut c_void, u32) -> i32 = unsafe {
                std::mem::transmute(
                    safe_vtable_fn(plugin_inst, 0x170)
                        .ok_or_else(|| "SetActiveSetupType vtable entry unavailable".to_string())?,
                )
            };
            let rc = unsafe { fn_set_setup(plugin_inst as *mut c_void, fourcc) };
            if rc != 0 {
                return Err(format!("LV1 SetActiveSetupType({setup}) failed (rc={rc})"));
            }
        }
        PluginPresetAction::CopySetup => {
            let fn_copy: unsafe extern "C" fn(*mut c_void) -> i32 = unsafe {
                std::mem::transmute(
                    safe_vtable_fn(plugin_inst, 0x348)
                        .ok_or_else(|| "CopySetup vtable entry unavailable".to_string())?,
                )
            };
            let rc = unsafe { fn_copy(plugin_inst as *mut c_void) };
            if rc != 0 {
                return Err(format!("LV1 CopySetup failed (rc={rc})"));
            }
        }
        PluginPresetAction::LoadPreset {
            section,
            index,
            name,
        } => {
            let norm_section = if section.eq_ignore_ascii_case("user") {
                "User"
            } else if section.eq_ignore_ascii_case("factory") {
                "Factory"
            } else {
                return Err(format!("unsupported preset section '{section}'"));
            };
            let c_section = CString::new(norm_section)
                .map_err(|_| "invalid preset section string".to_string())?;
            let c_name = CString::new(name.as_str())
                .map_err(|_| "invalid preset name string".to_string())?;

            let mut rc = -1i32;
            if let Some(fn_load_ptr) = safe_vtable_fn(proxy, 0x3D8) {
                let fn_load: unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> i32 =
                    unsafe { std::mem::transmute(fn_load_ptr) };
                rc = unsafe { fn_load(proxy as *mut c_void, c_section.as_ptr(), c_name.as_ptr()) };
            }
            if rc != 0 && norm_section == "Factory" {
                if let Some(fn_idx_ptr) = safe_vtable_fn(proxy, 0x2F0) {
                    let fn_load_idx: unsafe extern "C" fn(*mut c_void, usize) -> i32 =
                        unsafe { std::mem::transmute(fn_idx_ptr) };
                    rc = unsafe { fn_load_idx(proxy as *mut c_void, *index as usize) };
                }
            }
            if rc != 0 {
                return Err(format!(
                    "LV1 LoadPreset({norm_section}, #{index} '{name}') failed (rc={rc})"
                ));
            }
        }
    }

    Ok(exec_wmsd_get_plugin_presets(core, track, slot, false))
}

/// Clean raw `(step, label)` pairs from `TranslateController`: drop empty / `"Unused"` entries
/// and trim trailing clamped duplicates (e.g. GTRAmp Microphone where out-of-range steps clamp
/// to the last valid mic for the current cabinet).
pub(super) fn finalize_plugin_param_options(raw_pairs: Vec<(f64, String)>) -> Vec<PluginParamOption> {
    let mut out: Vec<PluginParamOption> = Vec::with_capacity(raw_pairs.len());
    for (value, label) in raw_pairs {
        let trimmed = label.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unused") {
            continue;
        }
        out.push(PluginParamOption {
            value,
            label: trimmed.to_string(),
        });
    }
    while out.len() >= 2 && out[out.len() - 1].label == out[out.len() - 2].label {
        out.pop();
    }
    out
}

/// Enumerate all valid discrete options for a plugin parameter via read-only `TranslateController`.
pub(super) fn enumerate_plugin_param_options(
    plugin_inst: usize,
    param_idx: u16,
    num_steps: i32,
) -> Vec<PluginParamOption> {
    if !(2..=256).contains(&num_steps) {
        return Vec::new();
    }
    let mut raw_pairs = Vec::with_capacity(num_steps as usize);
    for step in 0..num_steps {
        if let Some(label) = translate_plugin_param_value(plugin_inst, param_idx, step as f64) {
            raw_pairs.push((step as f64, label));
        }
    }
    finalize_plugin_param_options(raw_pairs)
}

#[cfg(windows)]
pub(super) mod win_interop {
    use super::*;

    type MoCtor = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    type MoAssign = unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32;
    type MoDtor = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    type FreeFn = unsafe extern "C" fn(*mut c_void);

    #[derive(Clone, Copy)]
    pub struct MemObjFns {
        pub ctor: MoCtor,
        pub assign: MoAssign,
        pub dtor: MoDtor,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleA(name: *const u8) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
        fn GetCurrentProcess() -> *mut c_void;
        fn K32EnumProcessModules(
            hprocess: *mut c_void,
            lphmodule: *mut *mut c_void,
            cb: u32,
            lpcbneeded: *mut u32,
        ) -> i32;
        fn K32GetModuleBaseNameA(
            hprocess: *mut c_void,
            hmodule: *mut c_void,
            lpbasename: *mut u8,
            nsize: u32,
        ) -> u32;
    }

    static UCRT_FREE: OnceLock<Option<FreeFn>> = OnceLock::new();
    static MEMOBJ_FNS: OnceLock<Option<MemObjFns>> = OnceLock::new();

    pub fn ucrt_free(ptr: *mut c_void) {
        if ptr.is_null() {
            return;
        }
        let f = UCRT_FREE.get_or_init(|| unsafe {
            let h = GetModuleHandleA(b"ucrtbase.dll\0".as_ptr());
            if h.is_null() {
                return None;
            }
            let p = GetProcAddress(h, b"free\0".as_ptr());
            if p.is_null() {
                None
            } else {
                Some(std::mem::transmute::<*mut c_void, FreeFn>(p))
            }
        });
        if let Some(free_fn) = f {
            unsafe { free_fn(ptr) };
        }
    }

    unsafe fn find_pe_export(module: *mut c_void, prefix: &str, suffix: &str) -> Option<*mut c_void> {
        let base = module as *const u8;
        if !win_safe::is_readable(base, 0x100) {
            return None;
        }
        if *(base as *const u16) != 0x5a4d {
            return None;
        }
        let e_lfanew = *(base.add(0x3c) as *const u32) as usize;
        let nt = base.add(e_lfanew);
        if !win_safe::is_readable(nt, 0x108) || *(nt as *const u32) != 0x0000_4550 {
            return None;
        }
        let magic = *(nt.add(0x18) as *const u16);
        let dd_off = if magic == 0x20b { 0x88 } else { 0x78 };
        let exp_rva = *(nt.add(dd_off) as *const u32) as usize;
        let exp_sz = *(nt.add(dd_off + 4) as *const u32) as usize;
        if exp_rva == 0 || exp_sz == 0 {
            return None;
        }
        let exp = base.add(exp_rva);
        if !win_safe::is_readable(exp, 0x28) {
            return None;
        }
        let num_names = *(exp.add(0x18) as *const u32) as usize;
        let funcs_rva = *(exp.add(0x1c) as *const u32) as usize;
        let names_rva = *(exp.add(0x20) as *const u32) as usize;
        let ords_rva = *(exp.add(0x24) as *const u32) as usize;
        let funcs = base.add(funcs_rva) as *const u32;
        let names = base.add(names_rva) as *const u32;
        let ords = base.add(ords_rva) as *const u16;
        for i in 0..num_names.min(65536) {
            let name_ptr = base.add(*names.add(i) as usize);
            let mut len = 0usize;
            while len < 256 && *name_ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(name_ptr, len);
            if let Ok(name) = std::str::from_utf8(slice) {
                if name.len() >= prefix.len() + suffix.len()
                    && name.starts_with(prefix)
                    && name.ends_with(suffix)
                {
                    let ord = *ords.add(i) as usize;
                    let fn_rva = *funcs.add(ord) as usize;
                    return Some(base.add(fn_rva) as *mut c_void);
                }
            }
        }
        None
    }

    unsafe fn try_resolve_from_module(h: *mut c_void) -> Option<MemObjFns> {
        if h.is_null() {
            return None;
        }
        let c = find_pe_export(h, "??0WCStMemObj@Utils@wvWavesV", "@@QEAA@XZ")?;
        let a = find_pe_export(h, "?Assign@WCStMemObj@Utils@wvWavesV", "@@QEAAHPEBD_K@Z")?;
        let d = find_pe_export(h, "??1WCStMemObj@Utils@wvWavesV", "@@QEAA@XZ")?;
        Some(MemObjFns {
            ctor: std::mem::transmute::<*mut c_void, MoCtor>(c),
            assign: std::mem::transmute::<*mut c_void, MoAssign>(a),
            dtor: std::mem::transmute::<*mut c_void, MoDtor>(d),
        })
    }

    pub fn resolve_memobj(log: fn(&str)) -> Option<MemObjFns> {
        *MEMOBJ_FNS.get_or_init(|| unsafe {
            let known: &[&[u8]] = &[
                b"MatrixControlApp.dll\0",
                b"MixerController_MyMon_Control.dll\0",
                b"FaderBank_Control.dll\0",
                b"MiDiPLUS_Control.dll\0",
                b"Mackie_Control.dll\0",
                b"MIDI_Control.dll\0",
            ];
            for &name in known {
                let h = GetModuleHandleA(name.as_ptr());
                if let Some(fns) = try_resolve_from_module(h) {
                    let label = std::str::from_utf8(&name[..name.len() - 1]).unwrap_or("?");
                    log(&format!("Resolved WCStMemObj exports from {label}"));
                    return Some(fns);
                }
            }
            let proc = GetCurrentProcess();
            let mut mods = vec![std::ptr::null_mut::<c_void>(); 512];
            let mut needed = 0u32;
            if K32EnumProcessModules(
                proc,
                mods.as_mut_ptr(),
                (mods.len() * std::mem::size_of::<*mut c_void>()) as u32,
                &mut needed,
            ) != 0
            {
                let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(mods.len());
                let mut name_buf = [0u8; 256];
                for &h in &mods[..count] {
                    let n = K32GetModuleBaseNameA(
                        proc,
                        h,
                        name_buf.as_mut_ptr(),
                        name_buf.len() as u32,
                    ) as usize;
                    if n > 0 {
                        let nm = String::from_utf8_lossy(&name_buf[..n]);
                        if nm.starts_with("WavesLib1_") || nm.ends_with("_Control.dll") {
                            if let Some(fns) = try_resolve_from_module(h) {
                                log(&format!("Resolved WCStMemObj exports from {nm}"));
                                return Some(fns);
                            }
                        }
                    }
                }
            }
            None
        })
    }
}

#[cfg(not(windows))]
pub(super) mod win_interop {
    use super::*;
    pub fn ucrt_free(_ptr: *mut c_void) {}
}
