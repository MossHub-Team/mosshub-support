//! The webview has four verbs. Control requests and replies never cross this boundary.
use super::{failure, Key, Room};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use uuid::Uuid;

pub(super) fn uuid(value: &Value) -> Option<Uuid> {
    let text = value.as_str()?;
    let id = Uuid::parse_str(text).ok()?;
    (!id.is_nil() && text == id.hyphenated().to_string()).then_some(id)
}

pub(super) fn generation(value: &Value) -> Option<u32> {
    u32::try_from(value.as_u64()?).ok().filter(|n| *n > 0)
}

#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub(super) enum Action {
    Start,
    Poll,
    Send,
    Close,
}

fn valid_frames(input: &Value, empty_allowed: bool) -> bool {
    let Some(items) = input.as_array() else {
        return false;
    };
    if items.len() > 64 || !empty_allowed && items.is_empty() {
        return false;
    }
    // Validate the decoded budget. Base64 lengths alone round by up to two
    // bytes per frame. Never use a peer-supplied allocation size.
    let mut total = 0;
    let mut decoded = Vec::new();
    for item in items {
        let (Some(data), Some(binary)) = (item["data"].as_str(), item["binary"].as_bool()) else {
            return false;
        };
        if item.as_object().is_none_or(|m| m.len() != 3)
            || !matches!(item["channel"].as_str(), Some("chat" | "file" | "assist"))
            || data.len() > 174_764
        {
            return false;
        }
        decoded.clear();
        if STANDARD.decode_vec(data, &mut decoded).is_err()
            || decoded.len() > 128 * 1024
            || !binary && std::str::from_utf8(&decoded).is_err()
        {
            return false;
        }
        total += decoded.len();
        if total > 384 * 1024 {
            return false;
        }
    }
    true
}

pub(super) fn parse(owner: Uuid, staff: bool, v: &Value) -> Result<(Key, Action), &'static str> {
    if v["staff"].as_bool() != Some(staff) {
        return Err("denied");
    }
    let bad = "invalid";
    let key = Key {
        id: uuid(&v["id"]).ok_or(bad)?,
        room: Room {
            owner,
            staff,
            device: uuid(&v["device"]).ok_or(bad)?,
            room: uuid(&v["room"]).ok_or(bad)?,
            generation: generation(&v["generation"]).ok_or(bad)?,
        },
    };
    let action = match v["action"].as_str() {
        Some("start") => Action::Start,
        Some("close") => Action::Close,
        Some("poll")
            if v.get("waitMs")
                .is_none_or(|n| n.as_u64().is_some_and(|ms| ms <= 1000)) =>
        {
            Action::Poll
        }
        Some("send") if valid_frames(&v["frames"], false) => Action::Send,
        _ => return Err(bad),
    };
    let fields = v.as_object().ok_or(bad)?;
    let extra = action == Action::Send || action == Action::Poll && fields.contains_key("waitMs");
    // All six base fields are mandatory and have been checked above.
    if fields.len() != 6 + usize::from(extra) {
        return Err(bad);
    }
    Ok((key, action))
}

pub(super) fn public(mut reply: Value, action: Action) -> Value {
    let Some(ok) = reply["ok"].as_bool() else {
        return failure("protocol");
    };
    if !matches!(
        reply["state"].as_str(),
        Some("open" | "connecting" | "closed")
    ) {
        return failure("protocol");
    }
    let state = reply["state"].take();
    let mut out = json!({"ok":ok,"state":state});
    if let Some(code) = reply["code"].as_str() {
        out["code"] = match code {
            "stale" | "invalid" | "denied" | "offline" | "timeout" | "disconnected"
            | "protocol" | "unsupported" | "busy" => Value::from(code),
            _ => Value::from("protocol"),
        };
    } else if !ok {
        return failure("protocol");
    }
    if action == Action::Poll {
        // A terminal poll can still contain the last frames and acknowledgements.
        if reply.get("frames").is_some_and(|v| !v.is_null()) {
            if !valid_frames(&reply["frames"], true) {
                return failure("protocol");
            }
            out["frames"] = reply["frames"].take();
        }
        if let Some(path) = reply["path"].as_str().filter(|p| {
            p.len() <= 48
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        }) {
            out["path"] = json!(path);
        }
        for field in ["rttMs", "upKbps"] {
            if reply[field].as_f64().is_some_and(|n| n >= 0.) {
                out[field] = reply[field].take();
            }
        }
    }
    if reply["buffered"].is_u64() {
        out["buffered"] = reply["buffered"].take();
    }
    out
}
