//! Computer application-rule data adapted from OpenAI Codex, Apache-2.0, commit
//! bda8fc3c042a6035e2349500e625633be0eeb454, config/src/computer_use.rs.
//! PiArc uses JSON naming and intersects user and managed policy. An allow is never an input grant.
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Access {
    Allow,
    Deny,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Macos {
    bundle_ids: BTreeMap<String, Access>,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Windows {
    aumids: BTreeMap<String, Access>,
    exes: Vec<Exe>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Exe {
    publisher_name: String,
    product_name: String,
    binary_name: Option<String>,
    access: Access,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Rules {
    default_app_access: Option<Access>,
    macos: Macos,
    windows: Windows,
}

/// Matched data must come from the kernel process object and its signed executable.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeIdentity {
    platform: String,
    bundle_id: Option<String>,
    aumid: Option<String>,
    publisher_name: Option<String>,
    product_name: Option<String>,
    binary_name: Option<String>,
}

impl Rules {
    fn permits(&self, id: &NativeIdentity) -> bool {
        let mut matched = Vec::new();
        match id.platform.as_str() {
            "macos" => {
                if id.bundle_id.is_none() && !self.macos.bundle_ids.is_empty() {
                    return false;
                }
                matched.extend(
                    id.bundle_id
                        .as_ref()
                        .and_then(|v| self.macos.bundle_ids.get(v))
                        .copied(),
                );
            }
            "windows" => {
                if id.aumid.is_none() && !self.windows.aumids.is_empty() {
                    return false;
                }
                if let Some(aumid) = &id.aumid {
                    matched.extend(
                        self.windows
                            .aumids
                            .iter()
                            .filter(|(key, _)| key.eq_ignore_ascii_case(aumid))
                            .map(|(_, v)| *v),
                    );
                }
                if !self.windows.exes.is_empty()
                    && (id.publisher_name.is_none()
                        || id.product_name.is_none()
                        || id.binary_name.is_none())
                {
                    return false;
                }
                for exe in &self.windows.exes {
                    if id
                        .publisher_name
                        .as_ref()
                        .is_some_and(|s| s.eq_ignore_ascii_case(&exe.publisher_name))
                        && id
                            .product_name
                            .as_ref()
                            .is_some_and(|s| s.eq_ignore_ascii_case(&exe.product_name))
                        && exe.binary_name.as_ref().is_none_or(|b| {
                            id.binary_name
                                .as_ref()
                                .is_some_and(|s| s.eq_ignore_ascii_case(b))
                        })
                    {
                        matched.push(exe.access);
                    }
                }
            }
            _ => return false,
        }
        !matched.contains(&Access::Deny)
            && (matched.contains(&Access::Allow) || self.default_app_access != Some(Access::Deny))
    }
}

/// Each settings document is an independent ceiling. Malformed policy denies a request.
#[must_use]
pub fn permitted(user: Option<&Value>, managed: Option<&Value>, identity: &Value) -> bool {
    let Ok(native) = serde_json::from_value::<NativeIdentity>(identity.clone()) else {
        return false;
    };
    if !matches!(native.platform.as_str(), "macos" | "windows") {
        return false;
    }
    [managed, user]
        .into_iter()
        .flatten()
        .all(|doc| serde_json::from_value::<Rules>(doc.clone()).is_ok_and(|r| r.permits(&native)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn a_managed_deny_wins_over_a_user_allow() {
        let user =
            json!({"defaultAppAccess":"deny","macos":{"bundleIds":{"piarc.sample":"allow"}}});
        let deny = json!({"macos":{"bundleIds":{"piarc.sample":"deny"}}});
        let id = json!({"platform":"macos","bundleId":"piarc.sample"});
        assert!(permitted(Some(&user), None, &id));
        assert!(!permitted(Some(&user), Some(&deny), &id));
        assert!(!permitted(Some(&user), None, &json!({"platform":"macos"})));
    }
    #[test]
    fn windows_publisher_product_and_optional_binary_must_match() {
        let rules = json!({"defaultAppAccess":"deny","windows":{"exes":[{"publisherName":"CN=PiArc","productName":"Fixture","binaryName":"fixture.exe","access":"allow"}]}});
        let id = json!({"platform":"windows","publisherName":"CN=PiArc","productName":"Fixture","binaryName":"FIXTURE.EXE"});
        assert!(permitted(Some(&rules), None, &id));
        assert!(!permitted(
            Some(&rules),
            None,
            &json!({"platform":"windows","binaryName":"fixture.exe"})
        ));
        assert!(!permitted(Some(&json!({"unknown":true})), None, &id));
    }
}
