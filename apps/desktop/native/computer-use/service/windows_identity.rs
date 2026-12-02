//! Package identity from the process, and version resources only from a verified PE.
use super::identity::Instance;
use serde_json::{Value, json};
use std::os::windows::ffi::OsStrExt;
use windows::{
    Win32::{
        Foundation::{CloseHandle, HWND},
        Security::{
            Cryptography::{CERT_X500_NAME_STR, CertNameToStrW, X509_ASN_ENCODING},
            WinTrust::*,
        },
        Storage::{
            FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW},
            Packaging::Appx::GetApplicationUserModelId,
        },
        System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    },
    core::{PCWSTR, PWSTR},
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn signer(path: PCWSTR) -> Option<String> {
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path,
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: records, path and union arm outlive WinVerifyTrust; certificate pointers are
    // borrowed from its verified state and are used only before STATEACTION_CLOSE.
    unsafe {
        let ok = WinVerifyTrustEx(HWND::default(), &mut action, &mut data) == 0;
        let name = ok
            .then(|| {
                let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
                if provider.is_null() {
                    return None;
                }
                let signed = WTHelperGetProvSignerFromChain(provider, 0, false, 0);
                if signed.is_null() {
                    return None;
                }
                let cert = WTHelperGetProvCertFromChain(signed, 0)
                    .as_ref()?
                    .pCert
                    .as_ref()?;
                let subject = &cert.pCertInfo.as_ref()?.Subject;
                let len = CertNameToStrW(X509_ASN_ENCODING, subject, CERT_X500_NAME_STR, None);
                if !(2..=4096).contains(&len) {
                    return None;
                }
                let mut buf = vec![0; len as usize];
                if CertNameToStrW(
                    X509_ASN_ENCODING,
                    subject,
                    CERT_X500_NAME_STR,
                    Some(&mut buf),
                ) != len
                {
                    return None;
                }
                String::from_utf16(&buf[..buf.len() - 1]).ok()
            })
            .flatten();
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrustEx(HWND::default(), &mut action, &mut data);
        name
    }
}

fn product(path: PCWSTR) -> Option<String> {
    // SAFETY: query pointers refer to the bounded version block. Validate pointer and length
    // against that allocation before reading UTF-16 or the language/codepage table.
    unsafe {
        let len = GetFileVersionInfoSizeW(path, None);
        if !(1..=1024 * 1024).contains(&len) {
            return None;
        }
        let mut block = vec![0u32; (len as usize).div_ceil(4)];
        GetFileVersionInfoW(path, None, len, block.as_mut_ptr().cast()).ok()?;
        let read = |key: &str, words: bool| -> Option<&[u16]> {
            let k = wide(key);
            let mut ptr = std::ptr::null_mut();
            let mut sz = 0;
            if !VerQueryValueW(block.as_ptr().cast(), PCWSTR(k.as_ptr()), &mut ptr, &mut sz)
                .as_bool()
                || ptr.is_null()
            {
                return None;
            }
            let bytes = if words { sz.checked_mul(2)? } else { sz };
            let offset = (ptr as usize).checked_sub(block.as_ptr() as usize)?;
            if (ptr as usize) % 2 != 0
                || bytes % 2 != 0
                || offset.checked_add(bytes as usize)? > len as usize
            {
                return None;
            }
            Some(std::slice::from_raw_parts(ptr.cast(), bytes as usize / 2))
        };
        let langs = read("\\VarFileInfo\\Translation", false)?;
        for pair in langs.chunks_exact(2) {
            if let Some(v) = read(
                &format!(
                    "\\StringFileInfo\\{:04x}{:04x}\\ProductName",
                    pair[0], pair[1]
                ),
                true,
            ) {
                if let Ok(name) = String::from_utf16(v.strip_suffix(&[0]).unwrap_or(v)) {
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
        }
        None
    }
}

pub fn identify(instance: &Instance) -> Value {
    let path: Vec<_> = instance
        .executable
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    // SAFETY: the borrowed process handle is closed exactly once after the OS identity query.
    let aumid = unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, instance.pid)
            .ok()
            .and_then(|p| {
                let mut buf = vec![0; 1024];
                let mut len = buf.len() as u32;
                let result = GetApplicationUserModelId(p, &mut len, Some(PWSTR(buf.as_mut_ptr())));
                let _ = CloseHandle(p);
                if result.is_ok() && len > 1 && len <= buf.len() as u32 {
                    String::from_utf16(&buf[..len as usize - 1]).ok()
                } else {
                    None
                }
            })
    };
    let signed = signer(PCWSTR(path.as_ptr()));
    let product = signed.as_ref().and_then(|_| product(PCWSTR(path.as_ptr())));
    json!({"platform":"windows","aumid":aumid,"publisherName":signed,"productName":product,
        "binaryName":instance.executable.file_name().and_then(|s|s.to_str())})
}
