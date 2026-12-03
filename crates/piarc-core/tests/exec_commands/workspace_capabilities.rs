use super::*;
use std::path::Path;
use std::process::Command;

fn installed_git() -> PathBuf {
    let candidates = if cfg!(target_os = "macos") {
        &[
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        ][..]
    } else {
        &["/usr/bin/git", "/bin/git"][..]
    };
    candidates
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .expect("actual developer Git, not the macOS launcher")
}

fn controlled_env(path: &Path) -> CommandEnv {
    CommandEnv::Fixed(vec![("PATH".into(), path.as_os_str().to_owned())])
}

fn git(fixture: &Fixture, cwd: &Path, args: &[&str]) -> String {
    let command = Command::new(installed_git())
        .env_clear()
        .env("HOME", &fixture.root)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("LC_ALL", "C")
        .current_dir(cwd)
        .args(args)
        .output()
        .expect("fixture git");
    assert!(
        command.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&command.stderr)
    );
    String::from_utf8(command.stdout).expect("fixture output")
}

fn init_git_with_commit(fixture: &Fixture, cwd: &Path) {
    git(fixture, cwd, &["init", "-q", "--template=", "-b", "main"]);
    git(
        fixture,
        cwd,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "baseline",
        ],
    );
}

async fn observe(fixture: &Fixture, capability: &str, cwd: Option<&str>) -> Value {
    let mut input = json!({"capability": capability, "relevance":"required","purpose":"inspect the existing tool"});
    if let Some(cwd) = cwd {
        input["cwd"] = json!(cwd);
    }
    fixture
        .call(
            "workspace/capabilities",
            json!({"input":input,"toolCallId":"observe"}),
        )
        .await
}

#[tokio::test]
async fn workspace_capabilities_distinguish_two_empty_directories() {
    let installed = installed_git();
    let present = Fixture::new("git-present", controlled_env(installed.parent().unwrap()));
    let missing = Fixture::new("git-missing", controlled_env(&present.root.join("absent")));
    for (fixture, availability) in [(&present, "available"), (&missing, "missing")] {
        let opening = fixture
            .call(
                "fs/memory",
                json!({"toolCallId":"legacy","includeGit":true}),
            )
            .await;
        let legacy: Value = serde_json::from_str(opening["chunk"].as_str().unwrap()).unwrap();
        assert_eq!(legacy["gitStatus"], "Not a Git working tree.");
        let observed = observe(fixture, "git", None).await;
        assert!(observed["observedAtMs"].is_number());
        assert_eq!(observed["query"]["capability"], "git");
        assert_eq!(observed["git"]["topology"], "nonRepository");
        assert_eq!(observed["git"]["program"]["availability"], availability);
        assert_eq!(
            observed["git"]["initializationCandidate"],
            availability == "available"
        );
        assert!(!fixture.ws().join(".git").exists());
    }
}

#[tokio::test]
async fn parent_checkout_does_not_widen_git_status_or_opening_memory() {
    let installed = installed_git();
    let f = Fixture::new(
        "git-parent-scope",
        controlled_env(installed.parent().unwrap()),
    );
    git(&f, &f.root, &["init", "-q", "--template=", "-b", "main"]);
    let ws = f.ws();
    let hidden = "sibling-private.txt";
    std::fs::write(f.root.join(hidden), "outside scope").unwrap();
    let old_snapshot = git(&f, &ws, &["status", "--short", "--branch"]);
    assert!(old_snapshot.contains(hidden));
    let observed = observe(&f, "git", None).await;
    assert_eq!(observed["git"]["topology"], "repository", "{observed}");
    assert_eq!(
        observed["git"]["root"],
        shown(&f.root.canonicalize().unwrap())
    );
    assert_eq!(observed["git"]["branch"], "main");
    assert_eq!(observed["git"]["unborn"], true);
    assert_eq!(observed["git"]["dirty"], false);
    assert!(!observed.to_string().contains(hidden));
    std::fs::write(ws.join("local.txt"), "inside scope").unwrap();
    let opened = f
        .call(
            "fs/memory",
            json!({"toolCallId":"opening-status","includeGit":true}),
        )
        .await;
    let snapshot: Value = serde_json::from_str(opened["chunk"].as_str().unwrap()).unwrap();
    let status = snapshot["gitStatus"].as_str().unwrap();
    assert!(status.contains("?? ./"), "{status}");
    assert!(!status.contains(hidden), "{status}");
    let after = observe(&f, "git", None).await;
    assert_eq!(after["git"]["dirty"], true);
    assert_eq!(after["checkoutId"], observed["checkoutId"]);
}

#[tokio::test]
async fn a_reopened_session_never_reuses_a_replaced_root() {
    let f = Fixture::new(
        "git-replaced-root",
        controlled_env(Path::new("/no-piarc-git")),
    );
    let root = f.ws();
    let before = observe(&f, "git", None).await;
    std::fs::rename(&root, f.root.join("old-root")).unwrap();
    std::fs::create_dir(&root).unwrap();
    let (peer, _frames) = Peer::channel(8);
    let stale = f.io.dispatch("workspace/capabilities", object(json!({
        "sessionId":"s", "toolCallId":"stale", "input":{"capability":"git","relevance":"required","purpose":"verify root"}
    })), peer).await.unwrap_err();
    assert_eq!(stale.data.kind, piarc_protocol::ErrorKind::PermissionDenied);
    f.io.open_session("s", &root, &root).unwrap();
    assert_ne!(
        before["checkoutId"],
        observe(&f, "git", None).await["checkoutId"]
    );
}

#[tokio::test]
async fn an_existing_node_can_fail_to_start_and_workspace_shims_do_not_run() {
    use std::os::unix::fs::PermissionsExt as _;
    let f = Fixture::new(
        "capability-start-failed",
        controlled_env(Path::new("/no-piarc-node")),
    );
    let bin = f.root.join("external tool");
    let program = bin.join("node");
    std::fs::create_dir(&bin).unwrap();
    let header: &[u8] = if cfg!(target_os = "macos") {
        &[0xcf, 0xfa, 0xed, 0xfe]
    } else {
        b"\x7fELF"
    };
    std::fs::write(&program, header).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let io = ToolIo::new(ToolIoConfig {
        command_env: controlled_env(&bin),
        verification_node: Some(program),
        ..ToolIoConfig::new(f.root.join("data"))
    });
    let ws = f.ws();
    io.open_session("s", &ws, &ws).unwrap();
    let f = Fixture {
        io,
        root: f.root.clone(),
    };
    let fact = observe(&f, "node", None).await;
    assert_eq!(fact["node"]["program"]["availability"], "unknown");
    assert_eq!(fact["node"]["program"]["limit"], "launchFailed");
    assert!(fact["node"]["program"]["checkedAtMs"].is_number());

    let script = ws.join("node");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\n/usr/bin/touch '{}'/ran-shim\necho v24.0.0\n",
            ws.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let io = ToolIo::new(ToolIoConfig {
        command_env: controlled_env(&ws),
        verification_node: Some(script),
        ..ToolIoConfig::new(f.root.join("data"))
    });
    io.open_session("s", &ws, &ws).unwrap();
    let f = Fixture {
        io,
        root: f.root.clone(),
    };
    let fact = observe(&f, "node", None).await;
    assert_eq!(fact["node"]["program"]["limit"], "unverifiedProgram");
    assert!(fact["node"]["program"]["checkedAtMs"].is_null());
    assert!(!ws.join("ran-shim").exists());
}

#[tokio::test]
async fn jdk_release_is_metadata_and_cannot_follow_a_link_outside_the_jdk() {
    let f = Fixture::new(
        "jdk-release-scope",
        controlled_env(Path::new("/no-piarc-java")),
    );
    let jdk = f.root.join("test JDK");
    std::fs::create_dir_all(jdk.join("bin")).unwrap();
    // A harmless native image. Its release-file metadata cannot establish execution.
    std::fs::copy("/usr/bin/false", jdk.join("bin/java")).unwrap();
    let io = ToolIo::new(ToolIoConfig {
        command_env: CommandEnv::Fixed(vec![("JAVA_HOME".into(), jdk.clone().into_os_string())]),
        ..ToolIoConfig::new(f.root.join("data"))
    });
    io.open_session("s", &f.ws(), &f.ws()).unwrap();
    let f = Fixture {
        io,
        root: f.root.clone(),
    };
    let release = jdk.join("release");
    std::fs::write(&release, "JAVA_VERSION=\"17.0.8\"\n").unwrap();
    let info = observe(&f, "java", None).await;
    assert_eq!(info["java"]["program"]["declaredVersion"], "17.0.8");
    assert_eq!(info["java"]["program"]["availability"], "unknown");
    assert!(info["java"]["program"]["checkedAtMs"].is_null());
    let elsewhere = f.root.join("outside/release");
    std::fs::rename(&release, &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &release).unwrap();
    let info = observe(&f, "java", None).await;
    assert!(info["java"]["program"]["declaredVersion"].is_null());
}

#[tokio::test]
async fn git_worktrees_bare_independent_and_bad_metadata_have_distinct_facts() {
    let installed = installed_git();
    let f = Fixture::new("git-topology", controlled_env(installed.parent().unwrap()));
    let root = f.ws();
    init_git_with_commit(&f, &root);
    git(
        &f,
        &root,
        &["worktree", "add", "-qb", "fixture/worktree", "linked 分支"],
    );
    std::fs::create_dir(root.join("linked 分支/nested")).unwrap();
    let normal = observe(&f, "git", None).await;
    let linked = observe(&f, "git", Some("linked 分支/nested")).await;
    assert_eq!(linked["cwd"], shown(&root.join("linked 分支/nested")));
    assert_eq!(linked["git"]["root"], shown(&root.join("linked 分支")));
    assert_eq!(linked["git"]["commonDir"], normal["git"]["commonDir"]);
    assert_eq!(linked["git"]["topology"], "linkedWorktree");
    assert_eq!(linked["git"]["branch"], "fixture/worktree");
    assert_eq!(linked["git"]["unborn"], false);
    assert_ne!(linked["checkoutId"], normal["checkoutId"]);

    let outside = f.root.join("outside");
    git(&f, &outside, &["init", "-q", "--template=", "--bare"]);
    f.io.open_session("s", &outside, &outside).unwrap();
    let bare = observe(&f, "git", None).await;
    assert_eq!(bare["git"]["topology"], "bare", "{bare}");
    assert_eq!(bare["git"]["initializationCandidate"], false);

    f.io.open_session("s", &root, &root).unwrap();
    git(
        &f,
        &root,
        &[
            "init",
            "-q",
            "--template=",
            "--separate-git-dir",
            "../separate metadata",
            "separate project",
        ],
    );
    let separate = observe(&f, "git", Some("separate project")).await;
    assert_eq!(separate["git"]["topology"], "separateGitDir", "{separate}");

    std::fs::create_dir(root.join("broken")).unwrap();
    std::fs::write(root.join("broken/.git"), "not a git pointer").unwrap();
    let invalid = observe(&f, "git", Some("broken")).await;
    assert_eq!(invalid["git"]["topology"], "metadataUnreadable");
    assert_eq!(invalid["git"]["program"]["availability"], "available");
    assert_eq!(invalid["git"]["initializationCandidate"], false);

    let source = f.root.join("local submodule source");
    std::fs::create_dir(&source).unwrap();
    init_git_with_commit(&f, &source);
    git(
        &f,
        &root,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            source.to_str().unwrap(),
            "child module",
        ],
    );
    let module = observe(&f, "git", Some("child module")).await;
    assert_eq!(module["git"]["topology"], "submodule", "{module}");
    assert_eq!(module["git"]["root"], shown(&root.join("child module")));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_missing_command_path_reports_a_reusable_git_without_claiming_it_is_on_path() {
    let f = Fixture::new(
        "h11-stale-path",
        controlled_env(Path::new("/missing-tools")),
    );
    let result = observe(&f, "git", None).await;
    assert_eq!(result["git"]["program"]["availability"], "missing");
    assert_eq!(
        result["git"]["installed"]["availability"], "available",
        "{result}"
    );
    assert_eq!(result["git"]["installed"]["path"], shown(&installed_git()));
    assert!(result["git"]["installed"]["version"].is_string());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_system_jdk_version_is_only_a_declaration_until_the_approved_project_command() {
    let Some(home) = std::env::var_os("PIARC_H11_JDK17").map(PathBuf::from) else {
        eprintln!("NOT RUN: provide the installed system JDK with PIARC_H11_JDK17");
        return;
    };
    let f = Fixture::new(
        "jdk-declaration",
        CommandEnv::Fixed(vec![("JAVA_HOME".into(), home.into_os_string())]),
    );
    std::fs::write(f.ws().join(".java-version"), "17").unwrap();
    let info = observe(&f, "java", None).await;
    let fact = &info["java"]["program"];
    assert_eq!(fact["availability"], "unknown", "{info}");
    assert!(fact["checkedAtMs"].is_null() && fact["version"].is_null());
    assert!(fact["declaredVersion"].as_str().unwrap().starts_with("17."));
    assert_eq!(fact["declaredCompatibility"], "available");
}
