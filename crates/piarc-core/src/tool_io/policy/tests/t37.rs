//! T37 through the real Core preflight: the `Skill` tool's approval and load, `allowed-tools`
//! for the turn only (deny and ask still first), an untrusted project's skills granting nothing
//! and running no hooks, skill directories readable without asking, `/name` expansion and
//! `paths` matches.
use super::*;

fn fixed_path() -> super::super::super::CommandEnv {
    super::super::super::CommandEnv::Fixed(vec![("PATH".into(), "/usr/bin:/bin".into())])
}

impl Fixture {
    fn skill(&self, relative: &str, text: &str) {
        let path = self.work.join(relative);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        std::fs::write(path, text).expect("write");
    }

    async fn trust_now(&self) {
        let trust = &self.io.services().expect("policy").trust;
        let view = trust.view(&self.work).await.expect("view");
        trust
            .decide(&self.work, true, &view.version)
            .await
            .expect("trust");
    }

    async fn skills(&self, method: &str, params: Value) -> Result<Value, ErrorObject> {
        self.io
            .skills_request(
                &self.work,
                method,
                params.as_object().expect("params").clone(),
                &self.peer,
            )
            .await
    }

    /// The `Skill` call `call` for `name`: approved (read-only) and loaded.
    async fn invoke(&self, call: &str, name: &str, args: &str) -> Value {
        let approved = self
            .evaluate(call, "Skill", json!({"skill": name, "args": args}))
            .await;
        assert_eq!(approved["allowed"], true, "{approved}");
        self.skills(
            "skills/invoke",
            json!({"sessionId": SESSION, "toolCallId": call, "name": name, "arguments": args}),
        )
        .await
        .expect("loaded")
    }
}

const ENV_SKILL: &str = "---\ndescription: Shows the environment\nallowed-tools: Bash(printenv *)\narguments: var\n---\nPrint $var from ${CLAUDE_SKILL_DIR}.\n";

/// T37-A04 (Core): `allowed-tools` allow their tools in the invoking turn only; deny and ask
/// rules still come first; the next turn asks again.
#[tokio::test]
async fn allowed_tools_apply_to_the_invoking_turn_only() {
    let f = Fixture::with_env(fixed_path()).await;
    f.skill(".claude/skills/env/SKILL.md", ENV_SKILL);
    f.skill(
        ".piarc/settings.local.json",
        r#"{"permissions":{"deny":["Bash(printenv SECRET*)"],"ask":["Bash(printenv PATH)"]}}"#,
    );
    f.trust_now().await;
    f.asks("Bash", json!({"command": "printenv HOME"})).await;
    f.deliver_user_input("turn-1");
    let loaded = f.invoke("s1", "env", "HOME").await;
    let dir = f
        .work
        .join(".claude/skills/env")
        .canonicalize()
        .expect("canonical");
    assert_eq!(
        loaded["content"],
        format!("Print HOME from {}.", dir.display())
    );
    assert_eq!(loaded["allowedTools"], json!(["Bash(printenv *)"]));
    let allowed = f
        .evaluate("b1", "Bash", json!({"command": "printenv HOME"}))
        .await;
    assert_eq!(allowed["allowed"], true, "{allowed}");
    let denied = f
        .evaluate("b2", "Bash", json!({"command": "printenv SECRET_TOKEN"}))
        .await;
    assert_eq!(denied["allowed"], false, "deny first: {denied}");
    f.asks("Bash", json!({"command": "printenv PATH"})).await;
    // The turn ends: the next one asks again.
    f.deliver_user_input("turn-2");
    f.asks("Bash", json!({"command": "printenv HOME"})).await;
    // A load needs its own approved call.
    let unapproved = f
        .skills(
            "skills/invoke",
            json!({"sessionId": SESSION, "toolCallId": "never", "name": "env"}),
        )
        .await;
    assert!(unapproved.is_err());
}

/// T37-A05: an untrusted project's skills and commands grant no tools and run no hooks; once
/// trusted, both apply (the hooks from the invocation on).
#[tokio::test]
async fn an_untrusted_project_skill_grants_nothing_and_runs_no_hooks() {
    let f = Fixture::with_hooks(fixed_path()).await;
    f.skill(".claude/skills/env/SKILL.md", ENV_SKILL);
    f.skill(
        ".claude/skills/guard/SKILL.md",
        "---\ndescription: Guards reads\nhooks:\n  PreToolUse:\n    - matcher: Read\n      hooks:\n        - type: command\n          command: echo blocked by the skill >&2; exit 2\n---\nGuard.\n",
    );
    f.skill(
        ".claude/commands/show.md",
        "---\nallowed-tools: Bash(printenv *)\n---\nShow $1.\n",
    );
    f.skill("known", "text");
    // The new skills are new executable items: the project is not trusted until confirmed.
    let list = f
        .skills("skills/list", json!({"sessionId": SESSION}))
        .await
        .expect("list");
    let warnings = |name: &str| {
        list["skills"]
            .as_array()
            .expect("skills")
            .iter()
            .find(|s| s["name"] == name)
            .map(|s| s["warnings"].clone())
            .expect("listed")
    };
    assert_eq!(warnings("env")[0]["kind"], "untrusted");
    let loaded = f.invoke("s1", "env", "HOME").await;
    assert_eq!(loaded["warnings"][0]["kind"], "untrusted");
    assert!(loaded.get("allowedTools").is_none());
    f.asks("Bash", json!({"command": "printenv HOME"})).await;
    let guard = f.invoke("s2", "guard", "").await;
    assert!(guard.get("hooks").is_none());
    let read = f.evaluate("r1", "Read", json!({"path": "known"})).await;
    assert_eq!(read["allowed"], true, "no hook ran: {read}");
    f.deliver_user_input("invoke-untrusted-command");
    let expanded =
        f.io.expand_command(SESSION, "/show HOME", &[])
            .await
            .expect("expanded")
            .expect("a command");
    assert_eq!(expanded.text, "Show HOME.");
    assert!(expanded.grant.is_none());
    f.asks("Bash", json!({"command": "printenv HOME"})).await;
    // Trusted: the grant and the hooks apply.
    f.trust_now().await;
    f.deliver_user_input("invoke-trusted-command");
    let guard = f.invoke("s3", "guard", "").await;
    assert_eq!(guard["hooks"], true);
    let read = f.evaluate("r2", "Read", json!({"path": "known"})).await;
    assert_eq!(read["allowed"], false, "{read}");
    assert!(
        read["reason"]
            .as_str()
            .expect("reason")
            .contains("blocked by the skill")
    );
    let expanded =
        f.io.expand_command(SESSION, "/show HOME", &[])
            .await
            .expect("expanded")
            .expect("a command");
    assert!(expanded.grant.is_some());
    assert_eq!(expanded.command.input, "/show HOME");
    let allowed = f
        .evaluate("b1", "Bash", json!({"command": "printenv HOME"}))
        .await;
    assert_eq!(allowed["allowed"], true, "{allowed}");
    // A withdrawn grant (the input waited in the queue) allows nothing.
    f.io.revoke_turn_grant(SESSION, expanded.grant.expect("grant"));
    f.asks("Bash", json!({"command": "printenv HOME"})).await;
}

/// R4 E1: the trust of the main checkout covers its own skill files, the ones its trust
/// manifest lists. A worktree's own `.claude/skills` (another branch's files) and files of
/// directories above the root are instructions only: no `allowed-tools`, no hooks.
#[tokio::test]
async fn a_worktrees_own_skills_grant_nothing_under_the_main_checkouts_trust() {
    let f = Fixture::with_env(fixed_path()).await;
    f.trust_now().await;
    f.skill(".piarc/worktrees/w/.claude/skills/wenv/SKILL.md", ENV_SKILL);
    let tree = f
        .work
        .join(".piarc/worktrees/w")
        .canonicalize()
        .expect("tree");
    f.io.open_session_in("wt", &f.work, &tree, &tree)
        .expect("worktree session");
    let approved =
        f.io.dispatch(
            "policy/evaluate",
            json!({"sessionId": "wt", "toolCallId": "s1", "tool": "Skill",
                   "input": {"skill": "wenv", "args": "HOME"}})
            .as_object()
            .expect("params")
            .clone(),
            f.peer.clone(),
        )
        .await
        .expect("preflight");
    assert_eq!(approved["allowed"], true, "{approved}");
    let loaded = f
        .skills(
            "skills/invoke",
            json!({"sessionId": "wt", "toolCallId": "s1", "name": "wenv", "arguments": "HOME"}),
        )
        .await
        .expect("loaded");
    assert!(loaded.get("allowedTools").is_none(), "{loaded}");
    assert_eq!(loaded["warnings"][0]["kind"], "untrusted", "{loaded}");
}

/// The directories of the listed skills are readable without asking; writing there is not.
#[tokio::test]
async fn skill_directories_are_readable_without_asking() {
    let f = Fixture::new().await;
    let home = f.root.join("data");
    std::fs::create_dir_all(home.join("skills/notes")).expect("dir");
    std::fs::write(
        home.join("skills/notes/SKILL.md"),
        "---\ndescription: Notes\n---\nRead reference.md.\n",
    )
    .expect("skill");
    std::fs::write(home.join("skills/notes/reference.md"), "ref").expect("file");
    let reference = home.join("skills/notes/reference.md");
    // Before the list, the directory is outside the workspace: Read asks.
    let card = f
        .asks("Read", json!({"path": reference.display().to_string()}))
        .await;
    assert_eq!(card.tool, "Read");
    f.deliver_user_input("inspect-available-skills");
    f.skills("skills/list", json!({"sessionId": SESSION}))
        .await
        .expect("list");
    // Only the fixture's skill: the walk up from the workspace also reaches the directories
    // above the temporary root, on Windows the real user's home with its own skills (W3).
    let real_root = piarc_git::strip_verbatim(std::fs::canonicalize(&f.root).expect("root"));
    let ours =
        f.io.skill_dirs(SESSION)
            .into_iter()
            .filter(|dir| dir.starts_with(&f.root) || dir.starts_with(&real_root))
            .count();
    assert_eq!(ours, 1);
    let read = f
        .evaluate(
            "r1",
            "Read",
            json!({"path": reference.display().to_string()}),
        )
        .await;
    assert_eq!(read["allowed"], true, "{read}");
    let write = f.asks(
        "Write",
        json!({"path": home.join("skills/notes/new.md").display().to_string(), "content": "x"}),
    );
    assert_eq!(write.await.tool, "Write");
}

/// `Skill(<name>)` deny hides a skill from the model and refuses its loads; `skillOverrides`
/// and `disable-model-invocation` keep it from the model too.
#[tokio::test]
async fn denied_and_user_only_skills_are_not_for_the_model() {
    let f = Fixture::new().await;
    f.skill(
        ".claude/skills/secret/SKILL.md",
        "---\ndescription: s\n---\nS\n",
    );
    f.skill(
        ".claude/skills/manual/SKILL.md",
        "---\ndescription: m\ndisable-model-invocation: true\n---\nM\n",
    );
    f.skill(
        ".piarc/settings.local.json",
        r#"{"permissions":{"deny":["Skill(secret)"]},"skillOverrides":{"manual":"name-only"}}"#,
    );
    let list = f
        .skills("skills/list", json!({"cwd": f.work.display().to_string()}))
        .await
        .expect("list");
    let secret = list["skills"]
        .as_array()
        .expect("skills")
        .iter()
        .find(|s| s["name"] == "secret")
        .expect("secret")
        .clone();
    assert_eq!(secret["modelInvocable"], false);
    assert_eq!(secret["warnings"][0]["kind"], "denied");
    let denied = f.evaluate("s1", "Skill", json!({"skill": "secret"})).await;
    assert_eq!(denied["allowed"], false);
    let approved = f.evaluate("s2", "Skill", json!({"skill": "manual"})).await;
    assert_eq!(approved["allowed"], true);
    let refused = f
        .skills(
            "skills/invoke",
            json!({"sessionId": SESSION, "toolCallId": "s2", "name": "manual"}),
        )
        .await
        .expect_err("user only");
    assert!(refused.message.contains("/manual"), "{refused:?}");
}

/// `paths` skills match the files a session touched, relative to the workspace root.
#[tokio::test]
async fn paths_skills_match_touched_files() {
    let f = Fixture::new().await;
    f.skill(
        ".claude/skills/rust-style/SKILL.md",
        "---\ndescription: r\npaths: \"src/**/*.rs\"\n---\nR\n",
    );
    f.skill(
        ".claude/skills/docs/SKILL.md",
        "---\ndescription: d\npaths: [docs/]\n---\nD\n",
    );
    let file = f.work.join("src/core/lib.rs").display().to_string();
    let matched = f
        .skills(
            "skills/match",
            json!({"sessionId": SESSION, "files": [file], "skills": ["rust-style", "docs"]}),
        )
        .await
        .expect("match");
    assert_eq!(matched["matched"], json!(["rust-style"]));
}

/// A forked skill's scoped allow belongs to its one registered child. A user command
/// takes the same route as a model invocation; another child of the same type has no grant.
#[tokio::test]
async fn fork_skill_binds_its_effects_to_one_child() {
    let f = Fixture::with_env(fixed_path()).await;
    f.skill(".claude/skills/check/SKILL.md",
        "---\ncontext: fork\nagent: Explore\nbackground: false\nallowed-tools: Bash(printenv *)\n---\nONLY-CHILD ${CLAUDE_SESSION_ID} $ARGUMENTS");
    f.trust_now().await;
    let loaded = f.invoke("invoke-fork", "check", "via-tool").await;
    let id = loaded["fork"]["sessionId"].as_str().expect("child id");
    assert_eq!(loaded["content"], format!("ONLY-CHILD {id} via-tool"));
    assert_eq!(loaded["fork"]["agent"], "Explore");
    assert_eq!(loaded["fork"]["background"], false);
    assert!(loaded.get("allowedTools").is_none());
    f.asks("Bash", json!({"command":"printenv HOME"})).await;
    f.start(id, SESSION, "Explore", false).await;
    assert_eq!(
        f.evaluate_as(id, "cb", "Bash", json!({"command":"printenv HOME"}))
            .await["allowed"],
        true
    );
    assert!(f.io.finish_subagent(id));
    let expanded =
        f.io.expand_command(SESSION, "/check via-command", &[])
            .await
            .unwrap()
            .unwrap();
    let next = expanded.command.fork.unwrap();
    assert_ne!(next.session_id, id);
    assert_eq!(
        expanded.text,
        format!("ONLY-CHILD {} via-command", next.session_id)
    );
    assert!(expanded.grant.is_none());
    f.io.discard_fork_effects(SESSION, &next.session_id);
    f.start(&next.session_id, SESSION, "Explore", false).await;
    let tool = f.evaluate_as(
        &next.session_id,
        "after-cancel",
        "Bash",
        json!({"command":"printenv HOME"}),
    );
    let answer = async {
        let card = f.pending_of(&next.session_id).await;
        f.io.answer_approval(answer(&card, ApprovalDecision::Deny))
            .await
            .expect("answer");
    };
    let (result, ()) = tokio::join!(tool, answer);
    assert_eq!(result["allowed"], false);
    assert!(f.io.finish_subagent(&next.session_id));
}

async fn publication_fixture() -> Fixture {
    let mut f = Fixture::new().await;
    Arc::make_mut(&mut f.io.config).document_reader = Some(f.root.join("bundle/document-reader"));
    f.skill("draft/field-notes/SKILL.md","---\nname: field-notes\ndescription: Capture observations from the field.\nallowed-tools: Read\n---\nSummarize each observation.\n");
    f.skill("draft/field-notes/references/background.md", "A reference.");
    f
}
async fn publish_fixture(
    f: &Fixture,
    call: &str,
    target: Option<&Path>,
    decision: Option<ApprovalDecision>,
    expected: &str,
) -> Result<Value, ErrorObject> {
    let mut input = json!({"source":"draft/field-notes","operation":"install"});
    if let Some(target) = target {
        input["destination"] = json!(target);
    }
    assert_eq!(
        f.evaluate(call, "PublishSkill", input.clone()).await["allowed"],
        true
    );
    let request = f.skills(
        "skills/publish",
        json!({"sessionId":SESSION,"toolCallId":call,"input":input}),
    );
    if let Some(decision) = decision {
        let response = async {
            let card = f.pending().await;
            assert_eq!(card.tool, "PublishSkill");
            assert_eq!(card.protected_path, Some(true));
            let preview =
                serde_json::to_string(card.diff.as_ref().expect("change preview")).unwrap();
            assert!(preview.contains(expected), "{preview}");
            f.io.answer_approval(answer(&card, decision))
                .await
                .expect("answered");
        };
        tokio::join!(request, response).0
    } else {
        request.await
    }
}

#[tokio::test]
async fn skill_publication_default_is_discoverable_and_retries_preserve_files() {
    let f = publication_fixture().await;
    let published = publish_fixture(
        &f,
        "publish",
        None,
        Some(ApprovalDecision::AllowOnce),
        "allowed-tools",
    )
    .await
    .unwrap();
    let target = PathBuf::from(published["path"].as_str().unwrap());
    assert_eq!(
        target.canonicalize().unwrap(),
        f.root
            .join("data/skills/field-notes")
            .canonicalize()
            .unwrap()
    );
    assert_eq!(published["availability"], "available");
    assert_eq!(
        std::fs::read(target.join("references/background.md")).unwrap(),
        b"A reference."
    );
    assert_eq!(
        publish_fixture(&f, "again", None, None, "").await.unwrap()["status"],
        "identical"
    );
    f.skill("draft/field-notes/references/background.md", "Revised.");
    let replaced = publish_fixture(
        &f,
        "replace",
        None,
        Some(ApprovalDecision::AllowOnce),
        "Replace",
    )
    .await
    .unwrap();
    assert_eq!(replaced["status"], "replaced");
    assert_eq!(
        std::fs::read(
            Path::new(replaced["backup"].as_str().unwrap()).join("references/background.md")
        )
        .unwrap(),
        b"A reference."
    );
}

#[tokio::test]
async fn skill_publication_external_and_claude_locations_require_the_selected_destination() {
    let f = publication_fixture().await;
    let outside = f.root.join("new external/skills");
    assert!(
        publish_fixture(
            &f,
            "decline",
            Some(&outside),
            Some(ApprovalDecision::Deny),
            "does not scan"
        )
        .await
        .is_err()
    );
    assert!(!outside.exists());
    let result = publish_fixture(
        &f,
        "external",
        Some(&outside),
        Some(ApprovalDecision::AllowOnce),
        "does not scan",
    )
    .await
    .unwrap();
    assert_eq!(result["availability"], "external");
    assert!(outside.join("field-notes/SKILL.md").is_file());
    let claude = f.work.join(".claude/skills");
    let result = publish_fixture(
        &f,
        "claude",
        Some(&claude),
        Some(ApprovalDecision::AllowOnce),
        "PiArc scans",
    )
    .await
    .unwrap();
    assert_eq!(result["availability"], "available");
    assert!(claude.join("field-notes/SKILL.md").is_file());
    assert!(
        publish_fixture(
            &f,
            "forbidden",
            Some(&f.work.join(".claude/hooks")),
            None,
            ""
        )
        .await
        .is_err()
    );
    assert!(!f.work.join(".claude/hooks").exists());
}

#[tokio::test]
async fn skill_publication_rejects_stale_authority_and_changed_source() {
    let f = publication_fixture().await;
    let input = json!({"operation":"install","source":"draft/field-notes"});
    assert!(
        f.skills(
            "skills/publish",
            json!({"sessionId":SESSION,"toolCallId":"unapproved","input":input})
        )
        .await
        .is_err()
    );
    assert_eq!(
        f.evaluate("changed", "PublishSkill", input.clone()).await["allowed"],
        true
    );
    let request = f.skills(
        "skills/publish",
        json!({"sessionId":SESSION,"toolCallId":"changed","input":input}),
    );
    let respond = async {
        let card = f.pending().await;
        f.skill("draft/field-notes/late.txt", "changed after preview");
        f.io.answer_approval(answer(&card, ApprovalDecision::AllowOnce))
            .await
            .unwrap();
    };
    assert!(tokio::join!(request, respond).0.is_err());
    assert!(!f.root.join("data/skills/field-notes").exists());
}

#[tokio::test]
async fn skill_publication_preserves_an_explicit_full_folder_and_foreign_metadata() {
    let f = publication_fixture().await;
    f.skill(
        "draft/field-notes/agents/openai.yaml",
        "interface:\n  display_name: Field Notes\n",
    );
    let exact = f.root.join("other client/custom folder");
    let input = json!({"operation":"create","source":"draft/field-notes","destination":exact,"exactDirectory":true});
    assert_eq!(
        f.evaluate("exact", "PublishSkill", input.clone()).await["allowed"],
        true
    );
    let request = f.skills(
        "skills/publish",
        json!({"sessionId":SESSION,"toolCallId":"exact","input":input}),
    );
    let approve = async {
        let card = f.pending().await;
        assert!(Path::new(card.path.as_deref().unwrap()).ends_with("other client/custom folder"));
        f.io.answer_approval(answer(&card, ApprovalDecision::AllowOnce))
            .await
            .unwrap();
    };
    let published = tokio::join!(request, approve).0.unwrap();
    assert_eq!(published["availability"], "external");
    assert!(exact.join("agents/openai.yaml").is_file());
    assert!(!exact.join("field-notes").exists());
}

#[tokio::test]
async fn skill_publication_file_rules_and_skill_disable_are_enforced_by_core() {
    let f = publication_fixture().await;
    f.skill(
        ".piarc/settings.local.json",
        r#"{"permissions":{"deny":["Read(./draft/field-notes/references/**)"]}}"#,
    );
    f.trust_now().await;
    assert!(
        publish_fixture(&f, "restricted", None, None, "")
            .await
            .is_err()
    );
    assert!(!f.root.join("data/skills/field-notes").exists());
    f.skill(".piarc/settings.local.json", "{}");
    std::fs::write(
        f.root.join("data/settings.json"),
        r#"{"disabledSkills":{"skill-installer":true}}"#,
    )
    .unwrap();
    let error = publish_fixture(&f, "disabled", None, None, "")
        .await
        .unwrap_err();
    assert!(error.message.contains("unavailable"), "{}", error.message);
}
