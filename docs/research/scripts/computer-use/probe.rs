// A spike client of the pinned public Rust SDK. Only the owned fixture can be targeted.
use cua_driver_contract::{ListAppsInput, ListWindowsInput};
use cua_driver_sdk::{
    ConfiguredDriverOptions, CuaDriver, EmbeddedEnvironmentVariable, PrivateWorkerOptions,
    RuntimeAuthorizationOptions, SessionPermissionMode, TrustedSessionOptions,
};
use serde_json::{Value, json};
use std::{env, error::Error, path::Path, time::Instant};

const HOST_ID: &str = "cn.piarc.spike.computer";
type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn worker(bin: &Path, home: &str) -> Result<std::sync::Arc<CuaDriver>> {
    let environment = [
        ("HOME", home),
        ("CUA_DRIVER_RS_HOME", home),
        ("CUA_TELEMETRY_ENABLED", "false"),
        ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0"),
        ("CUA_DRIVER_RS_UPDATE_CHECK", "0"),
    ]
    .into_iter()
    .map(|(name, value)| EmbeddedEnvironmentVariable {
        name: name.into(),
        value: value.into(),
    })
    .collect();
    Ok(CuaDriver::create_private_worker(PrivateWorkerOptions {
        binary_path: bin.to_str().ok_or("invalid path")?.into(),
        host_bundle_id: HOST_ID.into(),
        startup_timeout_ms: Some(10000),
        shutdown_timeout_ms: Some(2000),
        environment,
        inherit_stderr: false,
        configured_driver: ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![SessionPermissionMode::Standard],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: false,
                max_session_ttl_seconds: 30,
                max_idle_ttl_seconds: 30,
            },
        },
    })?)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    if args.len() == 4 && args[1] == "--owner-loss" {
        let (binary, home) = (&args[2], &args[3]);
        let driver = worker(Path::new(binary), home)?;
        let metadata = driver.metadata().await?;
        println!("{}", metadata.pid);
        std::io::Write::flush(&mut std::io::stdout())?;
        // Exit without Rust destructors. The parent checks for loss of the worker after EOF.
        std::process::exit(42);
    }
    let [_, binary, home, fixture_pid, window_id, label, scene] = args.as_slice() else {
        return Err("expected driver path, private home, fixture pid, window id and marker".into());
    };
    let scene: Value = serde_json::from_str(scene)?;
    let pid = fixture_pid.parse::<u32>()?;
    let wid = window_id.parse::<u64>()?;
    let started = Instant::now();
    let driver = worker(Path::new(binary), home)?;
    let metadata = driver.metadata().await?;
    let start_ms = started.elapsed().as_millis();
    if metadata.driver_version != "0.68.0"
        || !driver.socket_path().is_empty()
        || metadata.pid == std::process::id()
    {
        return Err("unexpected worker identity".into());
    }
    let session = driver.create_trusted_session(TrustedSessionOptions {
        public_session: "fixture".into(),
        mode: SessionPermissionMode::Standard,
        ttl_seconds: 30,
        idle_ttl_seconds: 30,
        capability_manifest_path: None,
        bounded_manifest_path: None,
    })?;
    let permissions = session
        .call_tool("check_permissions".into(), r#"{"prompt":false}"#.into())
        .await?;
    let state: Value = serde_json::from_str(
        permissions
            .structured_json
            .as_deref()
            .ok_or("no permission state")?,
    )?;
    let ax = state["accessibility"]
        .as_bool()
        .ok_or("missing AX preflight")?;
    let capture = state["screen_recording"]
        .as_bool()
        .ok_or("missing capture preflight")?;
    let apps = session.list_apps(ListAppsInput {}).await?;
    let windows = session
        .list_windows(ListWindowsInput {
            pid: Some(pid),
            on_screen_only: None,
        })
        .await?;
    let found = windows
        .windows
        .iter()
        .any(|w| w.pid == Some(pid) && w.window_id == wid);
    let cursor = session
        .call_tool("get_agent_cursor_state".into(), "{}".into())
        .await?;
    let mut report = json!({
        "driver": metadata.driver_version, "sdkHandshakeMs": start_ms,
        "privateWorkerPid": metadata.pid, "socketAbsent": driver.socket_path().is_empty(),
        "fixtureAppFound": apps.apps.iter().any(|a| a.pid == pid),
        "fixtureWindowFound": found, "accessibility": ax, "screenRecording": capture,
        "driverAttribution": state["source"]["attribution"],
        "cursorStateReadable": !cursor.is_error, "cursorError": cursor.error_code,
        "captureStatus": state["direct_capture_status"], "axMarkerFound": null,
        "windowImageReceived": null, "buttonReceipt": null
    });
    if found && (ax || capture) {
        let target = json!({"kind":"window","pid":pid,"window_id":wid});
        for action in ["click", "type_text", "scroll", "drag"] {
            let observed = session
                .call_tool(
                    "get_window_state".into(),
                    json!({
                        "pid":pid, "window_id":wid, "tree_format":"elements", "full_output":true,
                        "max_elements":64, "max_image_dimension":0,
                        "include_accessibility_tree":ax, "include_screenshot":capture
                    })
                    .to_string(),
                )
                .await?;
            let state: Value =
                serde_json::from_str(observed.structured_json.as_deref().unwrap_or("null"))?;
            report["observationError"] = json!(observed.error_code);
            if capture {
                report["windowImageReceived"] = json!(!observed.images.is_empty());
            }
            let elements = state["elements"].as_array();
            let find = |role: &str, name: &str| {
                elements
                    .into_iter()
                    .flatten()
                    .find(|e| e["role"] == role && e["label"].as_str() == Some(name))
                    .and_then(|e| e["element_token"].as_str())
            };
            let button = find("AXButton", label);
            if ax {
                report["axMarkerFound"] = json!(button.is_some());
            }
            if observed.is_error
                || state["pid"] != pid
                || state["window_id"] != wid
                || button.is_none()
            {
                break;
            }
            let width = state["screenshot_width"].as_f64().unwrap_or(0.);
            let height = state["screenshot_height"].as_f64().unwrap_or(0.);
            let scale = scene["backingScale"]
                .as_f64()
                .ok_or("missing fixture scale")?;
            let point_w = scene["pointWidth"]
                .as_f64()
                .ok_or("missing fixture width")?;
            let point_h = scene["pointHeight"]
                .as_f64()
                .ok_or("missing fixture height")?;
            let frame_matches = width == (point_w * scale).round()
                && height == (point_h * scale).round()
                && state["screenshot_frame_valid"] == true
                && state["capture_id"].is_string()
                && !observed.images.is_empty();
            if capture {
                report["frame"] = json!({"width":width,"height":height,"fixtureScale":scale,
                   "driverScale":state["screenshot_scale"],"fixtureDisplay":scene["displayId"],
                   "fixturePointWidth":point_w,"fixturePointHeight":point_h,"frameMatches":frame_matches});
                if action == "click" && frame_matches {
                    if let Some(image) = observed
                        .images
                        .first()
                        .filter(|i| i.mime_type == "image/png" && i.data_base64.len() < 600000)
                    {
                        report["fixturePng"] = json!(image.data_base64);
                    }
                }
            }
            // Every mutation uses a fresh exact-window observation and strict background delivery.
            let mut args = match action {
                "click" => json!({"element_token":button}),
                "type_text" => {
                    let Some(field) = find("AXTextField", &format!("{label}-field")) else {
                        continue;
                    };
                    json!({"element_token":field,"text":"原生窗口"})
                }
                "scroll" if frame_matches => json!({"x":80.*scale,"y":height-45.*scale,
                    "direction":"down","amount":2}),
                "drag" if frame_matches => json!({"from_x":80.*scale,"from_y":height-45.*scale,
                    "to_x":140.*scale,"to_y":height-45.*scale,"duration_ms":250,"steps":8}),
                _ => continue,
            };
            args["target"] = target.clone();
            args["delivery_mode"] = json!("background");
            let receipt = session.call_tool(action.into(), args.to_string()).await?;
            report["receipts"][action] = json!({"error":receipt.error_code,
                "delivery":receipt.action.as_ref().and_then(|a| a.delivery.as_ref()),
                "effect":receipt.action.as_ref().map(|a| &a.effect)});
            if action == "click" {
                report["buttonReceipt"] = report["receipts"][action].clone();
            }
        }
        let cursor = session
            .call_tool("get_agent_cursor_state".into(), "{}".into())
            .await?;
        let state: Value =
            serde_json::from_str(cursor.structured_json.as_deref().unwrap_or("null"))?;
        report["cursorPositionReported"] = json!(state["position"].is_object());
    }
    session.close();
    driver.shutdown().await?;
    report["closed"] = json!(!driver.is_available());
    println!("{}", report);
    Ok(())
}
