//! The user's input beyond its text: the files it mentions and the attachments it carries
//! (architecture section 8.2, composer; ADR-0030).
//!
//! The text is what the model reads: a mention is spelled `@<path>` in it. Mentions record
//! where those spans are, so the transcript shows them as chips; they never change the text.
//! Attachments go by reference (ADR-0009 rule 8): the client hands the bytes to Core, Core
//! stores them in the session's `attachments/` directory and the input carries the
//! [`BlobRef`]. The Agent Host turns an image into image content of the user message and a
//! PDF into the text of its pages (`fs/pdf`), since pi-ai has no document content.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::fs::BlobRef;

/// A selected element in the user's original text. Offsets count UTF-16 code units.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum InputMention {
    /// A workspace file. This is also the original T19 wire format.
    File {
        /// Workspace-relative path.
        path: String,
        /// Inclusive start.
        start: u64,
        /// Exclusive end.
        end: u64,
    },
    /// A catalog entry explicitly chosen in the slash palette.
    Command {
        /// Catalog name without the slash.
        command: String,
        /// Command type at selection.
        #[serde(rename = "commandKind")]
        command_kind: String,
        /// Catalog source at selection.
        source: String,
        /// The package that supplied this catalog entry.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plugin: Option<String>,
        /// Inclusive start.
        start: u64,
        /// Exclusive end.
        end: u64,
    },
    /// A local desktop app selected by the user; it identifies a target without granting control.
    Application {
        /// Stable id from the local app catalog.
        application: String,
        /// Name shown in the chip.
        label: String,
        /// Inclusive UTF-16 offset.
        start: u64,
        /// Exclusive UTF-16 offset.
        end: u64,
    },
    /// A resource from the active environment.
    Resource {
        /// Stable resource id.
        resource: String,
        /// Public display name.
        label: String,
        /// Inclusive start.
        start: u64,
        /// Exclusive end.
        end: u64,
    },
}

/// What an attachment is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentKind {
    /// A PNG, JPEG, GIF or WebP image: image content of the user message.
    Image,
    /// A PDF: the text of its pages follows the user's text.
    Pdf,
    /// UTF-8 text, source code or a delimited table.
    Text,
    /// A locally decoded Office file with a read-only text representation.
    Document,
}

/// An attachment Core stored for a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InputAttachment {
    /// What it is.
    pub kind: AttachmentKind,
    /// The file name the user attached, for display.
    pub name: String,
    /// Its media type, for example `image/png`.
    pub mime_type: String,
    /// Where Core stored it: below `<data>/sessions/<session id>/attachments/`.
    pub blob: BlobRef,
    /// How many pages a PDF has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u64>,
    /// Bounded excerpt of a text document for the first request and its attachment card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
}
