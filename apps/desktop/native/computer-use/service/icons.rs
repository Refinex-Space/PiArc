//! Icons of installed packaged apps, read in process from the Shell's AppsFolder.
//!
//! A packaged app's launch path is `shell:appsFolder\<AUMID>`, a Shell namespace item rather
//! than a file, so Electron's `app.getFileIcon` returns the generic document icon for it.
//! Spawning PowerShell per icon (as some desktop agents do) costs a second per row.

/// The AUMID inside a packaged launch path, when it has the `<family>!<app>` shape.
pub fn packaged_aumid(launch_path: &str) -> Option<&str> {
    let prefix = "shell:appsfolder\\";
    let head = launch_path.get(..prefix.len())?;
    if !head.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let aumid = &launch_path[prefix.len()..];
    let (family, app) = aumid.split_once('!')?;
    let plain = |s: &str| {
        !s.is_empty()
            && s.len() <= 256
            && !s.contains(['!', '\\', '/'])
            && !s.chars().any(|c| c.is_whitespace() || c.is_control())
    };
    (plain(family) && plain(app)).then_some(aumid)
}

/// A 32 × 32 PNG of the packaged app's icon, base64-encoded.
#[cfg(windows)]
pub fn packaged_png(aumid: &str) -> Option<String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use image::{ImageEncoder, codecs::png::PngEncoder};
    use windows::{
        Win32::{
            Foundation::SIZE,
            Graphics::Gdi::{
                BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS,
                DeleteDC, DeleteObject, GetDIBits, GetObjectW, HGDIOBJ,
            },
            System::Com::{COINIT_MULTITHREADED, CoInitializeEx},
            UI::Shell::{
                FOLDERID_AppsFolder, IShellItemImageFactory, KF_FLAG_DEFAULT,
                SHCreateItemInKnownFolder, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
            },
        },
        core::HSTRING,
    };
    const EDGE: i32 = 32;
    // SAFETY: COM is initialised for this blocking-pool thread (a repeated or differently
    // modelled initialisation only returns a status). The shell item and bitmap are owned
    // here: the bitmap is read into a local buffer of exactly EDGE * EDGE * 4 bytes through a
    // DC created for the call, and both GDI objects are released before returning.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let item: IShellItemImageFactory =
            SHCreateItemInKnownFolder(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, &HSTRING::from(aumid))
                .ok()?;
        let bitmap = item
            .GetImage(
                SIZE { cx: EDGE, cy: EDGE },
                SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
            )
            .ok()?;
        let object = HGDIOBJ(bitmap.0);
        let mut info = BITMAP::default();
        let read = GetObjectW(
            object,
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut info as *mut BITMAP).cast()),
        );
        let pixels = (read != 0 && info.bmWidth == EDGE && info.bmHeight.abs() == EDGE)
            .then(|| {
                let dc = CreateCompatibleDC(None);
                let mut header = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: EDGE,
                        biHeight: -EDGE,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut buffer = vec![0u8; (EDGE * EDGE * 4) as usize];
                let lines = GetDIBits(
                    dc,
                    bitmap,
                    0,
                    EDGE as u32,
                    Some(buffer.as_mut_ptr().cast()),
                    &mut header,
                    DIB_RGB_COLORS,
                );
                let _ = DeleteDC(dc);
                (lines == EDGE).then_some(buffer)
            })
            .flatten();
        let _ = DeleteObject(object);
        let mut rgba = pixels?;
        for px in rgba.chunks_exact_mut(4) {
            // GDI hands back premultiplied BGRA.
            let (b, g, r, a) = (px[0], px[1], px[2], px[3]);
            let un = |c: u8| {
                if a == 0 {
                    0
                } else {
                    ((u16::from(c) * 255 + u16::from(a) / 2) / u16::from(a)).min(255) as u8
                }
            };
            px.copy_from_slice(&[un(r), un(g), un(b), a]);
        }
        if rgba.chunks_exact(4).all(|px| px[3] == 0) {
            return None;
        }
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(
                &rgba,
                EDGE as u32,
                EDGE as u32,
                image::ExtendedColorType::Rgba8,
            )
            .ok()?;
        Some(STANDARD.encode(png))
    }
}

#[cfg(not(windows))]
pub fn packaged_png(_: &str) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::packaged_aumid;

    #[test]
    fn only_a_plain_packaged_launch_path_names_an_icon() {
        let calc = "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App";
        assert_eq!(
            packaged_aumid(&format!("shell:appsFolder\\{calc}")),
            Some(calc)
        );
        assert_eq!(
            packaged_aumid(&format!("Shell:AppsFolder\\{calc}")),
            Some(calc)
        );
        for bad in [
            "C:\\Windows\\System32\\notepad.exe",
            "shell:appsFolder\\NoBang",
            "shell:appsFolder\\a!b!c",
            "shell:appsFolder\\a!b\\..\\c",
            "shell:appsFolder\\a b!c",
            "shell:appsFolder\\!App",
        ] {
            assert_eq!(packaged_aumid(bad), None, "{bad}");
        }
    }
}
