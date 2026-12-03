//! Bounded structural validation and actual duration of the supported narration formats.
fn wav(bytes: &[u8]) -> Option<f64> {
    if bytes.get(0..4)? != b"RIFF" || bytes.get(8..12)? != b"WAVE" {
        return None;
    }
    let le = |b: &[u8]| Some(u32::from_le_bytes(b.get(..4)?.try_into().ok()?));
    let end = usize::try_from(le(&bytes[4..])?).ok()?.checked_add(8)?;
    let mut area = bytes.get(12..end)?;
    let mut rate = None;
    let mut length = None;
    while area.len() >= 8 {
        let n = usize::try_from(le(&area[4..])?).ok()?;
        let data = area.get(8..8usize.checked_add(n)?)?;
        match &area[..4] {
            b"fmt "
                if data.len() >= 16
                    && matches!(u16::from_le_bytes(data[..2].try_into().ok()?), 1 | 3) =>
            {
                rate = le(&data[8..])
            }
            b"data" => length = Some(n),
            _ => {}
        }
        area = area.get(8 + n + (n % 2)..)?;
    }
    let seconds = length? as f64 / f64::from(rate?);
    (seconds.is_finite() && seconds > 0.0).then_some(seconds)
}
fn mp3(bytes: &[u8]) -> Option<f64> {
    let mut pos = 0usize;
    if bytes.starts_with(b"ID3") {
        let flags = *bytes.get(5)?;
        let mut size = 0usize;
        for &b in bytes.get(6..10)? {
            if b >= 128 {
                return None;
            }
            size = (size << 7) + usize::from(b);
        }
        pos = 10 + size + if flags & 16 != 0 { 10 } else { 0 };
    }
    let mut seconds = 0.0;
    let mut frames = 0;
    while pos < bytes.len() {
        let tail = bytes.get(pos..)?;
        if tail.len() == 128 && tail.starts_with(b"TAG") {
            break;
        }
        let h = u32::from_be_bytes(tail.get(..4)?.try_into().ok()?);
        if h >> 21 != 2047 || (h >> 17) & 3 != 1 {
            return None;
        }
        let version = (h >> 19) & 3;
        let index = ((h >> 12) & 15) as usize;
        let rate_index = ((h >> 10) & 3) as usize;
        if version == 1 || index == 0 || index == 15 || rate_index == 3 {
            return None;
        }
        let rate = [44100, 48000, 32000][rate_index]
            / match version {
                3 => 1,
                2 => 2,
                _ => 4,
            };
        let kbps = if version == 3 {
            [
                0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
            ][index]
        } else {
            [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][index]
        };
        let samples = if version == 3 { 1152 } else { 576 };
        let size = ((samples / 8) * kbps * 1000 / rate + ((h >> 9) & 1)) as usize;
        if size < 4 || size > tail.len() {
            return None;
        }
        pos += size;
        frames += 1;
        seconds += f64::from(samples) / f64::from(rate);
    }
    (frames >= 2).then_some(seconds)
}
pub(super) fn duration(mime: &str, bytes: &[u8]) -> Option<f64> {
    match mime {
        "audio/mpeg" => mp3(bytes),
        "audio/wav" | "audio/x-wav" => wav(bytes),
        _ => None,
    }
}
