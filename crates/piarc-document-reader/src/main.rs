//! One-shot Office decoder. Reads only stdin, returns UTF-8 through stdout, never opens a
//! user path, renders active content or recalculates a formula. Core owns the deadline.
mod author;
use office_oxide::{Document, DocumentFormat, options::ParseOptions, xlsx::cell::CellRef};
use std::io::{self, Cursor, Read, Write};

const MAX_INPUT: u64 = 32 << 20;
const MAX_OUTPUT: usize = 16 << 20;

fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    if command.as_deref() == Some(std::ffi::OsStr::new("inspect"))
        || command.as_deref() == Some(std::ffi::OsStr::new("find"))
    {
        let result = inspect(
            command.as_deref() == Some(std::ffi::OsStr::new("find")),
            args.collect(),
        );
        if let Err(error) = result {
            eprintln!("Document inspection failed: {error}");
            return std::process::ExitCode::FAILURE;
        }
        return std::process::ExitCode::SUCCESS;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("author")) {
        let (Some(recipe), Some(output), None) = (args.next(), args.next(), args.next()) else {
            eprintln!("Usage: author RECIPE.json NEW_OUTPUT");
            return std::process::ExitCode::FAILURE;
        };
        if let Err(error) = author::run(recipe.as_ref(), output.as_ref()) {
            eprintln!("Document operation failed: {error}");
            return std::process::ExitCode::FAILURE;
        }
        return std::process::ExitCode::SUCCESS;
    }
    match convert() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(_) => std::process::ExitCode::FAILURE,
    }
}

fn convert() -> Result<(), Box<dyn std::error::Error>> {
    let format = std::env::args()
        .nth(1)
        .and_then(|s| DocumentFormat::from_extension(&s))
        .ok_or("unknown format")?;
    io::stdout()
        .lock()
        .write_all(&extract(io::stdin(), format)?)?;
    Ok(())
}

fn extract(
    source: impl Read,
    format: DocumentFormat,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut bytes = Vec::new();
    source.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err("input too large".into());
    }
    let doc = decode(bytes, format)?;
    let mut out = Output { bytes: Vec::new() };
    if let Some(book) = doc.as_xlsx() {
        for sheet in &book.worksheets {
            writeln!(out, "# Sheet: {}", sheet.name)?;
            for row in &sheet.rows {
                for cell in &row.cells {
                    let value = book.format_cell_value(cell);
                    if let Some(formula) = cell.formula() {
                        writeln!(out, "{}\t{}\t={}", cell.reference, value, formula)?;
                    } else if !value.is_empty() {
                        writeln!(out, "{}\t{}", cell.reference, value)?;
                    }
                }
            }
        }
    } else if let Some(book) = doc.as_xls() {
        for sheet in &book.sheets {
            writeln!(out, "# Sheet: {}", sheet.name)?;
            for (r, row) in sheet.rows.iter().enumerate() {
                for c in 0..row.len() {
                    if let Some(value) = sheet.display_text(r, c)
                        && !value.is_empty()
                    {
                        writeln!(
                            out,
                            "{}{}\t{}",
                            CellRef::col_name(u32::try_from(c)?),
                            r + 1,
                            value
                        )?;
                    }
                }
            }
        }
    } else {
        let mut ir = doc.to_ir();
        if ir.metadata.text_truncated {
            return Err("document exceeds extraction budget".into());
        }
        let slides = matches!(format, DocumentFormat::Ppt | DocumentFormat::Pptx);
        let mut has_text = false;
        for (index, section) in std::mem::take(&mut ir.sections).into_iter().enumerate() {
            ir.sections.push(section);
            let text = ir.to_markdown();
            has_text |= !text.trim().is_empty();
            writeln!(
                out,
                "# {} {}\n{text}",
                if slides { "Slide" } else { "Section" },
                index + 1
            )?;
            ir.sections.clear();
        }
        if !has_text {
            return Err("no extractable text".into());
        }
    }
    Ok(out.bytes)
}

/// Shell-only entry point for project files, including an @mention without an uploaded snapshot.
fn inspect(search: bool, args: Vec<std::ffi::OsString>) -> Result<(), Box<dyn std::error::Error>> {
    let path = std::path::Path::new(args.first().ok_or("missing input filename")?);
    if args.len() > 3 {
        return Err("too many arguments".into());
    }
    let n = |i: usize, default: usize| -> Result<usize, Box<dyn std::error::Error>> {
        let Some(v) = args.get(i) else {
            return Ok(default);
        };
        let number = v.to_str().ok_or("invalid number")?.parse::<usize>()?;
        if number == 0 {
            return Err("line numbers and limits start at one".into());
        }
        Ok(number)
    };
    let (query, from) = if search {
        let q = args
            .get(1)
            .and_then(|v| v.to_str())
            .filter(|s| !s.is_empty())
            .ok_or("missing search term")?;
        (Some(q.to_lowercase()), 1)
    } else {
        (None, n(1, 1)?)
    };
    let limit = n(2, 120)?;
    let ext = path
        .extension()
        .and_then(|v| v.to_str())
        .ok_or("missing file extension")?;
    let text = if ext.eq_ignore_ascii_case("pdf") {
        let doc = lopdf::Document::load_mem(&author::bytes(path, MAX_INPUT)?)?;
        if doc.is_encrypted() {
            return Err("PDF is encrypted".into());
        }
        let mut out = Output { bytes: Vec::new() };
        for page in doc.get_pages().keys() {
            writeln!(out, "# Page {page}\n{}", doc.extract_text(&[*page])?)?;
        }
        out.bytes
    } else {
        let format = DocumentFormat::from_extension(ext).ok_or("unsupported document type")?;
        extract(std::fs::File::open(path)?, format)?
    };
    let mut stdout = io::stdout().lock();
    for (index, line) in std::str::from_utf8(&text)?
        .lines()
        .enumerate()
        .skip(from - 1)
        .filter(|(_, line)| {
            query
                .as_ref()
                .is_none_or(|q| line.to_lowercase().contains(q))
        })
        .take(limit)
    {
        writeln!(stdout, "{}\t{}", index + 1, line)?;
    }
    Ok(())
}

fn decode(bytes: Vec<u8>, format: DocumentFormat) -> Result<Document, office_oxide::OfficeError> {
    let mut options = ParseOptions::strict();
    options.limits.package_bytes = 128 << 20;
    options.limits.memory_bytes = 192 << 20;
    options.limits.text_chars = MAX_OUTPUT;
    options.lazy_pictures = true;
    options.include_deleted_text = false;
    options.include_hidden_text = false;
    Document::from_reader_with(Cursor::new(bytes), format, &options)
}

struct Output {
    bytes: Vec<u8>,
}
impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > MAX_OUTPUT - self.bytes.len() {
            return Err(io::Error::other("extraction limit"));
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
