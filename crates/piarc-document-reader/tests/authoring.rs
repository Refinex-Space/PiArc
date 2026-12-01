//! Exercise the shipped CLI contract, including new-file semantics and editable outputs.
use serde_json::{Value, json};
use std::{
    fs::File,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

struct Work(PathBuf);
impl Work {
    fn new(name: &str) -> Self {
        let p = std::env::temp_dir().join(format!("piarc document {name} {}", std::process::id()));
        std::fs::create_dir_all(&p).expect("workspace");
        Self(p)
    }
    fn author(&self, recipe: Value, output: &str) -> bool {
        let f = self.0.join("recipe.json");
        std::fs::write(&f, recipe.to_string()).expect("recipe");
        Command::new(env!("CARGO_BIN_EXE_piarc-document-reader"))
            .current_dir(&self.0)
            .args(["author", "recipe.json", output])
            .output()
            .expect("author")
            .status
            .success()
    }
    fn inspect(&self, name: &str) -> String {
        let path = self.0.join(name);
        let run = Command::new(env!("CARGO_BIN_EXE_piarc-document-reader"))
            .arg(path.extension().expect("extension"))
            .stdin(Stdio::from(File::open(path).expect("file")))
            .output()
            .expect("reader");
        assert!(run.status.success());
        String::from_utf8(run.stdout).expect("text")
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn native_office_edits_preserve_the_source_and_can_be_read_back() {
    let work = Work::new("edit");
    for (ext, recipe) in [
        (
            "docx",
            json!({"kind":"word","title":"Draft","paragraphs":["Exact wording"]}),
        ),
        (
            "pptx",
            json!({"kind":"presentation","slides":[{"title":"Draft","points":["Exact wording"]}]}),
        ),
    ] {
        let source = format!("original.{ext}");
        let output = format!("edited.{ext}");
        assert!(work.author(recipe.clone(), &source));
        assert!(!work.author(recipe, &source));
        assert!(work.author(json!({"kind":"replace","source":source,"find":"Exact wording","replacement":"Revised wording"}),&output));
        assert!(work.inspect(&output).contains("Revised wording"));
        assert!(work.inspect(&source).contains("Exact wording"));
    }
    assert!(work.author(json!({"kind":"workbook","sheets":[{"name":"Budget","rows":[["Amount"],[21],[{"formula":"SUM(A2:A2)"}]]}]}),"source.xlsx"));
    assert!(work.author(
        json!({"kind":"cell","source":"source.xlsx","sheet":1,"address":"A2","value":42}),
        "edited.xlsx"
    ));
    let result = work.inspect("edited.xlsx");
    assert!(result.contains("A2\t42"));
    assert!(result.contains("=SUM(A2:A2)"));
}

#[test]
fn pdf_subset_preserves_page_content_and_rejects_missing_pages() {
    let work = Work::new("pdf");
    let source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/scenarios/fixtures/report.pdf");
    assert!(work.author(
        json!({"kind":"pdfPages","source":source,"pages":[2,12]}),
        "pages.pdf"
    ));
    let doc = lopdf::Document::load(work.0.join("pages.pdf")).expect("new PDF");
    assert_eq!(doc.get_pages().len(), 2);
    assert!(
        doc.extract_text(&[2])
            .expect("text")
            .contains("Report page 12")
    );
    assert!(!work.author(
        json!({"kind":"pdfPages","source":source,"pages":[13]}),
        "invalid.pdf"
    ));
    assert!(!work.0.join("invalid.pdf").exists());
}

#[test]
fn markdown_writes_native_structure() {
    let work = Work::new("markdown");
    std::fs::write(
        work.0.join("input.md"),
        "# Overview\n\n| Name | Qty |\n|---|---|\n| Sample | 12 |\n",
    )
    .expect("input");
    assert!(work.author(json!({"kind":"markdown","source":"input.md"}), "table.docx"));
    let doc = work.inspect("table.docx");
    assert!(doc.contains("Overview") && doc.contains("Sample") && doc.contains("12"));
}
