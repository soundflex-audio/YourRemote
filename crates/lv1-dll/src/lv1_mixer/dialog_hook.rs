//! Targeted PE IAT hook on `WavesLib1_*.dll` -> `USER32.dll!MessageBoxW`.
//!
//! Scope:
//! - In `WavesLib1_*.dll`, `MessageBoxW` is called from `PluginViewManager::AlertBox`,
//!   used by `Feedback Hunter`, `TRACT Measure`, and similar Waves plugins for modal confirmation alerts.
//! - Replacing only `WavesLib1_*.dll`'s IAT slot avoids touching `user32.dll` code pages,
//!   avoids Waves versioned C++ ABI/struct offsets, and never intercepts host LV1 / Qt / OS dialogs.
//! - When a remote web client triggers a plugin parameter change that calls `AlertBox`,
//!   the hook broadcasts `ServerReliableMsg::DialogPrompt`, pumps `WM_PAINT` via
//!   `MsgWaitForMultipleObjects` so LV1 does not freeze, and is woken directly from the
//!   Tokio network thread via `SetEvent` on `ClientReliableMsg::DialogReply`.

use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use yourremote_core::ServerReliableMsg;

pub const IDOK: i32 = 1;
pub const IDCANCEL: i32 = 2;
pub const IDYES: i32 = 6;
pub const IDNO: i32 = 7;

type EmitFn = Arc<dyn Fn(ServerReliableMsg) -> usize + Send + Sync>;
type HasClientsFn = Arc<dyn Fn() -> bool + Send + Sync>;

struct DialogEmitter {
    emit: EmitFn,
    has_clients: HasClientsFn,
}

struct PendingDialog {
    dialog_id: u64,
    #[cfg(windows)]
    event_handle: usize,
    result: AtomicI32,
}

static DIALOG_EMITTER: OnceLock<Mutex<Option<DialogEmitter>>> = OnceLock::new();
static ACTIVE_DIALOG: OnceLock<Mutex<Option<Arc<PendingDialog>>>> = OnceLock::new();
static NEXT_DIALOG_ID: AtomicU64 = AtomicU64::new(1);
thread_local! {
    static REMOTE_CALL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn emitter_lock() -> &'static Mutex<Option<DialogEmitter>> {
    DIALOG_EMITTER.get_or_init(|| Mutex::new(None))
}

fn active_dialog_lock() -> &'static Mutex<Option<Arc<PendingDialog>>> {
    ACTIVE_DIALOG.get_or_init(|| Mutex::new(None))
}

/// Register the reliable broadcast emitter backed by `StatePublisher`.
pub(super) fn set_dialog_emitter(emit: EmitFn, has_clients: HasClientsFn) {
    if let Ok(mut g) = emitter_lock().lock() {
        *g = Some(DialogEmitter { emit, has_clients });
    }
}

/// Only intercept synchronous dialogs from this remote call on this thread.
pub(super) fn with_remote_dialog<T>(f: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            REMOTE_CALL.set(self.0);
        }
    }
    let _guard = Restore(REMOTE_CALL.replace(true));
    f()
}

/// True while a remote modal dialog is actively waiting for a web client reply.
pub(super) fn has_active_dialog() -> bool {
    active_dialog_lock()
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false)
}

/// Sanitize a Win32 `MessageBoxW` button result from a remote client.
pub(crate) fn sanitize_dialog_result(result: i32) -> i32 {
    match result {
        IDOK | IDCANCEL | IDYES | IDNO => result,
        _ => IDCANCEL,
    }
}

/// Wake the blocked `MessageBoxW` call directly from the Tokio networking thread.
/// Never touches the LV1 driver queue (so it cannot deadlock while LV1 waits in the hook).
pub(super) fn reply_dialog(dialog_id: u64, result: i32) -> bool {
    let clean = sanitize_dialog_result(result);
    // Keep the slot locked through SetEvent. The hook takes this same lock
    // before retiring the slot and closing its handle.
    let Ok(active) = active_dialog_lock().lock() else {
        return false;
    };
    let Some(p) = active.as_ref() else {
        return false;
    };
    if p.dialog_id != dialog_id
        || p.result
            .compare_exchange(0, clean, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
    {
        return false;
    }
    #[cfg(windows)]
    unsafe {
        win_iat::signal_event(p.event_handle);
    }
    true
}

/// Ensure every currently loaded `WavesLib1_*.dll` module has its `MessageBoxW` IAT slot hooked.
/// Safe to call repeatedly (already-hooked HMODULEs are skipped in O(1)).
pub(super) fn ensure_waveslib_iat_hooked(log: fn(&str)) {
    #[cfg(windows)]
    win_iat::ensure_hooked(log);
    #[cfg(not(windows))]
    let _ = log;
}

/// Restore all patched `WavesLib1_*.dll` IAT slots and wake any pending dialog with `IDCANCEL`.
pub(super) fn uninstall_all(log: fn(&str)) {
    // Wake any in-flight dialog immediately so LV1 cannot stay blocked during shutdown/detach.
    if let Ok(g) = active_dialog_lock().lock() {
        if let Some(p) = g.as_ref() {
            p.result.store(IDCANCEL, Ordering::Release);
            #[cfg(windows)]
            unsafe {
                win_iat::signal_event(p.event_handle);
            }
        }
    }
    #[cfg(windows)]
    win_iat::uninstall_all(log);
    #[cfg(not(windows))]
    let _ = log;
}

#[cfg(windows)]
mod win_iat {
    use super::*;
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::sync::atomic::AtomicUsize;

    type MessageBoxWFn =
        unsafe extern "system" fn(*mut c_void, *const u16, *const u16, u32) -> i32;

    const PAGE_READWRITE: u32 = 0x04;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const QS_PAINT: u32 = 0x0020;
    const QS_POSTMESSAGE: u32 = 0x0008;
    const QS_SENDMESSAGE: u32 = 0x0040;
    const WM_PAINT: u32 = 0x000F;
    const PM_REMOVE: u32 = 0x0001;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Msg {
        hwnd: *mut c_void,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: Point,
        l_private: u32,
    }

    #[repr(C)]
    struct ImageImportDescriptor {
        original_first_thunk: u32,
        time_date_stamp: u32,
        forwarder_chain: u32,
        name: u32,
        first_thunk: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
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
        fn VirtualProtect(
            lpaddress: *mut c_void,
            dwsize: usize,
            flnewprotect: u32,
            lpfloldprotect: *mut u32,
        ) -> i32;
        fn CreateEventW(
            attrs: *mut c_void,
            manual_reset: i32,
            initial_state: i32,
            name: *const u16,
        ) -> *mut c_void;
        fn SetEvent(h: *mut c_void) -> i32;
        fn CloseHandle(h: *mut c_void) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut c_void,
            lp_text: *const u16,
            lp_caption: *const u16,
            u_type: u32,
        ) -> i32;
        fn EnableWindow(hwnd: *mut c_void, enable: i32) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn IsWindowEnabled(hwnd: *mut c_void) -> i32;
        fn MsgWaitForMultipleObjects(
            ncount: u32,
            phandles: *const *mut c_void,
            fwaitall: i32,
            dwmilliseconds: u32,
            dwwakemask: u32,
        ) -> u32;
        fn PeekMessageW(
            lpmsg: *mut Msg,
            hwnd: *mut c_void,
            wmsgfiltermin: u32,
            wmsgfiltermax: u32,
            wremovemsg: u32,
        ) -> i32;
        fn DispatchMessageW(lpmsg: *const Msg) -> isize;
    }

    struct HookedSlot {
        module_base: usize,
        slot_addr: usize,
        orig_fn: usize,
    }

    struct HookRegistry {
        scanned_modules: HashSet<usize>,
        patched_slots: Vec<HookedSlot>,
    }

    static REGISTRY: OnceLock<Mutex<HookRegistry>> = OnceLock::new();
    static ORIG_MESSAGE_BOX_W: AtomicUsize = AtomicUsize::new(0);

    fn registry() -> &'static Mutex<HookRegistry> {
        REGISTRY.get_or_init(|| {
            Mutex::new(HookRegistry {
                scanned_modules: HashSet::new(),
                patched_slots: Vec::new(),
            })
        })
    }

    pub(super) unsafe fn signal_event(handle: usize) {
        if handle != 0 {
            let _ = SetEvent(handle as *mut c_void);
        }
    }

    unsafe fn read_utf16_cstr(ptr: *const u16, max_units: usize) -> String {
        if ptr.is_null() || (ptr as usize) < 0x10000 {
            return String::new();
        }
        let mut units = Vec::new();
        for i in 0..max_units {
            let p = ptr.add(i);
            if !crate::win_safe::is_readable(p as *const u8, 2) {
                break;
            }
            let ch = *p;
            if ch == 0 {
                break;
            }
            units.push(ch);
        }
        String::from_utf16_lossy(&units)
    }

    unsafe fn read_ascii_cstr(ptr: *const u8, max_len: usize) -> Option<String> {
        if ptr.is_null() || (ptr as usize) < 0x10000 {
            return None;
        }
        let mut bytes = Vec::new();
        for i in 0..max_len {
            let p = ptr.add(i);
            if !crate::win_safe::is_readable(p, 1) {
                return None;
            }
            let b = *p;
            if b == 0 {
                break;
            }
            bytes.push(b);
        }
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Locate the PE64 IAT slot importing `USER32.dll!MessageBoxW` inside `module_base`.
    unsafe fn find_iat_message_box_w_slot(module_base: usize) -> Option<usize> {
        if module_base < 0x10000 || !crate::win_safe::is_readable(module_base as *const u8, 0x40) {
            return None;
        }
        let mz = *(module_base as *const u16);
        if mz != 0x5A4D {
            return None;
        }
        let e_lfanew = *((module_base + 0x3C) as *const u32) as usize;
        if e_lfanew < 0x40 || e_lfanew > 0x10000 {
            return None;
        }
        let nt_hdr = module_base.checked_add(e_lfanew)?;
        if !crate::win_safe::is_readable(nt_hdr as *const u8, 0x108) {
            return None;
        }
        let pe_sig = *(nt_hdr as *const u32);
        if pe_sig != 0x0000_4550 {
            return None;
        }
        let opt_magic = *((nt_hdr + 0x18) as *const u16);
        if opt_magic != 0x20B {
            // PE32+ (x64) only
            return None;
        }
        // DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT = 1] in PE64 optional header:
        // OptionalHeader starts at nt_hdr + 0x18, DataDirectory starts at +0x70 -> nt_hdr + 0x88.
        // Entry 1 (Import) is at +8 bytes -> nt_hdr + 0x90 (VirtualAddress: u32, Size: u32).
        let import_rva = *((nt_hdr + 0x90) as *const u32) as usize;
        let import_size = *((nt_hdr + 0x94) as *const u32) as usize;
        if import_rva == 0 || import_size < std::mem::size_of::<ImageImportDescriptor>() {
            return None;
        }

        let mut desc_addr = module_base.checked_add(import_rva)?;
        for _ in 0..256 {
            if !crate::win_safe::is_readable(
                desc_addr as *const u8,
                std::mem::size_of::<ImageImportDescriptor>(),
            ) {
                break;
            }
            let desc = &*(desc_addr as *const ImageImportDescriptor);
            if desc.name == 0 && desc.first_thunk == 0 {
                break;
            }
            if desc.name != 0 && desc.first_thunk != 0 {
                let dll_name_ptr = module_base.saturating_add(desc.name as usize) as *const u8;
                if let Some(dll_name) = read_ascii_cstr(dll_name_ptr, 128) {
                    if dll_name.eq_ignore_ascii_case("user32.dll") {
                        let ilt_rva = if desc.original_first_thunk != 0 {
                            desc.original_first_thunk as usize
                        } else {
                            desc.first_thunk as usize
                        };
                        let iat_rva = desc.first_thunk as usize;
                        for idx in 0..2048usize {
                            let ilt_entry_addr =
                                module_base.saturating_add(ilt_rva).saturating_add(idx * 8);
                            let iat_entry_addr =
                                module_base.saturating_add(iat_rva).saturating_add(idx * 8);
                            if !crate::win_safe::is_readable(ilt_entry_addr as *const u8, 8)
                                || !crate::win_safe::is_readable(iat_entry_addr as *const u8, 8)
                            {
                                break;
                            }
                            let thunk = *(ilt_entry_addr as *const u64);
                            if thunk == 0 {
                                break;
                            }
                            // Skip ordinal imports (bit 63 set)
                            if (thunk & (1u64 << 63)) != 0 {
                                continue;
                            }
                            // IMAGE_IMPORT_BY_NAME: u16 Hint + NUL-terminated ASCII Name
                            let name_ptr = module_base
                                .saturating_add((thunk as usize).saturating_add(2))
                                as *const u8;
                            if let Some(fn_name) = read_ascii_cstr(name_ptr, 128) {
                                if fn_name == "MessageBoxW" {
                                    return Some(iat_entry_addr);
                                }
                            }
                        }
                    }
                }
            }
            desc_addr = desc_addr.saturating_add(std::mem::size_of::<ImageImportDescriptor>());
        }
        None
    }

    unsafe fn patch_iat_slot(slot_addr: usize, expected: usize, new_fn: usize) -> Option<usize> {
        let mut old_prot: u32 = 0;
        if VirtualProtect(
            slot_addr as *mut c_void,
            std::mem::size_of::<usize>(),
            PAGE_READWRITE,
            &mut old_prot,
        ) == 0
        {
            return None;
        }
        let slot = &*(slot_addr as *const AtomicUsize);
        let prev = slot.compare_exchange(expected, new_fn, Ordering::AcqRel, Ordering::Acquire);
        let mut _ignored: u32 = 0;
        let _ = VirtualProtect(
            slot_addr as *mut c_void,
            std::mem::size_of::<usize>(),
            old_prot,
            &mut _ignored,
        );
        prev.ok()
    }

    pub(super) fn ensure_hooked(log: fn(&str)) {
        let Ok(mut reg) = registry().lock() else {
            return;
        };
        unsafe {
            let proc = GetCurrentProcess();
            let mut mods = vec![std::ptr::null_mut::<c_void>(); 512];
            let mut needed = 0u32;
            if K32EnumProcessModules(
                proc,
                mods.as_mut_ptr(),
                (mods.len() * std::mem::size_of::<*mut c_void>()) as u32,
                &mut needed,
            ) == 0
            {
                return;
            }
            let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(mods.len());
            let mut name_buf = [0u8; 256];
            for &h in &mods[..count] {
                let base = h as usize;
                if base == 0 || reg.scanned_modules.contains(&base) {
                    continue;
                }
                let n = K32GetModuleBaseNameA(
                    proc,
                    h,
                    name_buf.as_mut_ptr(),
                    name_buf.len() as u32,
                ) as usize;
                if n == 0 {
                    continue;
                }
                let nm = String::from_utf8_lossy(&name_buf[..n]);
                if !nm.starts_with("WavesLib1_") || !nm.to_ascii_lowercase().ends_with(".dll") {
                    continue;
                }
                reg.scanned_modules.insert(base);
                if let Some(slot_addr) = find_iat_message_box_w_slot(base) {
                    if !slot_addr.is_multiple_of(align_of::<AtomicUsize>()) {
                        continue;
                    }
                    let cur = (*(slot_addr as *const AtomicUsize)).load(Ordering::Acquire);
                    let target = hooked_message_box_w as *const () as usize;
                    if cur == target {
                        continue;
                    }
                    if let Some(prev) = patch_iat_slot(slot_addr, cur, target) {
                        ORIG_MESSAGE_BOX_W
                            .compare_exchange(0, prev, Ordering::AcqRel, Ordering::Acquire)
                            .ok();
                        reg.patched_slots.push(HookedSlot {
                            module_base: base,
                            slot_addr,
                            orig_fn: prev,
                        });
                        log(&format!(
                            "Hooked {nm} IAT MessageBoxW (slot=0x{slot_addr:x}, orig=0x{prev:x})"
                        ));
                    }
                }
            }
        }
    }

    pub(super) fn uninstall_all(log: fn(&str)) {
        let Ok(mut reg) = registry().lock() else {
            return;
        };
        for slot in reg.patched_slots.drain(..) {
            let restored = unsafe {
                crate::win_safe::is_readable(slot.module_base as *const u8, 0x40)
                    && find_iat_message_box_w_slot(slot.module_base) == Some(slot.slot_addr)
                    && patch_iat_slot(
                        slot.slot_addr,
                        hooked_message_box_w as *const () as usize,
                        slot.orig_fn,
                    )
                    .is_some()
            };
            log(&format!(
                "WavesLib1 IAT restore base=0x{:x}, restored={restored}",
                slot.module_base
            ));
        }
        reg.scanned_modules.clear();
    }

    fn call_orig_message_box_w(
        hwnd: *mut c_void,
        lp_text: *const u16,
        lp_caption: *const u16,
        u_type: u32,
    ) -> i32 {
        let orig = ORIG_MESSAGE_BOX_W.load(Ordering::Acquire);
        unsafe {
            if orig != 0 {
                let f: MessageBoxWFn = std::mem::transmute(orig);
                f(hwnd, lp_text, lp_caption, u_type)
            } else {
                MessageBoxW(hwnd, lp_text, lp_caption, u_type)
            }
        }
    }

    unsafe extern "system" fn hooked_message_box_w(
        hwnd: *mut c_void,
        lp_text: *const u16,
        lp_caption: *const u16,
        u_type: u32,
    ) -> i32 {
        if !REMOTE_CALL.get() {
            return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
        }

        // 2. Only intercept when at least one remote web client is connected.
        let (emit, has_clients) = {
            let Ok(g) = emitter_lock().lock() else {
                return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
            };
            match g.as_ref() {
                Some(em) if (em.has_clients)() => {
                    (Arc::clone(&em.emit), Arc::clone(&em.has_clients))
                }
                _ => return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type),
            }
        };

        // 3. Create manual-reset Win32 Event and claim the single active dialog slot.
        let event_handle = CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null());
        if event_handle.is_null() {
            return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
        }
        let dialog_id = NEXT_DIALOG_ID.fetch_add(1, Ordering::AcqRel);
        let pending = Arc::new(PendingDialog {
            dialog_id,
            event_handle: event_handle as usize,
            result: AtomicI32::new(0),
        });
        {
            let Ok(mut active) = active_dialog_lock().lock() else {
                let _ = CloseHandle(event_handle);
                return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
            };
            if active.is_some() {
                drop(active);
                let _ = CloseHandle(event_handle);
                return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
            }
            *active = Some(Arc::clone(&pending));
        }

        let caption = read_utf16_cstr(lp_caption, 512);
        let text = read_utf16_cstr(lp_text, 2048);
        let style = u_type & 0x0F;

        let delivered = (emit)(ServerReliableMsg::DialogPrompt {
            dialog_id,
            caption,
            text,
            style,
        });
        if delivered == 0 {
            if let Ok(mut active) = active_dialog_lock().lock() {
                if active.as_ref().is_some_and(|p| p.dialog_id == dialog_id) {
                    *active = None;
                }
            }
            let _ = CloseHandle(event_handle);
            return call_orig_message_box_w(hwnd, lp_text, lp_caption, u_type);
        }

        // Disable parent HWND while waiting (matching native MessageBoxW) to prevent
        // re-entrant local clicks on LV1 while the remote user decides.
        let disabled_parent = !hwnd.is_null() && IsWindow(hwnd) != 0 && IsWindowEnabled(hwnd) != 0;
        if disabled_parent {
            let _ = EnableWindow(hwnd, 0);
        }

        let deadline = Instant::now() + Duration::from_secs(60);
        let handles = [event_handle];
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() || !(has_clients)() {
                break;
            }
            let wait_ms = remaining.as_millis().min(100) as u32;
            let rc = MsgWaitForMultipleObjects(
                1,
                handles.as_ptr(),
                0,
                wait_ms,
                QS_PAINT | QS_POSTMESSAGE | QS_SENDMESSAGE,
            );
            if rc == WAIT_OBJECT_0 {
                break;
            }
            // Pump paint messages only (keeps LV1 window repainting without dispatching
            // new mouse/keyboard input that could re-enter plugin code).
            let mut msg: Msg = std::mem::zeroed();
            let mut pumped = 0u32;
            while pumped < 16
                && PeekMessageW(&mut msg, std::ptr::null_mut(), WM_PAINT, WM_PAINT, PM_REMOVE) != 0
            {
                let _ = DispatchMessageW(&msg);
                pumped += 1;
            }
        }

        if disabled_parent && IsWindow(hwnd) != 0 {
            let _ = EnableWindow(hwnd, 1);
        }

        if let Ok(mut active) = active_dialog_lock().lock() {
            if active.as_ref().is_some_and(|p| p.dialog_id == dialog_id) {
                *active = None;
            }
        }
        let _ = CloseHandle(event_handle);
        let _ = (emit)(ServerReliableMsg::DialogDismiss { dialog_id });
        sanitize_dialog_result(pending.result.load(Ordering::Acquire))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_dialog_result_allows_standard_win32_buttons_only() {
        assert_eq!(sanitize_dialog_result(IDOK), IDOK);
        assert_eq!(sanitize_dialog_result(IDCANCEL), IDCANCEL);
        assert_eq!(sanitize_dialog_result(IDYES), IDYES);
        assert_eq!(sanitize_dialog_result(IDNO), IDNO);
        assert_eq!(sanitize_dialog_result(0), IDCANCEL);
        assert_eq!(sanitize_dialog_result(99), IDCANCEL);
        assert_eq!(sanitize_dialog_result(-1), IDCANCEL);
    }

    #[test]
    fn reply_dialog_updates_matching_pending_dialog_only() {
        let p = Arc::new(PendingDialog {
            dialog_id: 42,
            #[cfg(windows)]
            event_handle: 0,
            result: AtomicI32::new(0),
        });
        {
            let mut g = active_dialog_lock().lock().unwrap();
            *g = Some(Arc::clone(&p));
        }
        assert!(has_active_dialog());
        assert!(!reply_dialog(999, IDOK));
        assert_eq!(p.result.load(Ordering::Acquire), 0);
        assert!(reply_dialog(42, IDOK));
        assert!(!reply_dialog(42, IDNO));
        assert_eq!(p.result.load(Ordering::Acquire), IDOK);
        {
            let mut g = active_dialog_lock().lock().unwrap();
            *g = None;
        }
        assert!(!has_active_dialog());
    }
}
