//! Platform-owned password input for the workbench. There is no DOM, browser target,
//! clipboard read, plaintext JavaScript return value or credential persistence by the dialog.
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Labels {
    title: String,
    detail: String,
    save: String,
    cancel: String,
    user: String,
}

pub(crate) fn error() -> piarc_core::Error {
    piarc_core::Error::InvalidArgument {
        field: "credential",
        reason: "nativeCredentialInputUnavailable".into(),
    }
}

pub(crate) fn prompt(labels: &Labels) -> piarc_core::Result<Option<String>> {
    if [
        &labels.title,
        &labels.detail,
        &labels.save,
        &labels.cancel,
        &labels.user,
    ]
    .iter()
    .any(|s| s.is_empty() || s.contains('\0') || s.encode_utf16().count() > 1024)
    {
        return Err(error());
    }
    platform(labels)
}

#[cfg(target_os = "macos")]
fn platform(labels: &Labels) -> piarc_core::Result<Option<String>> {
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSSecureTextField};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    let mtm = MainThreadMarker::new().ok_or_else(error)?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&labels.title));
    alert.setInformativeText(&NSString::from_str(&labels.detail));
    alert.addButtonWithTitle(&NSString::from_str(&labels.save));
    alert.addButtonWithTitle(&NSString::from_str(&labels.cancel));
    let field = NSSecureTextField::initWithFrame(
        NSSecureTextField::alloc(mtm),
        NSRect::new(NSPoint::new(0., 0.), NSSize::new(320., 24.)),
    );
    alert.setAccessoryView(Some(&field));
    alert.window().setInitialFirstResponder(Some(&field));
    let accepted = alert.runModal() == NSAlertFirstButtonReturn;
    let password = accepted.then(|| field.stringValue().to_string());
    field.setStringValue(&NSString::from_str(""));
    Ok(password)
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "CredUI needs counted writable UTF-16 buffers and an owner window"
)]
fn platform(labels: &Labels) -> piarc_core::Result<Option<String>> {
    use windows_sys::Win32::Foundation::ERROR_CANCELLED;
    use windows_sys::Win32::Security::Credentials::{
        CREDUI_FLAGS_ALWAYS_SHOW_UI, CREDUI_FLAGS_DO_NOT_PERSIST, CREDUI_FLAGS_GENERIC_CREDENTIALS,
        CREDUI_FLAGS_KEEP_USERNAME, CREDUI_INFOW, CredUIPromptForCredentialsW,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetActiveWindow;
    use zeroize::Zeroizing;
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let title = wide(&labels.title);
    let detail = wide(&labels.detail);
    let target = wide("PiArc environment credential");
    let mut user = wide(&labels.user);
    user.resize(514, 0);
    let mut password = Zeroizing::new(vec![0u16; 514]);
    // SAFETY: this runs on Electron's GUI thread. GetActiveWindow returns a borrowed HWND.
    let parent = unsafe { GetActiveWindow() };
    let info = CREDUI_INFOW {
        cbSize: std::mem::size_of::<CREDUI_INFOW>() as u32,
        hwndParent: parent,
        pszMessageText: detail.as_ptr(),
        pszCaptionText: title.as_ptr(),
        hbmBanner: std::ptr::null_mut(),
    };
    let mut save = 0;
    // SAFETY: strings are NUL terminated, mutable buffers match the given character counts,
    // and all pointers stay live until the synchronous modal function returns.
    let status = unsafe {
        CredUIPromptForCredentialsW(
            &info,
            target.as_ptr(),
            std::ptr::null(),
            0,
            user.as_mut_ptr(),
            user.len() as u32,
            password.as_mut_ptr(),
            password.len() as u32,
            &mut save,
            CREDUI_FLAGS_ALWAYS_SHOW_UI
                | CREDUI_FLAGS_DO_NOT_PERSIST
                | CREDUI_FLAGS_GENERIC_CREDENTIALS
                | CREDUI_FLAGS_KEEP_USERNAME,
        )
    };
    if status == ERROR_CANCELLED {
        return Ok(None);
    }
    if status != 0 {
        return Err(error());
    }
    let length = password.iter().position(|c| *c == 0).ok_or_else(error)?;
    Ok(Some(
        String::from_utf16(&password[..length]).map_err(|_| error())?,
    ))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn platform(_: &Labels) -> piarc_core::Result<Option<String>> {
    Err(error())
}
