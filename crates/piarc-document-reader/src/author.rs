//! Explicit shell entry point used by the bundled skills. The attachment ingestion path
//! never accepts recipes. Each authoring operation publishes a new file after conversion.
use office_oxide::{
    docx::{edit::EditableDocx, write::DocxWriter},
    pptx::{edit::EditablePptx, write::PptxWriter},
    xlsx::{
        edit::{CellValue, EditableXlsx},
        write::{CellData, XlsxWriter},
    },
};
use serde::Deserialize;
use std::{
    collections::BTreeSet,
    fs::File,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Recipe {
    /// Create a document from structured Markdown, retaining native headings, lists and tables.
    Markdown {
        source: PathBuf,
    },
    /// Convert a legacy Office attachment into its modern editable counterpart.
    Modernize {
        source: PathBuf,
    },
    Word {
        title: String,
        paragraphs: Vec<String>,
    },
    Presentation {
        slides: Vec<Slide>,
    },
    Workbook {
        sheets: Vec<Sheet>,
    },
    Replace {
        source: PathBuf,
        find: String,
        replacement: String,
    },
    Cell {
        source: PathBuf,
        sheet: usize,
        address: String,
        value: Value,
    },
    PdfPages {
        source: PathBuf,
        pages: BTreeSet<u32>,
    },
}
#[derive(Deserialize)]
struct Slide {
    title: String,
    points: Vec<String>,
}
#[derive(Deserialize)]
struct Sheet {
    name: String,
    rows: Vec<Vec<Value>>,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Value {
    Text(String),
    Number(f64),
    Boolean(bool),
    Formula { formula: String },
    Empty(()),
}
impl From<Value> for CellData {
    fn from(value: Value) -> Self {
        match value {
            Value::Text(v) => Self::String(v),
            Value::Number(v) => Self::Number(v),
            Value::Boolean(v) => Self::Boolean(v),
            Value::Formula { formula } => Self::Formula(formula),
            Value::Empty(()) => Self::Empty,
        }
    }
}

pub(super) fn bytes(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err("input exceeds file budget".into());
    }
    Ok(data)
}
fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub(super) fn run(recipe: &Path, output: &Path) -> Result<()> {
    let plan: Recipe = serde_json::from_slice(&bytes(recipe, 4 << 20)?)?;
    let ext = extension(output);
    let mut target = Cursor::new(Vec::new());
    match plan {
        Recipe::Markdown { source } => {
            let format = modern(&ext)?;
            let md = String::from_utf8(bytes(&source, super::MAX_INPUT)?)?;
            office_oxide::create::create_from_markdown_to_writer(&md, format, &mut target)?;
        }
        Recipe::Modernize { source } => {
            let format = modern(&ext)?;
            let old = extension(&source);
            if !matches!(
                (old.as_str(), ext.as_str()),
                ("doc", "docx") | ("xls", "xlsx") | ("ppt", "pptx")
            ) {
                return Err("choose the matching modern Office extension".into());
            }
            let original =
                office_oxide::DocumentFormat::from_extension(&old).ok_or("unsupported input")?;
            let doc = super::decode(bytes(&source, super::MAX_INPUT)?, original)?;
            office_oxide::create::create_from_ir_to_writer(&doc.to_ir(), format, &mut target)?;
        }
        Recipe::Word { title, paragraphs } if ext == "docx" => {
            let mut writer = DocxWriter::new();
            writer.add_heading(&title, 1);
            for p in paragraphs {
                writer.add_paragraph(&p);
            }
            writer.write_to(&mut target)?;
        }
        Recipe::Presentation { slides } if ext == "pptx" && !slides.is_empty() => {
            write_slides(slides, &mut target)?;
        }
        Recipe::Workbook { sheets } if ext == "xlsx" && !sheets.is_empty() => {
            let mut writer = XlsxWriter::new();
            for sheet in sheets {
                let mut new = writer.add_sheet(&sheet.name);
                for row in sheet.rows {
                    new.add_row(row.into_iter().map(Into::into).collect());
                }
            }
            writer.write_to(&mut target)?;
        }
        Recipe::Replace {
            source,
            find,
            replacement,
        } if !find.is_empty() && extension(&source) == ext => {
            replace_text(&source, &ext, &find, &replacement, &mut target)?;
        }
        Recipe::Cell {
            source,
            sheet,
            address,
            value,
        } if ext == "xlsx" && sheet > 0 => {
            let mut doc =
                EditableXlsx::from_reader(Cursor::new(bytes(&source, super::MAX_INPUT)?))?;
            let cell = match value {
                Value::Text(v) => CellValue::String(v),
                Value::Number(v) => CellValue::Number(v),
                Value::Boolean(v) => CellValue::Boolean(v),
                Value::Empty(()) => CellValue::Empty,
                Value::Formula { .. } => return Err("cell edit expects a literal value".into()),
            };
            doc.set_cell(sheet - 1, &address, cell)?;
            doc.write_to(&mut target)?;
        }
        Recipe::PdfPages { source, pages } if ext == "pdf" && !pages.is_empty() => {
            keep_pdf_pages(&source, &pages, &mut target)?;
        }
        _ => return Err("invalid recipe or output extension".into()),
    }
    publish(output, target.get_ref())
}

fn modern(ext: &str) -> Result<office_oxide::DocumentFormat> {
    if !matches!(ext, "docx" | "pptx" | "xlsx") {
        return Err("expected a modern Office output extension".into());
    }
    office_oxide::DocumentFormat::from_extension(ext).ok_or_else(|| "unsupported output".into())
}

fn publish(output: &Path, data: &[u8]) -> Result<()> {
    let mut file = File::create_new(output)?;
    if let Err(error) = file.write_all(data).and_then(|()| file.sync_all()) {
        drop(file);
        std::fs::remove_file(output)?;
        return Err(error.into());
    }
    Ok(())
}

fn replace_text(
    source: &Path,
    ext: &str,
    find: &str,
    replacement: &str,
    target: &mut Cursor<Vec<u8>>,
) -> Result<()> {
    let input = Cursor::new(bytes(source, super::MAX_INPUT)?);
    if ext == "docx" {
        let mut doc = EditableDocx::from_reader(input)?;
        if doc.replace_text(find, replacement) == 0 {
            return Err("no matching text".into());
        }
        doc.write_to(&mut *target)?;
    } else if ext == "pptx" {
        let mut doc = EditablePptx::from_reader(input)?;
        if doc.replace_text(find, replacement) == 0 {
            return Err("no matching text".into());
        }
        doc.write_to(&mut *target)?;
    } else {
        return Err("text replacement needs DOCX or PPTX".into());
    }
    Ok(())
}

fn keep_pdf_pages(
    source: &Path,
    pages: &BTreeSet<u32>,
    target: &mut Cursor<Vec<u8>>,
) -> Result<()> {
    let mut doc = lopdf::Document::load_mem(&bytes(source, super::MAX_INPUT)?)?;
    if doc.is_encrypted() {
        return Err("PDF is encrypted".into());
    }
    let all = doc.get_pages();
    if pages.iter().any(|p| !all.contains_key(p)) {
        return Err("page outside PDF".into());
    }
    doc.delete_pages(
        &all.keys()
            .filter(|p| !pages.contains(p))
            .copied()
            .collect::<Vec<_>>(),
    );
    doc.prune_objects();
    doc.save_to(target)?;
    Ok(())
}

fn write_slides(slides: Vec<Slide>, target: &mut Cursor<Vec<u8>>) -> Result<()> {
    let mut writer = PptxWriter::new();
    for slide in slides {
        let new = writer.add_slide();
        new.set_title(&slide.title);
        new.add_bullet_list(&slide.points.iter().map(String::as_str).collect::<Vec<_>>());
    }
    writer.write_to(target)?;
    Ok(())
}
