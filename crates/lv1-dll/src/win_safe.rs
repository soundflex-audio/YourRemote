//! Minimal Win32 memory-safety and thread-priority helpers with zero external crate overhead.

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    #[cfg(feature = "dev-local-ui")]
    use std::ffi::OsString;
    #[cfg(feature = "dev-local-ui")]
    use std::os::windows::ffi::OsStringExt;
    #[cfg(feature = "dev-local-ui")]
    use std::path::PathBuf;

    const MEM_COMMIT: u32 = 0x1000;
    const PAGE_GUARD: u32 = 0x100;
    const PAGE_NOACCESS: u32 = 0x01;
    const PAGE_READONLY: u32 = 0x02;
    const PAGE_READWRITE: u32 = 0x04;
    const PAGE_WRITECOPY: u32 = 0x08;
    const PAGE_EXECUTE: u32 = 0x10;
    const PAGE_EXECUTE_READ: u32 = 0x20;
    const PAGE_EXECUTE_READWRITE: u32 = 0x40;
    const PAGE_EXECUTE_WRITECOPY: u32 = 0x80;
    const THREAD_PRIORITY_LOWEST: i32 = -2;
    #[cfg(feature = "dev-local-ui")]
    const GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS: u32 = 0x0000_0004;
    #[cfg(feature = "dev-local-ui")]
    const GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT: u32 = 0x0000_0002;

    #[repr(C)]
    struct MemoryBasicInformation {
        base_address: *mut c_void,
        allocation_base: *mut c_void,
        allocation_protect: u32,
        partition_id: u16,
        _pad: u16,
        region_size: usize,
        state: u32,
        protect: u32,
        mem_type: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn VirtualQuery(
            lp_address: *const c_void,
            lp_buffer: *mut MemoryBasicInformation,
            dw_length: usize,
        ) -> usize;
        fn GetCurrentThread() -> *mut c_void;
        fn SetThreadPriority(h_thread: *mut c_void, n_priority: i32) -> i32;
        #[cfg(feature = "dev-local-ui")]
        fn GetModuleHandleExW(
            dw_flags: u32,
            lp_module_name: *const c_void,
            ph_module: *mut *mut c_void,
        ) -> i32;
        #[cfg(feature = "dev-local-ui")]
        fn GetModuleFileNameW(
            h_module: *mut c_void,
            lp_filename: *mut u16,
            n_size: u32,
        ) -> u32;
    }

    fn check_pages(ptr: *const u8, len: usize, need_write: bool) -> bool {
        if ptr.is_null() || len == 0 {
            return false;
        }
        let mut cur = ptr as usize;
        let end = match cur.checked_add(len) {
            Some(v) => v,
            None => return false,
        };
        while cur < end {
            let mut mbi = std::mem::MaybeUninit::<MemoryBasicInformation>::zeroed();
            let got = unsafe {
                VirtualQuery(
                    cur as *const c_void,
                    mbi.as_mut_ptr(),
                    std::mem::size_of::<MemoryBasicInformation>(),
                )
            };
            if got == 0 {
                return false;
            }
            let mbi = unsafe { mbi.assume_init() };
            if mbi.state != MEM_COMMIT {
                return false;
            }
            if (mbi.protect & PAGE_GUARD) != 0 || (mbi.protect & PAGE_NOACCESS) != 0 {
                return false;
            }
            let base_prot = mbi.protect & 0xff;
            let ok = if need_write {
                matches!(
                    base_prot,
                    PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY
                )
            } else {
                matches!(
                    base_prot,
                    PAGE_READONLY
                        | PAGE_READWRITE
                        | PAGE_WRITECOPY
                        | PAGE_EXECUTE_READ
                        | PAGE_EXECUTE_READWRITE
                        | PAGE_EXECUTE_WRITECOPY
                )
            };
            if !ok {
                return false;
            }
            let region_end = (mbi.base_address as usize).saturating_add(mbi.region_size);
            if region_end <= cur {
                return false;
            }
            cur = region_end;
        }
        true
    }

    pub fn is_readable(ptr: *const u8, len: usize) -> bool {
        check_pages(ptr, len, false)
    }

    pub fn is_writable(ptr: *mut u8, len: usize) -> bool {
        check_pages(ptr as *const u8, len, true)
    }

    pub fn is_executable(ptr: *const u8) -> bool {
        let addr = ptr as usize;
        if addr < 0x10000 {
            return false;
        }
        let mut mbi = std::mem::MaybeUninit::<MemoryBasicInformation>::zeroed();
        let got = unsafe {
            VirtualQuery(
                addr as *const c_void,
                mbi.as_mut_ptr(),
                std::mem::size_of::<MemoryBasicInformation>(),
            )
        };
        if got == 0 {
            return false;
        }
        let mbi = unsafe { mbi.assume_init() };
        if mbi.state != MEM_COMMIT {
            return false;
        }
        if (mbi.protect & PAGE_GUARD) != 0 || (mbi.protect & PAGE_NOACCESS) != 0 {
            return false;
        }
        let base_prot = mbi.protect & 0xff;
        matches!(
            base_prot,
            PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY
        )
    }

    pub fn lower_current_thread_priority() {
        unsafe {
            let h = GetCurrentThread();
            let _ = SetThreadPriority(h, THREAD_PRIORITY_LOWEST);
        }
    }

    /// Return the directory containing this DLL itself (not the host executable).
    #[cfg(feature = "dev-local-ui")]
    pub fn current_module_dir() -> Option<PathBuf> {
        let mut hmod: *mut c_void = std::ptr::null_mut();
        let ok = unsafe {
            GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                    | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                current_module_dir as *const c_void,
                &mut hmod,
            )
        };
        if ok == 0 || hmod.is_null() {
            return None;
        }
        let mut cap: usize = 260;
        loop {
            let mut buf = vec![0u16; cap];
            let len = unsafe { GetModuleFileNameW(hmod, buf.as_mut_ptr(), cap as u32) } as usize;
            if len == 0 {
                return None;
            }
            if len < cap {
                let path = PathBuf::from(OsString::from_wide(&buf[..len]));
                return path.parent().map(|p| p.to_path_buf());
            }
            if cap >= 32_768 {
                return None;
            }
            cap *= 2;
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn is_readable(ptr: *const u8, len: usize) -> bool {
        !ptr.is_null() && len > 0
    }
    pub fn is_writable(ptr: *mut u8, len: usize) -> bool {
        !ptr.is_null() && len > 0
    }
    pub fn is_executable(ptr: *const u8) -> bool {
        !ptr.is_null()
    }
    pub fn lower_current_thread_priority() {}
    #[cfg(feature = "dev-local-ui")]
    pub fn current_module_dir() -> Option<std::path::PathBuf> {
        None
    }
}

#[cfg(feature = "dev-local-ui")]
pub use imp::current_module_dir;
pub use imp::{is_executable, is_readable, is_writable, lower_current_thread_priority};
