//! The pinned Runway API contract. Inputs to the network adapter never contain caller URLs.
use piarc_protocol::{ErrorKind, ErrorObject};
use serde::Deserialize;
use serde_json::{Map, Value, json};

pub(super) const TOOLS: &[&str] = &[
    "GenerateImage",
    "EditImage",
    "GenerateVideo",
    "EditVideo",
    "GenerateSpeech",
];
const IMAGE_CREDITS: u32 = 5;
const VIDEO_CREDITS_PER_SECOND: u32 = 12;
const VIDEO_EDIT_CREDITS: u32 = 280;

pub(super) fn eligible(tool: &str, remaining: f64) -> bool {
    let minimum = match tool {
        "GenerateImage" | "EditImage" => IMAGE_CREDITS,
        "GenerateVideo" => 2 * VIDEO_CREDITS_PER_SECOND,
        "EditVideo" => VIDEO_EDIT_CREDITS,
        "GenerateSpeech" => 1,
        _ => return false,
    };
    remaining >= f64::from(minimum)
}

pub(super) fn tool_model(tool: &str) -> &'static str {
    match tool {
        "GenerateImage" | "EditImage" => "gen4_image",
        "GenerateVideo" => "gen4.5",
        "EditVideo" => "aleph2",
        "GenerateSpeech" => "eleven_multilingual_v2",
        _ => unreachable!("validated generation operation"),
    }
}
pub(super) fn invalid(message: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::InvalidParams, message, false)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImageInput {
    prompt: String,
    ratio: Option<String>,
    source: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VideoInput {
    prompt: String,
    ratio: Option<String>,
    duration: Option<u8>,
    source: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SpeechInput {
    prompt: String,
    voice: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditVideoInput {
    prompt: String,
    source: String,
}

enum Operation {
    Image {
        ratio: String,
        source: Option<String>,
    },
    Video {
        ratio: String,
        seconds: u8,
        first_frame: Option<String>,
    },
    EditVideo {
        source: String,
    },
    Speech {
        voice: String,
    },
}

pub(super) struct Request {
    pub tool: String,
    pub prompt: String,
    operation: Operation,
}
fn decode<T: serde::de::DeserializeOwned>(input: &Map<String, Value>) -> Result<T, ErrorObject> {
    serde_json::from_value(Value::Object(input.clone()))
        .map_err(|_| invalid("Invalid media generation arguments."))
}
fn image_ratio(raw: Option<&str>, gateway: bool) -> String {
    match (raw, gateway) {
        (None | Some("1:1"), true) => "1024:1024",
        (None | Some("1:1"), false) => "720:720",
        (Some("16:9"), _) => "1280:720",
        (Some("9:16"), _) => "720:1280",
        (Some("3:2"), true) => "1536:1024",
        (Some("2:3"), true) => "1024:1536",
        (Some(size), _) => size,
    }
    .replace('x', ":")
}
fn preset_voice(name: Option<String>, gateway: bool) -> Result<String, ErrorObject> {
    let voice = name.unwrap_or_else(|| if gateway { "alloy" } else { "Maya" }.into());
    let voices: &[&str] = if gateway {
        &[
            "alloy", "coral", "nova", "sage", "shimmer", "onyx", "echo", "fable", "ash", "ballad",
            "verse", "marin", "cedar",
        ]
    } else {
        &["Maya", "Arjun", "Serene", "Bernard"]
    };
    if !voices.contains(&voice.as_str()) {
        return Err(invalid("Unknown preset voice."));
    }
    Ok(voice)
}
impl Request {
    pub(super) fn parse(tool: &str, input: &Map<String, Value>) -> Result<Self, ErrorObject> {
        Self::parse_for(tool, input, false)
    }
    pub(super) fn parse_for(
        tool: &str,
        input: &Map<String, Value>,
        gateway: bool,
    ) -> Result<Self, ErrorObject> {
        let (prompt, operation) = match tool {
            "GenerateImage" | "EditImage" => {
                let i: ImageInput = decode(input)?;
                let ratio = image_ratio(i.ratio.as_deref(), gateway);
                if (tool == "EditImage") != i.source.is_some()
                    || !(["720:720", "1280:720", "720:1280"].contains(&ratio.as_str())
                        || gateway
                            && ["1024:1024", "1024:1536", "1536:1024"].contains(&ratio.as_str()))
                {
                    return Err(invalid("Unsupported image reference or size."));
                }
                (
                    i.prompt,
                    Operation::Image {
                        ratio,
                        source: i.source,
                    },
                )
            }
            "GenerateVideo" => {
                let v: VideoInput = decode(input)?;
                let ratio = match v.ratio.as_deref() {
                    None | Some("16:9") => "1280:720",
                    Some("9:16") => "720:1280",
                    Some(size) => size,
                }
                .replace('x', ":");
                let seconds = v.duration.unwrap_or(5);
                if !(2..=10).contains(&seconds)
                    || !["1280:720", "720:1280"].contains(&ratio.as_str())
                {
                    return Err(invalid(
                        "Gen-4.5 accepts 2–10 seconds and 1280:720 or 720:1280.",
                    ));
                }
                (
                    v.prompt,
                    Operation::Video {
                        ratio,
                        seconds,
                        first_frame: v.source,
                    },
                )
            }
            "EditVideo" => {
                let v: EditVideoInput = decode(input)?;
                (v.prompt, Operation::EditVideo { source: v.source })
            }
            "GenerateSpeech" => {
                let i: SpeechInput = decode(input)?;
                let voice = preset_voice(i.voice, gateway)?;
                (i.prompt, Operation::Speech { voice })
            }
            _ => return Err(invalid("Unknown media tool.")),
        };
        let r = Self {
            tool: tool.into(),
            prompt,
            operation,
        };
        if r.prompt.trim().is_empty()
            || r.prompt.encode_utf16().count() > 1000
            || r.source().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 160
                    || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err(invalid("Invalid prompt or source artifact ID."));
        }
        Ok(r)
    }
    pub(super) fn source(&self) -> Option<&str> {
        match &self.operation {
            Operation::Image { source, .. } => source.as_deref(),
            Operation::Video { first_frame, .. } => first_frame.as_deref(),
            Operation::EditVideo { source } => Some(source),
            Operation::Speech { .. } => None,
        }
    }
    pub(super) fn ratio(&self) -> Option<&str> {
        match &self.operation {
            Operation::Image { ratio, .. } | Operation::Video { ratio, .. } => Some(ratio),
            _ => None,
        }
    }
    pub(super) fn seconds(&self) -> Option<u8> {
        if let Operation::Video { seconds, .. } = self.operation {
            Some(seconds)
        } else {
            None
        }
    }
    pub(super) fn voice(&self) -> Option<&str> {
        if let Operation::Speech { voice } = &self.operation {
            Some(voice)
        } else {
            None
        }
    }
    pub(super) fn model(&self) -> &'static str {
        tool_model(&self.tool)
    }
    pub(super) fn endpoint(&self) -> &'static str {
        match self.operation {
            Operation::Image { .. } => "text_to_image",
            Operation::Video {
                first_frame: None, ..
            } => "text_to_video",
            Operation::Video { .. } => "image_to_video",
            Operation::EditVideo { .. } => "video_to_video",
            Operation::Speech { .. } => "text_to_speech",
        }
    }
    pub(super) fn reserve(&self) -> u32 {
        match self.operation {
            Operation::Image { .. } => IMAGE_CREDITS,
            Operation::Video { seconds, .. } => u32::from(seconds) * VIDEO_CREDITS_PER_SECOND,
            Operation::EditVideo { .. } => VIDEO_EDIT_CREDITS,
            Operation::Speech { .. } => {
                u32::try_from(self.prompt.encode_utf16().count().div_ceil(50)).unwrap_or(u32::MAX)
            }
        }
    }
    pub(super) fn kind(&self) -> &'static str {
        match self.operation {
            Operation::Image { .. } => "image",
            Operation::Speech { .. } => "audio",
            _ => "video",
        }
    }
    pub(super) fn body(&self, source: Option<String>) -> Value {
        let mut body = json!({"model":self.model(),"promptText":self.prompt});
        match &self.operation {
            Operation::Image { ratio, .. } => {
                body["ratio"] = json!(ratio);
                if let Some(uri) = source {
                    body["referenceImages"] = json!([{"uri":uri}]);
                }
            }
            Operation::Video { ratio, seconds, .. } => {
                body["ratio"] = json!(ratio);
                body["duration"] = json!(seconds);
                if let Some(uri) = source {
                    body["promptImage"] = json!(uri);
                }
            }
            Operation::EditVideo { .. } => body["videoUri"] = json!(source),
            Operation::Speech { voice } => {
                body["voice"] = json!({"type":"runway-preset","presetId":voice})
            }
        }
        body
    }
}

pub(super) fn task_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_typed_operations_and_refuses_arbitrary_urls_or_billing_controls() {
        let parse = |tool, v: Value| Request::parse(tool, v.as_object().unwrap());
        assert!(
            parse(
                "GenerateImage",
                json!({"prompt":"cat","source":"https://example.org/x"})
            )
            .is_err()
        );
        assert!(parse("EditImage", json!({"prompt":"cat"})).is_err());
        assert!(parse("GenerateVideo", json!({"prompt":"cat","duration":30})).is_err());
        assert!(parse("GenerateImage", json!({"prompt":"cat","n":12})).is_err());
        let v = parse(
            "GenerateVideo",
            json!({"prompt":"walk","source":"generation-1"}),
        )
        .unwrap();
        assert_eq!(v.endpoint(), "image_to_video");
        assert_eq!(
            v.body(Some("data:image/png;base64,AA==".into()))["duration"],
            5
        );
        assert_eq!(v.reserve(), 60);
        assert!(!task_id("../settings"));
    }
}
