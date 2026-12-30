//! Customer-only preflight. Downloading or unpacking does not create a grant.
use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle};
use tokio::sync::watch;

#[cfg(all(windows,feature="modular-renderer"))]
mod package;
#[cfg(all(windows, not(dev), feature = "modular-renderer"))]
pub(crate) use package::connection_asset;

const EXTERNAL: bool = cfg!(all(windows, not(dev), feature = "modular-renderer"));

pub(crate) struct Runtime(Option<tempfile::TempDir>);

impl Runtime {
    pub(crate) fn root(&self) -> Option<&std::path::Path> {
        self.0.as_ref().map(|d| d.path())
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        // A runtime contains many small files. Never block the UI or the session lock.
        if let Some(directory) = self.0.take() {
            std::thread::spawn(move || drop(directory));
        }
    }
}

// Preparation is device-local and starts before presence is advertised. Only
// an authenticated poll can attach an actual, short-lived invitation to it.
struct Preparation {
    user: String,
    device: String,
    invited: Option<(String, Instant)>,
    cancel: watch::Sender<()>,
    ready: Option<Arc<Runtime>>,
}

impl Preparation {
    fn matches(&self, user: &str, device: &str) -> bool {
        self.user == user && self.device == device
    }

    fn approval(&self, user: &str, room: &str, device: &str) -> Option<Arc<Runtime>> {
        let (pending, seen) = self.invited.as_ref()?;
        if !self.matches(user, device)
            || room.is_empty()
            || pending != room
            || seen.elapsed() >= Duration::from_secs(15)
        {
            return None;
        }
        self.ready.clone()
    }
}

static PREPARATION: Mutex<Option<Preparation>> = Mutex::new(None);

pub(crate) fn observe(user: &str, request: &Value, result: &Result<Value, String>) {
    if !EXTERNAL || request["action"] != "poll" {
        return;
    }
    let Some(device) = request["device"].as_str() else {
        return;
    };
    let Ok(mut slot) = PREPARATION.lock() else {
        return;
    };
    let Some(state) = slot
        .as_mut()
        .filter(|i| i.matches(user, device) && i.ready.is_some())
    else {
        return;
    };
    state.invited = match result {
        // A restarted customer can explicitly authorize tools again only
        // after a connected poll confirmed the same room and generation.
        Ok(reply) if reply["state"] == "invited" || (
            reply["state"] == "accepted"
            && request["connected"] == true
            && request["room"] == reply["room"]
            && request["generation"].as_u64().unwrap_or(0) > 0
            && request["generation"] == reply["generation"]
            && reply["peerAway"] != true
        ) => reply["room"]
            .as_str()
            .filter(|r| !r.is_empty())
            .map(|r| (r.into(), Instant::now())),
        _ => None,
    };
}

pub(crate) fn before(user: &str, request: &Value) -> Result<Option<Arc<Runtime>>, String> {
    if !EXTERNAL {
        return Ok(None);
    }
    let room = request["room"].as_str().unwrap_or_default();
    let device = request["device"].as_str().unwrap_or_default();
    let action = request["action"].as_str().unwrap_or_default();
    if !matches!(action, "accept" | "poll" | "end") {
        return Ok(None);
    }
    let mut slot = PREPARATION.lock().map_err(|_| "CONFLICT")?;
    let state = slot.as_mut().filter(|i| i.matches(user, device));
    match action {
        "accept" => state
            .and_then(|i| i.approval(user, room, device))
            .map(Some)
            .ok_or_else(|| "CONFLICT".into()),
        "poll" if !state.as_ref().is_some_and(|i| i.ready.is_some()) => Err("CONFLICT".into()),
        "end" => {
            if let Some(i) = state {
                if i.invited.as_ref().is_some_and(|(r, _)| r == room) {
                    i.invited = None;
                }
            }
            Ok(None)
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub fn support_prepare_cancel(user_id: String, device: String) {
    if let Ok(mut slot) = PREPARATION.lock() {
        if slot.as_ref().is_some_and(|i| i.matches(&user_id, &device)) {
            *slot = None;
        }
    }
}

// A prepared runtime and its invitation belong to the account that prepared it.
// Dropping the slot also cancels an in-progress preparation.
pub(crate) fn forget_account(user: &str) {
    if let Ok(mut slot) = PREPARATION.lock() {
        if slot.as_ref().is_some_and(|item| item.user == user) {
            *slot = None;
        }
    }
}

#[tauri::command]
pub async fn support_prepare(
    app: AppHandle,
    user_id: String,
    device: String,
    progress: Channel<Value>,
) -> Result<(), &'static str> {
    if app.config().identifier == crate::config::SUPPORT_ID
        || user_id.is_empty()
        || uuid::Uuid::parse_str(&device).is_err()
    {
        return Err("session");
    }
    if !EXTERNAL {
        return Ok(());
    }
    #[cfg(all(windows,feature="modular-renderer"))]
    {
        use tauri::Manager;
        static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let root = app
            .path()
            .app_cache_dir()
            .map_err(|_| "storage")?
            .join("support-core");
        let (tx, mut cancel) = watch::channel(());
        {
            let mut slot = PREPARATION.lock().map_err(|_| "session")?;
            if slot
                .as_ref()
                .is_some_and(|i| i.matches(&user_id, &device) && i.ready.is_some())
            {
                return Ok(());
            }
            *slot = Some(Preparation {
                user: user_id,
                device,
                invited: None,
                ready: None,
                cancel: tx,
            });
        }
        let extraction_cancel = cancel.clone();
        let prepared = tokio::select! {
            biased;
            _ = cancel.changed() => return Err("session"),
            result = async {
                let _guard = LOCK.lock().await;
                package::prepare(root, &progress, extraction_cancel).await
            } => result?,
        };
        let mut slot = PREPARATION.lock().map_err(|_| "session")?;
        let state = slot
            .as_mut()
            .filter(|i| i.cancel.subscribe().same_channel(&cancel))
            .ok_or("session")?;
        state.ready = Some(Arc::new(prepared));
    }
    #[cfg(not(windows))]
    let _ = progress;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preparation_alone_cannot_authorize_support() {
        let mut i = Preparation {
            user: "u".into(),
            device: "1".into(),
            invited: None,
            cancel: watch::channel(()).0,
            ready: None,
        };
        assert!(i.approval("u", "a", "1").is_none());
        i.ready = Some(Arc::new(Runtime(None)));
        assert!(i.approval("u", "a", "1").is_none());
        i.invited = Some(("a".into(), Instant::now()));
        assert!(i.approval("u", "a", "1").is_some());
        assert!(i.approval("u", "b", "1").is_none());
        assert!(i.approval("u", "a", "2").is_none());
        assert!(i.approval("v", "a", "1").is_none());
        i.invited = Some(("a".into(), Instant::now() - Duration::from_secs(16)));
        assert!(i.approval("u", "a", "1").is_none());
        let cancelled = i.cancel.subscribe();
        drop(i);
        assert!(cancelled.has_changed().is_err());
    }
}
