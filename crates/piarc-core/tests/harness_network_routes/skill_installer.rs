//! Exercise the bundled installer through exec/run and actual upstream CONNECT tunnels.
//! The preload only substitutes the fixture origin and trusts its CA. Native fetch, its
//! dispatchers, Core's process environment, and all of the helper's code are unmodified.
use super::*;
use std::collections::BTreeMap;

const COMMIT: &str = "1111111111111111111111111111111111111111";
const TREE: &str = "2222222222222222222222222222222222222222";
const SKILL: &str = "---\nname: example\ndescription: Fixture skill.\n---\nHello\n";
const BLOB: &str = "92d1a36afc776bf1cba41121da27fb3bb4f694c8";

fn setup_api(f: &Fixture) {
    let mut api = BTreeMap::<String, String>::new();
    for name in ["HEAD", COMMIT] {
        api.insert(
            format!("/repos/example/skills/commits/{name}"),
            json!({"sha":COMMIT, "commit":{"tree":{"sha":TREE}}}).to_string(),
        );
    }
    let entry = json!({
        "path":"skills/example/SKILL.md",
        "sha":BLOB,
        "type":"blob",
        "mode":"100644",
        "size":SKILL.len()
    });
    api.insert(
        format!("/repos/example/skills/git/trees/{TREE}"),
        json!({"truncated":false, "tree":[entry]}).to_string(),
    );
    api.insert(
        format!("/example/skills/{COMMIT}/skills/example/SKILL.md"),
        SKILL.to_owned(),
    );
    let listing = json!({
        "items":[{"full_name":"example/skills"}],
        "total_count":1,
        "incomplete_results":false
    });
    api.insert("/search/repositories".into(), listing.to_string());
    std::fs::write(
        f.root.join("api-responses.json"),
        serde_json::to_vec(&api).unwrap(),
    )
    .unwrap();
    f.write(
        "github.mjs",
        include_str!("../../../../skills/skill-installer/scripts/github.mjs"),
    );
    std::fs::copy(
        locked::certs().join("ca.test.crt"),
        f.root.join("project/fixture-ca.pem"),
    )
    .unwrap();
}

#[tokio::test]
async fn skill_installer_search_resolution_and_blobs_use_selected_routes() {
    exercise_installer("skill-proxy", false).await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn skill_installer_in_seatbelt_uses_selected_routes_after_domain_admission() {
    exercise_installer("skill-proxy-sandbox", true).await;
}

fn point_at_tls_origin(f: &Fixture, port: u16) {
    f.write(
        "fixture-origin.mjs",
        &format!(
            r#"
import {{ readFileSync }} from 'node:fs';
import {{ setDefaultCACertificates }} from 'node:tls';
setDefaultCACertificates([readFileSync('fixture-ca.pem', 'utf8')]);
const transport = globalThis.fetch;
globalThis.fetch = (input, init) => {{
  const url = new URL(input);
  const expectedOrigin = url.pathname.startsWith('/example/') ? 'https://raw.githubusercontent.com' : 'https://api.github.com';
  if (url.origin !== expectedOrigin) throw new Error('Unexpected GitHub endpoint');
  url.host = 'models.test:{port}';
  return transport(url, init);
}};
"#,
        ),
    );
}

async fn checked_request(
    f: &Fixture,
    tls: &locked::TlsOrigin,
    relay: &Relay,
    args: &str,
    expected_gets: usize,
) -> String {
    let before_requests = tls.counts().1;
    let before_connects = relay.targets.lock().unwrap().len();
    let record = f
        .run(&format!(
            "node --import ./fixture-origin.mjs github.mjs {args}"
        ))
        .await;
    assert_eq!(record["exitCode"], 0, "{args}: {record}");
    assert_eq!(tls.counts().1 - before_requests, expected_gets, "{args}");
    assert!(
        relay.targets.lock().unwrap().len() > before_connects,
        "{args} bypassed selected upstream"
    );
    println!(
        "installer {args}: selected CONNECT={} TLS GET={expected_gets}",
        relay.targets.lock().unwrap().len() - before_connects,
    );
    let output = record["output"]["head"].as_str().unwrap();
    assert!(output.contains(COMMIT), "{args}: {output}");
    output.to_owned()
}

async fn exercise_installer(name: &str, sandboxed: bool) {
    let placeholder = Origin::start().await;
    let f = Fixture::new(
        name,
        &placeholder,
        &Relay::start(placeholder.port, 407).await,
        sandboxed,
    )
    .await;
    setup_api(&f);
    let tls = locked::TlsOrigin::start(&f.root).await;
    let relay = Relay::start(tls.port, 200).await;
    let reject = Relay::start(tls.port, 407).await;
    point_at_tls_origin(&f, tls.port);
    f.setting(json!({"mode":"manual","url":relay.url}));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let seen = observed.clone();
    let selected = Arc::new(Mutex::new(relay.url.clone()));
    let system = selected.clone();
    assert!(
        f.io.network_routes()
            .install_system_resolver(Arc::new(move |url| {
                seen.lock().unwrap().push(url);
                let routes = vec![system.lock().unwrap().clone(), "DIRECT".into()];
                Box::pin(async move { Ok(routes) })
            }))
    );
    let fetch = format!("fetch example/skills {COMMIT} skills/example");
    let url = "url https://github.com/example/skills/tree/HEAD/skills/example";
    checked_request(&f, &tls, &relay, "find example example/skills", 2).await;
    checked_request(&f, &tls, &relay, "search example", 3).await;
    f.setting(json!({"mode":"auto"}));
    checked_request(&f, &tls, &relay, url, 2).await;
    let output = checked_request(&f, &tls, &relay, &fetch, 3).await;
    let result: Value = serde_json::from_str(output.trim()).unwrap();
    let source = Path::new(result["source"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(source.join("SKILL.md")).unwrap(),
        SKILL
    );
    assert!(
        relay
            .targets
            .lock()
            .unwrap()
            .iter()
            .all(|t| t == &format!("203.0.113.1:{}", tls.port))
    );
    let checked = observed.lock().unwrap().clone();
    assert!(!checked.is_empty());
    assert!(
        checked
            .iter()
            .all(|url| url.starts_with(&format!("https://models.test:{}", tls.port)))
    );
    *selected.lock().unwrap() = reject.url.clone();
    let before = tls.counts();
    let record = f
        .run(&format!(
            "node --import ./fixture-origin.mjs github.mjs {fetch}"
        ))
        .await;
    assert_eq!(record["exitCode"], 1, "{record}");
    assert!(!reject.targets.lock().unwrap().is_empty());
    println!(
        "installer 407: refused CONNECT={}, new origin TCP=0, new origin GET=0",
        reject.targets.lock().unwrap().len()
    );
    assert_eq!(
        tls.counts(),
        before,
        "a refused system proxy contacted the origin"
    );
    assert_eq!(
        placeholder.hits.load(Ordering::SeqCst),
        0,
        "a refused system proxy fell back to DIRECT"
    );
}
