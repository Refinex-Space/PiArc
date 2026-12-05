use super::*;

struct Data(PathBuf);

impl Data {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "piarc 全局指令 {}",
            crate::sessions::new_session_id().expect("id")
        ));
        fs::create_dir_all(&dir).expect("data");
        Self(dir.canonicalize().expect("canonical data"))
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    fn write(&self, name: &str, bytes: &[u8]) {
        fs::write(self.file(name), bytes).expect("write");
    }
}

impl Drop for Data {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_missing_file_is_created_on_save() {
    let data = Data::new();
    let empty = view(&data.0).expect("view");
    assert_eq!(
        empty,
        View {
            path: piarc_fs::display(&data.file("AGENTS.md")),
            exists: false,
            content: String::new(),
            hash: None,
        }
    );
    let saved = save(&data.0, "# Rules\nBe brief.\n", None).expect("save");
    assert!(saved.exists);
    assert_eq!(
        fs::read(data.file("AGENTS.md")).expect("read"),
        b"# Rules\nBe brief.\n"
    );
    assert_eq!(
        saved.hash.as_deref(),
        Some(hash(b"# Rules\nBe brief.\n").as_str())
    );
}

#[test]
fn the_page_edits_agents_md_in_the_data_directory() {
    let data = Data::new();
    data.write("AGENTS.md", b"piarc");
    data.write("MEMORY.md", b"legacy");
    let shown = view(&data.0).expect("view");
    assert_eq!(shown.path, piarc_fs::display(&data.file("AGENTS.md")));
    assert_eq!(shown.content, "piarc");
    save(&data.0, "changed", shown.hash.as_deref()).expect("save");
    assert_eq!(fs::read(data.file("AGENTS.md")).expect("read"), b"changed");
    assert_eq!(fs::read(data.file("MEMORY.md")).expect("read"), b"legacy");
}

#[test]
fn memory_md_becomes_agents_md_once() {
    let data = Data::new();
    assert_eq!(migrate(&data.0).expect("migrate"), Migration::Nothing);
    data.write("MEMORY.md", b"\xEF\xBB\xBFold rules\r\n");
    assert_eq!(migrate(&data.0).expect("migrate"), Migration::Renamed);
    assert!(!data.file("MEMORY.md").exists());
    assert_eq!(
        fs::read(data.file("AGENTS.md")).expect("read"),
        b"\xEF\xBB\xBFold rules\r\n"
    );
    assert_eq!(view(&data.0).expect("view").content, "old rules\r\n");
    assert_eq!(migrate(&data.0).expect("again"), Migration::Nothing);
}

#[test]
fn an_existing_agents_md_keeps_memory_md_untouched() {
    let data = Data::new();
    data.write("AGENTS.md", b"current");
    data.write("MEMORY.md", b"legacy");
    assert_eq!(migrate(&data.0).expect("migrate"), Migration::LegacyKept);
    assert_eq!(fs::read(data.file("AGENTS.md")).expect("read"), b"current");
    assert_eq!(fs::read(data.file("MEMORY.md")).expect("read"), b"legacy");
}

#[test]
fn a_save_on_a_changed_file_is_refused_and_leaves_it_alone() {
    let data = Data::new();
    data.write("AGENTS.md", b"first");
    let shown = view(&data.0).expect("view");
    data.write("AGENTS.md", b"edited elsewhere");
    let error = save(&data.0, "mine", shown.hash.as_deref()).expect_err("stale");
    assert_eq!(error.kind(), ErrorKind::FileModified);
    assert_eq!(
        fs::read(data.file("AGENTS.md")).expect("read"),
        b"edited elsewhere"
    );
    // A file created after a view of a missing one is a change too.
    let other = Data::new();
    let _ = view(&other.0).expect("view");
    other.write("AGENTS.md", b"new");
    let error = save(&other.0, "mine", None).expect_err("created meanwhile");
    assert_eq!(error.kind(), ErrorKind::FileModified);
}

#[test]
fn bom_and_crlf_are_kept() {
    let data = Data::new();
    data.write("AGENTS.md", b"\xEF\xBB\xBFone\r\ntwo\r\n");
    let shown = view(&data.0).expect("view");
    assert_eq!(shown.content, "one\r\ntwo\r\n");
    save(&data.0, "one\ntwo\nthree\n", shown.hash.as_deref()).expect("save");
    assert_eq!(
        fs::read(data.file("AGENTS.md")).expect("read"),
        b"\xEF\xBB\xBFone\r\ntwo\r\nthree\r\n"
    );
}

#[test]
fn oversized_content_is_refused() {
    let data = Data::new();
    let big = "x".repeat(MAX_BYTES + 1);
    assert_eq!(
        save(&data.0, &big, None).expect_err("too large").kind(),
        ErrorKind::InvalidParams
    );
    assert!(!data.file("AGENTS.md").exists());
}

#[cfg(unix)]
#[test]
fn a_linked_file_is_written_through_its_link() {
    let data = Data::new();
    let dotfiles = data.0.join("dotfiles");
    fs::create_dir_all(&dotfiles).expect("dotfiles");
    fs::write(dotfiles.join("AGENTS.md"), b"linked").expect("target");
    std::os::unix::fs::symlink(dotfiles.join("AGENTS.md"), data.file("AGENTS.md")).expect("link");
    let shown = view(&data.0).expect("view");
    assert_eq!(shown.content, "linked");
    save(&data.0, "through", shown.hash.as_deref()).expect("save");
    assert!(
        fs::symlink_metadata(data.file("AGENTS.md"))
            .expect("meta")
            .is_symlink()
    );
    assert_eq!(
        fs::read(dotfiles.join("AGENTS.md")).expect("read"),
        b"through"
    );
}
