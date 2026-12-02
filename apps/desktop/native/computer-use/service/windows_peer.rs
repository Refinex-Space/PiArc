// Validate both inherited standard handles against the OS process which created their named
// pipe endpoints. The parent's PID is never accepted from a command line or environment.
use std::{
    ffi::OsString,
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    path::Path,
};
use windows::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    },
};
use windows::core::PWSTR;

#[link(name = "kernel32")]
extern "system" {
    fn GetNamedPipeServerProcessId(pipe: *mut std::ffi::c_void, id: *mut u32) -> i32;
}

pub fn admitted(expected: &Path) -> bool {
    let mut source = 0u32;
    let mut sink = 0u32;
    // SAFETY: borrowed standard handles and live output variables, no handle ownership transfer.
    unsafe {
        if GetNamedPipeServerProcessId(std::io::stdin().as_raw_handle(), &mut source) == 0
            || GetNamedPipeServerProcessId(std::io::stdout().as_raw_handle(), &mut sink) == 0
            || source == 0
            || source == std::process::id()
            || source != sink
        {
            return false;
        }
    }
    struct Peer(HANDLE);
    impl Drop for Peer {
        fn drop(&mut self) {
            // SAFETY: this object owns the process handle returned by OpenProcess.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
    // SAFETY: query-only access, and image is a live UTF-16 buffer with the reported length.
    let result = unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, source) else {
            return false;
        };
        let peer = Peer(process);
        let mut image = vec![0u16; 32768];
        let mut len = image.len() as u32;
        if QueryFullProcessImageNameW(
            peer.0,
            PROCESS_NAME_WIN32,
            PWSTR(image.as_mut_ptr()),
            &mut len,
        )
        .is_err()
        {
            return false;
        }
        std::path::PathBuf::from(OsString::from_wide(&image[..len as usize])).canonicalize()
    };
    matches!((result,expected.canonicalize()),(Ok(actual),Ok(sealed)) if actual == sealed)
}
