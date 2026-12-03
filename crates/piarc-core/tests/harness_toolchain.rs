//! H10: real project processes and same-volume publication through Core's production file primitives.
#[cfg(target_os = "macos")]
use piarc_core::agent_host::Peer;
#[cfg(target_os = "macos")]
use piarc_core::tool_io::{CommandEnv, ToolIo, ToolIoConfig};
use piarc_fs::DirectoryBinding as Dir;
#[cfg(target_os = "macos")]
use serde_json::json;
use std::fs;
use std::path::PathBuf;

struct Tree(PathBuf);
impl Tree {
    fn new(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("piarc H10 中文 {name} {}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}
impl Drop for Tree {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn the_real_project_command_starts_without_node_and_never_runs_its_test() {
    let tree = Tree::new("missing");
    let ws = tree.0.join("project");
    fs::create_dir(&ws).unwrap();
    fs::write(
        ws.join("project.test.cjs"),
        "require('node:fs').writeFileSync('ran','yes')",
    )
    .unwrap();
    let io = ToolIo::new(ToolIoConfig {
        command_env: CommandEnv::Fixed(vec![("PATH".into(), "/usr/bin:/bin".into())]),
        ..ToolIoConfig::new(tree.0.join("data"))
    });
    io.open_session("project", &ws, &ws).unwrap();
    let (peer, mut frames) = Peer::channel(32);
    let reader = tokio::spawn(async move { while frames.recv().await.is_some() {} });
    let p = json!({"sessionId":"project","requestId":"missing","command":"node --test project.test.cjs","shell":"bash"});
    let result = io
        .dispatch("exec/run", p.as_object().unwrap().clone(), peer)
        .await
        .unwrap();
    assert_eq!(result["exitCode"], 127, "{result}");
    assert!(result.to_string().contains("command not found"));
    assert!(!ws.join("ran").exists());
    assert!(!tree.0.join("data/toolchains").exists());
    reader.abort();
}

#[test]
fn publication_refuses_a_foreign_file_and_checks_both_source_and_destination_identity() {
    let tree = Tree::new("exclusive");
    let base = Dir::existing_directory(&tree.0).unwrap();
    let source = base.private_child("stage", false).unwrap();
    let target = base.private_child("target", false).unwrap();
    let file = source.new_private_file("node").unwrap();
    let id = Dir::file_id(&file).unwrap();
    drop(file);
    fs::write(tree.0.join("target/node"), "mine").unwrap();
    assert!(target.publish_member(&source, "node", id).is_err());
    assert_eq!(fs::read(tree.0.join("target/node")).unwrap(), b"mine");
    fs::rename(tree.0.join("stage/node"), tree.0.join("stage/old")).unwrap();
    fs::write(tree.0.join("stage/node"), "replacement").unwrap();
    assert!(source.remove_owned_file("node", id).is_err());
    assert_eq!(fs::read(tree.0.join("stage/node")).unwrap(), b"replacement");
    assert!(target.publish_member(&source, "node", id).is_err());
}

#[test]
fn concurrent_publications_select_one_file_and_cleanup_preserves_siblings() {
    let tree = Tree::new("concurrent");
    let base = Dir::existing_directory(&tree.0).unwrap();
    let target = base.private_child("target", false).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let wins = std::thread::scope(|scope| {
        let mut workers = Vec::new();
        for name in ["one", "two"] {
            let stage = base.private_child(name, false).unwrap();
            let file = stage.new_private_file("node").unwrap();
            let id = Dir::file_id(&file).unwrap();
            drop(file);
            let (barrier, target) = (&barrier, &target);
            workers.push(scope.spawn(move || {
                barrier.wait();
                target.publish_member(&stage, "node", id).is_ok()
            }));
        }
        workers
            .into_iter()
            .map(|t| usize::from(t.join().unwrap()))
            .sum::<usize>()
    });
    assert_eq!(wins, 1);
    fs::write(tree.0.join("target/notes"), "user file").unwrap();
    assert!(target.remove_empty().is_err());
    assert_eq!(fs::read(tree.0.join("target/notes")).unwrap(), b"user file");
}
