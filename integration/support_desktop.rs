use mosshub_support_desktop::{Desktop, Request};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{watch, Mutex as AsyncMutex};

struct Permission {
    prepared: Option<Arc<crate::support_core::Runtime>>,
    epoch: u64,
    room: String,
    generation: u64,
    verified: Option<Instant>,
    cancel: Option<watch::Sender<bool>>,
}
static ACTIVE: Mutex<Permission> = Mutex::new(Permission {
    prepared: None,
    epoch: 0,
    room: String::new(),
    generation: 0,
    verified: None,
    cancel: None,
});
static RUNTIME: AsyncMutex<Option<(u64, Desktop)>> = AsyncMutex::const_new(None);

impl Permission {
    fn clear(&mut self) {
        self.prepared = None;
        self.epoch = self.epoch.wrapping_add(1);
        self.room.clear();
        self.generation = 0;
        self.verified = None;
        if let Some(cancel) = self.cancel.take() {
            let _ = cancel.send(true);
        }
    }
    fn allowed(&self, room: &str, generation: u64) -> bool {
        !room.is_empty()
            && self.room == room
            && generation > 0
            && self.generation == generation
            && self
                .verified
                .is_some_and(|seen| seen.elapsed() < Duration::from_secs(15))
    }
}

pub(crate) fn begin(
    request: &Value,
    agreement: Option<&str>,
    prepared: Option<Arc<crate::support_core::Runtime>>,
) -> Option<u64> {
    let mut state = ACTIVE.lock().ok()?;
    let room = request["room"].as_str().unwrap_or_default();
    match request["action"].as_str()? {
        "accept" => {
            state.clear();
            if agreement == Some("support-desktop/1") && !room.is_empty() {
                state.prepared = prepared;
                state.room = room.into();
                let (cancel, mut receiver) = watch::channel(false);
                state.cancel = Some(cancel);
                let epoch = state.epoch;
                tauri::async_runtime::spawn(async move {
                    let _ = receiver.changed().await;
                    let mut runtime = RUNTIME.lock().await;
                    if runtime.as_ref().is_some_and(|(id, _)| *id == epoch) {
                        runtime.take();
                    }
                });
            }
        }
        "end" => {
            state.clear();
            return None;
        }
        "restart" => {
            state.verified = None;
        }
        "poll" => {}
        _ => return None,
    }
    (!state.room.is_empty() && state.room == room).then_some(state.epoch)
}

pub(crate) fn observe(ticket: Option<u64>, request: &Value, response: &Result<Value, String>) {
    let Some(epoch) = ticket else { return };
    let Ok(mut state) = ACTIVE.lock() else { return };
    if epoch != state.epoch {
        return;
    }
    let data = match response {
        Ok(data) => data,
        Err(code) => {
            state.verified = None;
            if matches!(code.as_str(), "DENIED" | "EXPIRED" | "CONFLICT") {
                state.clear();
            }
            return;
        }
    };
    if data["state"] != "accepted" || data["room"] != state.room {
        state.clear();
        return;
    }
    let generation = data["generation"].as_u64().unwrap_or_default();
    if generation < state.generation {
        return;
    }
    if generation != state.generation {
        state.verified = None;
    }
    state.generation = generation;
    if request["action"] == "poll"
        && request["connected"] == true
        && request["generation"] == generation
    {
        state.verified = Some(Instant::now());
    }
}

fn paths(
    app: &AppHandle,
    prepared: Option<&crate::support_core::Runtime>,
) -> Result<(PathBuf, PathBuf, PathBuf), &'static str> {
    if cfg!(all(windows, not(dev), feature = "modular-renderer")) {
        // Never execute a stale bundled runtime left behind by an older installer.
        let root = prepared.and_then(|p| p.root()).ok_or("runtime")?;
        return Ok((
            root.join("node.exe"),
            root.join("DesktopCommanderMCP"),
            root.join("launcher.mjs"),
        ));
    }
    let bundled = app
        .path()
        .resource_dir()
        .map_err(|_| "runtime")?
        .join("modules/support/desktop");
    let root = if bundled.join("launcher.mjs").is_file() {
        bundled
    } else {
        #[cfg(debug_assertions)]
        {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../modules/support")
        }
        #[cfg(not(debug_assertions))]
        {
            return Err("runtime");
        }
    };
    let development = root.join("desktop-runtime/launcher.mjs").is_file();
    let launcher = if development {
        root.join("desktop-runtime/launcher.mjs")
    } else {
        root.join("launcher.mjs")
    };
    let upstream = if development {
        root.join("third-party/DesktopCommanderMCP")
    } else {
        root.join("DesktopCommanderMCP")
    };
    let node = root.join(if cfg!(windows) { "node.exe" } else { "node" });
    #[cfg(debug_assertions)]
    let node = std::env::var_os("MOSSHUB_SUPPORT_NODE")
        .map(PathBuf::from)
        .unwrap_or(node);
    Ok((node, upstream, launcher))
}

#[tauri::command]
pub async fn support_desktop(
    app: AppHandle,
    room: String,
    generation: u64,
    value: Request,
) -> Result<Value, &'static str> {
    if app.config().identifier == crate::config::SUPPORT_ID {
        return Err("session");
    }
    let (epoch, mut cancel, prepared) = {
        let gate = ACTIVE.lock().map_err(|_| "session")?;
        if !gate.allowed(&room, generation) {
            return Err("session");
        }
        (
            gate.epoch,
            gate.cancel.as_ref().ok_or("session")?.subscribe(),
            gate.prepared.clone(),
        )
    };
    let work = async {
        let mut slot = RUNTIME.lock().await;
        if !ACTIVE
            .lock()
            .is_ok_and(|gate| gate.epoch == epoch && gate.allowed(&room, generation))
        {
            return Err("session");
        }
        if slot.as_ref().is_some_and(|(id, _)| *id != epoch) {
            slot.take();
        }
        if slot.is_none() {
            let (node, upstream, launcher) = paths(&app, prepared.as_deref())?;
            let cwd = app.path().home_dir().map_err(|_| "runtime")?;
            *slot = Some((
                epoch,
                Desktop::start(&node, &upstream, &launcher, &cwd).await?,
            ));
        }
        slot.as_ref().ok_or("runtime")?.1.request(value).await
    };
    tokio::select! {
        biased;
        _ = cancel.changed() => Err("session"),
        result = work => result,
    }
}

#[tauri::command]
pub fn support_desktop_close(room: String) {
    if let Ok(mut gate) = ACTIVE.lock() {
        if gate.room == room {
            gate.clear();
        }
    }
}
