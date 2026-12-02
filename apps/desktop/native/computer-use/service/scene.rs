//! An observation belongs to one native instance, geometry and worker generation.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use cua_driver_sdk::ToolResult;
use std::time::{Duration, Instant};
const MAX_ELEMENTS: u32 = 160;
const MAX_PIXELS: u64 = 16_000_000;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    ClickElement {
        element: usize,
    },
    ClickPoint {
        x: u32,
        y: u32,
    },
    Type {
        element: usize,
        text: String,
    },
    Key {
        key: String,
    },
    Scroll {
        x: u32,
        y: u32,
        direction: String,
        amount: u8,
    },
    Drag {
        x: u32,
        y: u32,
        #[serde(rename = "toX")]
        to_x: u32,
        #[serde(rename = "toY")]
        to_y: u32,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Crop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}
#[derive(Clone)]
pub struct Observation {
    id: String,
    expires: Instant,
    digest: Vec<u8>,
    pixels: Option<Vec<u8>>,
    geometry: Value,
}

struct Scene {
    rows: Vec<Value>,
    tokens: Vec<Option<String>>,
    evidence: Vec<(Vec<u8>, Vec<u8>)>,
    digest: Vec<u8>,
    frame: Option<Value>,
    pixels: Option<Vec<u8>>,
    capture: Option<String>,
    png: Option<String>,
    complete: bool,
}

fn sensitive(row: &Value) -> bool {
    if row["is_password"].as_bool() == Some(true) {
        return true;
    }
    let role = row["role"].as_str().unwrap_or("").to_ascii_lowercase();
    let label = row["label"].as_str().unwrap_or("").to_lowercase();
    role.contains("password")
        || role.contains("securetext")
        || [
            "password",
            "verification code",
            "one-time code",
            "one time code",
            "security code",
            "密码",
            "验证码",
            "校验码",
        ]
        .iter()
        .any(|term| label.contains(term))
}
fn permitted_key(key: &str) -> bool {
    matches!(
        key,
        "Left"
            | "Right"
            | "Up"
            | "Down"
            | "Home"
            | "End"
            | "PageUp"
            | "PageDown"
            | "Tab"
            | "Backspace"
    )
}
fn hash(value: &Value) -> Result<Vec<u8>> {
    serde_json::to_vec(value)
        .map(|b| Sha256::digest(b).to_vec())
        .map_err(|_| "invalidResult")
}

impl Scene {
    fn parse(value: ToolResult, pid: u32, wid: u64, want_pixels: bool) -> Result<Self> {
        if value.is_error {
            return Err("observationUnavailable");
        }
        let state: Value = serde_json::from_str(
            value
                .structured_json
                .as_deref()
                .ok_or("observationUnavailable")?,
        )
        .map_err(|_| "invalidResult")?;
        if state["pid"] != pid || state["window_id"] != wid {
            return Err("staleWindow");
        }
        let native = state["elements"]
            .as_array()
            .ok_or("accessibilityUnavailable")?;
        if native
            .iter()
            .chain(state["observations"].as_array().into_iter().flatten())
            .any(sensitive)
        {
            return Err("userTakeoverRequired");
        }
        let complete = state["truncated"] != true
            && state["degraded"] != true
            && state["elements_complete"] != false
            && native.len() <= MAX_ELEMENTS as usize;
        let mut rows = Vec::new();
        let mut tokens = Vec::new();
        let mut identities = Vec::new();
        let mut evidence = Vec::new();
        for e in native.iter().take(MAX_ELEMENTS as usize) {
            let role = e["role"].as_str().ok_or("invalidResult")?;
            let label = e["label"].as_str().unwrap_or("");
            let value = e["value"].as_str().unwrap_or("");
            // The digest includes uncropped labels and values. Only bounded fields leave this process.
            identities.push(json!([
                e["element_index"],
                e["parent_index"],
                role,
                label,
                value,
                e["frame"],
                e["enabled"],
                e["selected"]
            ]));
            evidence.push((
                hash(&json!([
                    role,
                    label,
                    e["frame"],
                    e["parent_index"],
                    e["depth"],
                    e["in_web_content"]
                ]))?,
                hash(&e["value"])?,
            ));
            #[cfg(windows)]
            let search_field = windows_find_field(e, native);
            rows.push(
                json!({"element":rows.len(),"role":text(role,64),"label":text(label,160),
                "value":text(value,180),"enabled":e["enabled"],"selected":e["selected"],"pixelFrame":e["screenshot_frame"]}),
            );
            #[cfg(windows)]
            if search_field {
                if let Some(row) = rows.last_mut() {
                    row["nativeSearch"] = Value::Bool(true);
                }
            }
            tokens.push(e["element_token"].as_str().map(str::to_owned));
        }
        let bounds = &state["window_bounds"];
        let mut scene = Self {
            rows,
            tokens,
            evidence,
            digest: hash(&json!([
                pid,
                wid,
                state["window_title"],
                bounds,
                identities,
                state["observations"]
            ]))?,
            frame: None,
            pixels: None,
            capture: None,
            png: None,
            complete,
        };
        if want_pixels {
            let admitted = if cfg!(windows) {
                state["capture_id"].is_string() && state["window_bounds"].is_object()
            } else {
                state["screenshot_frame_valid"] == true
            };
            if !complete || !admitted {
                return Err("frameUnavailable");
            }
            let shot = value
                .images
                .first()
                .filter(|im| im.mime_type == "image/png")
                .ok_or("frameUnavailable")?;
            let w = state["screenshot_width"]
                .as_u64()
                .ok_or("frameUnavailable")?;
            let h = state["screenshot_height"]
                .as_u64()
                .ok_or("frameUnavailable")?;
            if w == 0
                || h == 0
                || w.saturating_mul(h) > MAX_PIXELS
                || shot.data_base64.len() > 8 * 1024 * 1024
            {
                return Err("frameLimit");
            }
            let png = STANDARD
                .decode(&shot.data_base64)
                .map_err(|_| "invalidResult")?;
            if png.len() < 24
                || png[..8] != [137, 80, 78, 71, 13, 10, 26, 10]
                || png[12..16] != *b"IHDR"
                || u64::from(u32::from_be_bytes(
                    png[16..20].try_into().map_err(|_| "invalidResult")?,
                )) != w
                || u64::from(u32::from_be_bytes(
                    png[20..24].try_into().map_err(|_| "invalidResult")?,
                )) != h
            {
                return Err("invalidResult");
            }
            scene.pixels = Some(Sha256::digest(&png).to_vec());
            scene.capture = state["capture_id"].as_str().map(str::to_owned);
            scene.frame = Some(
                json!({"width":w,"height":h,"scale":state["screenshot_scale"],
                "bounds":bounds,"coordinateSpace":"windowPixels","display":state["display_id"]}),
            );
            scene.png = Some(shot.data_base64.clone());
        }
        Ok(scene)
    }
    fn coordinate_frame(&mut self, bounds: &cua_driver_contract::WindowBounds, wid: u64) -> Value {
        #[cfg(target_os = "macos")]
        let display = identity::display(bounds);
        #[cfg(windows)]
        let display = identity::display(wid);
        let _ = wid;
        let geometry = json!({"bounds":bounds,"display":display.as_ref().map(|v|&v.0),"scale":display.as_ref().map(|v|v.1)});
        if let Some(frame) = self.frame.as_mut() {
            #[cfg(windows)]
            {
                // PerMonitorV2 + max_image_dimension=0 gives physical pixels. Reject a
                // transform that cannot be reproduced from the HWND rectangle.
                if frame["width"].as_f64() == Some(bounds.width)
                    && frame["height"].as_f64() == Some(bounds.height)
                {
                    frame["scale"] = json!(1.0);
                }
            }
            frame["display"] = geometry["display"].clone();
            frame["displayScale"] = geometry["scale"].clone();
            if frame["scale"]
                .as_f64()
                .is_none_or(|n| !n.is_finite() || n <= 0.0)
            {
                self.capture = None;
            }
            frame["bounds"] = geometry["bounds"].clone();
            if display.is_none() {
                self.capture = None;
            }
        }
        geometry
    }
    fn point(&self, x: u32, y: u32) -> Result<()> {
        let frame = self.frame.as_ref().ok_or("frameUnavailable")?;
        if u64::from(x) >= frame["width"].as_u64().unwrap_or(0)
            || u64::from(y) >= frame["height"].as_u64().unwrap_or(0)
            || self.capture.is_none()
        {
            return Err("staleObservation");
        }
        Ok(())
    }
    fn token(&self, n: usize) -> Result<&str> {
        self.tokens
            .get(n)
            .and_then(|v| v.as_deref())
            .ok_or("staleObservation")
    }
}
impl Adapter {
    async fn read_scene(&self, pid: u32, wid: u64, pixels: bool) -> Result<Scene> {
        #[cfg(target_os = "macos")]
        {
            let p = cua_driver_sdk::current_mac_os_permission_status();
            if !p.accessibility || (pixels && !p.screen_recording) {
                return Err("osPermissionRequired");
            }
        }
        let read = |image| {
            self.session.call_tool(
                "get_window_state".into(),
                json!({"pid":pid,"window_id":wid,
                "tree_format":"elements","full_output":true,"include_accessibility_tree":true,
                "include_screenshot":image,"max_elements":MAX_ELEMENTS,"max_image_dimension":0})
                .to_string(),
            )
        };
        let text_only = Scene::parse(
            read(false).await.map_err(|_| "driverUnavailable")?,
            pid,
            wid,
            false,
        )?;
        if !pixels {
            return Ok(text_only);
        }
        if !text_only.complete {
            return Err("incompleteObservation");
        }
        Scene::parse(
            read(true).await.map_err(|_| "driverUnavailable")?,
            pid,
            wid,
            true,
        )
    }
    pub(super) async fn observe(
        &mut self,
        app: &str,
        window: &str,
        image: bool,
        crop: Option<Crop>,
    ) -> Result<Value> {
        let (instance, wid, bounds) = self.live(app, window).await?;
        let mut s = self.read_scene(instance.pid, wid, image).await?;
        let geometry = s.coordinate_frame(&bounds, wid);
        if let Some(crop) = crop {
            if !image || crop.width == 0 || crop.height == 0 {
                return Err("invalidRequest");
            }
            let png = s.png.take().ok_or("frameUnavailable")?;
            let data = STANDARD.decode(png).map_err(|_| "invalidResult")?;
            let source = image::load_from_memory_with_format(&data, image::ImageFormat::Png)
                .map_err(|_| "invalidResult")?;
            if crop
                .x
                .checked_add(crop.width)
                .is_none_or(|v| v > source.width())
                || crop
                    .y
                    .checked_add(crop.height)
                    .is_none_or(|v| v > source.height())
            {
                return Err("invalidRequest");
            }
            let mut out = std::io::Cursor::new(Vec::new());
            source
                .crop_imm(crop.x, crop.y, crop.width, crop.height)
                .write_to(&mut out, image::ImageFormat::Png)
                .map_err(|_| "invalidResult")?;
            s.png = Some(STANDARD.encode(out.into_inner()));
            if let Some(frame) = s.frame.as_mut() {
                frame["crop"] =
                    json!({"x":crop.x,"y":crop.y,"width":crop.width,"height":crop.height});
            }
        }
        let id = Uuid::new_v4().to_string();
        self.observations.insert(
            window.into(),
            Observation {
                id: id.clone(),
                expires: Instant::now() + Duration::from_secs(45),
                digest: s.digest,
                pixels: s.pixels,
                geometry,
            },
        );
        Ok(
            json!({"generation":self.generation,"observation":id,"elements":s.rows,"complete":s.complete,
            "frame":s.frame,"png":s.png}),
        )
    }
    pub(super) async fn act(
        &mut self,
        app: &str,
        window: &str,
        observation: &str,
        action: Action,
        foreground: bool,
        check_only: bool,
    ) -> Result<Value> {
        let (instance, wid, bounds) = self.live(app, window).await?;
        let old = if check_only {
            self.observations.get(window).cloned()
        } else {
            self.observations.remove(window)
        }
        .ok_or("staleObservation")?;
        if old.id != observation || Instant::now() >= old.expires {
            return Err("staleObservation");
        }
        let mut s = self
            .read_scene(instance.pid, wid, old.pixels.is_some())
            .await?;
        let geometry = s.coordinate_frame(&bounds, wid);
        if !s.complete
            || s.digest != old.digest
            || old.pixels != s.pixels
            || geometry != old.geometry
        {
            return Err("staleObservation");
        }
        if !allowed_action(instance.profile(), &s, &action) {
            return Err("scopeDenied");
        }
        let (tool, mut args, readback) = match action {
            Action::ClickElement { element } => {
                ("click", json!({"element_token":s.token(element)?}), None)
            }
            Action::ClickPoint { x, y } => {
                s.point(x, y)?;
                ("click", json!({"x":x,"y":y,"capture_id":s.capture}), None)
            }
            Action::Type { element, text } => {
                if text.is_empty() || text.len() > 4096 || text.contains('\0') {
                    return Err("invalidRequest");
                }
                let row = s.rows.get(element).ok_or("staleObservation")?;
                if !matches!(
                    row["role"].as_str(),
                    Some("AXTextField" | "AXSearchField" | "AXTextArea" | "Edit" | "Document")
                ) {
                    return Err("unsupported");
                }
                (
                    "type_text",
                    json!({"text":text,"element_token":s.token(element)?}),
                    Some((element, text)),
                )
            }
            Action::Key { key } => {
                if !permitted_key(&key) {
                    return Err("unsupported");
                }
                ("press_key", json!({"key":key}), None)
            }
            Action::Scroll {
                x,
                y,
                direction,
                amount,
            } => {
                if !(1..=10).contains(&amount)
                    || !matches!(direction.as_str(), "up" | "down" | "left" | "right")
                {
                    return Err("invalidRequest");
                }
                s.point(x, y)?;
                (
                    "scroll",
                    json!({"x":x,"y":y,"direction":direction,"amount":amount}),
                    None,
                )
            }
            Action::Drag { x, y, to_x, to_y } => {
                s.point(x, y)?;
                s.point(to_x, to_y)?;
                (
                    "drag",
                    json!({"from_x":x,"from_y":y,"to_x":to_x,"to_y":to_y,"duration_ms":250,"steps":8}),
                    None,
                )
            }
        };
        if identity::resolve(instance.pid).as_ref() != Some(&instance) {
            return Err("staleWindow");
        }
        args["target"] = json!({"kind":"window","pid":instance.pid,"window_id":wid});
        args["delivery_mode"] = json!(if foreground {
            "foreground"
        } else {
            "background"
        });
        if check_only {
            return Ok(json!({"eligible":true}));
        }
        let reply = match self.session.call_tool(tool.into(), args.to_string()).await {
            Ok(r) => r,
            Err(_) => return Ok(json!({"delivery":"possiblySent","effect":"unknown"})),
        };
        let sent = reply
            .action
            .as_ref()
            .and_then(|a| a.delivery.as_ref())
            .and_then(|d| d.delivered_count)
            .is_some_and(|n| n > 0);
        let mut effect = "unknown";
        if !reply.is_error && identity::resolve(instance.pid).as_ref() == Some(&instance) {
            if let Some((index, expected)) = readback {
                if let Ok(next) = self.read_scene(instance.pid, wid, false).await {
                    if next.complete {
                        if let (Some(before), Some(after)) =
                            (s.evidence.get(index), next.evidence.get(index))
                        {
                            if before.0 == after.0
                                && before.1 != after.1
                                && s.evidence.iter().filter(|r| r.0 == before.0).count() == 1
                                && next.evidence.iter().filter(|r| r.0 == before.0).count() == 1
                                && hash(&json!(expected)).is_ok_and(|value| value == after.1)
                            {
                                effect = "confirmed";
                            }
                        }
                    }
                }
            }
        }
        Ok(
            json!({"delivery":if sent||effect=="confirmed" {"sent"}else{"possiblySent"},"effect":effect,
            "driverEffect":reply.action.as_ref().map(|a|a.effect),"refused":reply.is_error}),
        )
    }
}

/// Unknown app surfaces cannot establish what a GUI write would do to files, commands or
/// network destinations. Only native, constrained actions on identified OS apps participate.
fn allowed_action(profile: &str, s: &Scene, action: &Action) -> bool {
    fn numeric(label: &str) -> bool {
        !label.is_empty()
            && label.chars().count() <= 32
            && (label
                .chars()
                .all(|c| c.is_ascii_digit() || "+-−÷×*/.=%,()".contains(c))
                || matches!(
                    label.to_lowercase().as_str(),
                    "plus"
                        | "minus"
                        | "equals"
                        | "multiply"
                        | "divide"
                        | "clear"
                        | "add"
                        | "subtract"
                        | "加"
                        | "减"
                        | "乘"
                        | "除"
                        | "等于"
                        | "清除"
                ))
    }
    let numeric_button = |v: &Value| {
        matches!(v["role"].as_str(), Some("AXButton" | "Button"))
            && v["label"].as_str().is_some_and(numeric)
    };
    match (profile, action) {
        ("textEditor" | "viewer", Action::Drag { x, y, to_x, to_y }) => s.rows.iter().any(|row| {
            matches!(row["role"].as_str(), Some("AXScrollBar" | "ScrollBar"))
                && inside(&row["pixelFrame"], *x, *y)
                && inside(&row["pixelFrame"], *to_x, *to_y)
        }),
        ("calculator", Action::ClickElement { element }) => {
            s.rows.get(*element).is_some_and(numeric_button)
        }
        ("calculator", Action::ClickPoint { x, y }) => s
            .rows
            .iter()
            .any(|row| numeric_button(row) && inside(&row["pixelFrame"], *x, *y)),
        ("calculator", Action::Type { text, .. }) => numeric(text),
        ("textEditor", Action::Type { element, .. }) => s.rows.get(*element).is_some_and(|r| {
            #[cfg(windows)]
            {
                r["nativeSearch"] == true
            }
            #[cfg(not(windows))]
            {
                r["role"] == "AXSearchField"
            }
        }),
        ("textEditor" | "viewer" | "calculator", Action::Scroll { .. }) => true,
        ("textEditor" | "viewer" | "calculator", Action::Key { key }) => matches!(
            key.as_str(),
            "Up" | "Down" | "Left" | "Right" | "PageUp" | "PageDown" | "Home" | "End"
        ),
        _ => false,
    }
}

fn inside(frame: &Value, x: u32, y: u32) -> bool {
    let [Some(l), Some(t), Some(w), Some(h)] = [
        frame["x"].as_f64(),
        frame["y"].as_f64(),
        frame["w"].as_f64(),
        frame["h"].as_f64(),
    ] else {
        return false;
    };
    f64::from(x) >= l && f64::from(x) < l + w && f64::from(y) >= t && f64::from(y) < t + h
}

#[cfg(windows)]
fn windows_find_field(row: &Value, native: &[Value]) -> bool {
    fn find_label(v: &Value) -> bool {
        v.as_str().is_some_and(|s| {
            matches!(
                s.trim().to_lowercase().as_str(),
                "find" | "find what" | "search" | "查找" | "查找内容" | "搜索"
            )
        })
    }
    if row["role"] != "Edit"
        || row["is_password"] != false
        || !find_label(&row["label"])
        || row["label"] == row["value"]
        || row["in_web_content"] == true
    {
        return false;
    }
    let mut parent = row["parent_index"].as_u64();
    for _ in 0..12 {
        let Some(index) = parent else {
            return false;
        };
        let Some(ancestor) = native.iter().find(|v| v["element_index"] == index) else {
            return false;
        };
        if matches!(
            ancestor["role"].as_str(),
            Some("ToolBar" | "Group" | "Pane")
        ) && find_label(&ancestor["label"])
        {
            return true;
        }
        parent = ancestor["parent_index"].as_u64();
    }
    false
}
