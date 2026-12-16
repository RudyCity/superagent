//! Best-effort raw terminal mode for stdin.
//!
//! Windows goes through the console API (VT input so keystrokes arrive as
//! bytes, mirroring Node's raw stdin). Unix goes through libc termios with
//! `cfmakeraw`. Failure is silently ignored, matching the TypeScript
//! client's tolerance for `setRawMode` errors.

pub struct RawModeGuard {
    #[cfg(windows)]
    saved: Option<u32>,
    #[cfg(unix)]
    saved: Option<Vec<u8>>,
}

impl RawModeGuard {
    pub fn enable() -> RawModeGuard {
        #[cfg(windows)]
        {
            RawModeGuard { saved: imp::enable() }
        }
        #[cfg(unix)]
        {
            RawModeGuard { saved: imp::enable() }
        }
        #[cfg(not(any(windows, unix)))]
        {
            RawModeGuard {}
        }
    }

    fn restore(&mut self) {
        #[cfg(windows)]
        {
            if let Some(mode) = self.saved.take() {
                imp::restore(mode);
            }
        }
        #[cfg(unix)]
        {
            if let Some(saved) = self.saved.take() {
                imp::restore(&saved);
            }
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = self;
        }
    }
}

impl Drop for RawModeGuard {
    fn drop(&mut self) {
        self.restore();
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;

    const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
    const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
    const ENABLE_LINE_INPUT: u32 = 0x0002;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    const ENABLE_VIRTUAL_TERMINAL_INPUT: u32 = 0x0200;

    extern "system" {
        fn GetStdHandle(handle: u32) -> *mut c_void;
        fn GetConsoleMode(handle: *mut c_void, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: *mut c_void, mode: u32) -> i32;
    }

    fn input_handle() -> *mut c_void {
        unsafe { GetStdHandle(STD_INPUT_HANDLE) }
    }

    pub fn enable() -> Option<u32> {
        let handle = input_handle();
        if handle.is_null() {
            return None;
        }
        let mut mode: u32 = 0;
        if unsafe { GetConsoleMode(handle, &mut mode) } == 0 {
            return None;
        }
        let raw = (mode & !(ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT))
            | ENABLE_VIRTUAL_TERMINAL_INPUT;
        if unsafe { SetConsoleMode(handle, raw) } == 0 {
            return None;
        }
        Some(mode)
    }

    pub fn restore(mode: u32) {
        let handle = input_handle();
        if !handle.is_null() {
            unsafe {
                SetConsoleMode(handle, mode);
            }
        }
    }
}

#[cfg(unix)]
mod imp {
    const TCSANOW: i32 = 0;
    const TERMIOS_LEN: usize = 256;

    extern "C" {
        fn tcgetattr(fd: i32, termios: *mut u8) -> i32;
        fn tcsetattr(fd: i32, action: i32, termios: *const u8) -> i32;
        fn cfmakeraw(termios: *mut u8);
    }

    pub fn enable() -> Option<Vec<u8>> {
        let mut saved = vec![0u8; TERMIOS_LEN];
        if unsafe { tcgetattr(0, saved.as_mut_ptr()) } != 0 {
            return None;
        }
        let mut raw = saved.clone();
        unsafe {
            cfmakeraw(raw.as_mut_ptr());
            if tcsetattr(0, TCSANOW, raw.as_ptr()) != 0 {
                return None;
            }
        }
        Some(saved)
    }

    pub fn restore(saved: &[u8]) {
        unsafe {
            tcsetattr(0, TCSANOW, saved.as_ptr());
        }
    }
}
