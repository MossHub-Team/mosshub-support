//! The invitation acknowledgement stays local. Signaling receives no draft
//! text or file metadata. A connected poll is required for each saving lease.
use mosshub_support_documents::{Document, Receipt};
use serde_json::Value;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const SESSION: &str = "session";
struct Permission {
    room: String,
    generation: u64,
    verified: Option<Instant>,
    epoch: u64,
}
static ACTIVE: Mutex<Permission> = Mutex::new(Permission {
    room: String::new(),
    generation: 0,
    verified: None,
    epoch: 0,
});
impl Permission {
    fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.room.clear();
        self.generation = 0;
        self.verified = None;
    }
    fn allowed(&self, room: &str, generation: u64) -> bool {
        !room.is_empty()
            && self.room == room
            && generation > 0
            && self.generation == generation
            && self
                .verified
                .is_some_and(|v| v.elapsed() < Duration::from_secs(15))
    }
}
pub(crate) fn begin(req: &Value, agreement: Option<&str>) -> Option<u64> {
    let mut state = ACTIVE.lock().ok()?;
    let room = req["room"].as_str().unwrap_or_default();
    match req["action"].as_str()? {
        "accept" => {
            state.clear();
            if agreement == Some("support-documents/1") && !room.is_empty() {
                state.room = room.to_owned();
            }
        }
        "end" => {
            state.clear();
            return None;
        }
        "restart" => {
            state.epoch = state.epoch.wrapping_add(1);
            state.verified = None;
        }
        "poll" => {}
        _ => return None,
    }
    if state.room.is_empty() || state.room != room {
        return None;
    }
    Some(state.epoch)
}
pub(crate) fn observe(ticket: Option<u64>, req: &Value, response: &Result<Value, String>) {
    let Some(epoch) = ticket else {
        return;
    };
    let Ok(mut state) = ACTIVE.lock() else {
        return;
    };
    if state.epoch != epoch {
        return;
    }
    let Ok(data) = response else {
        state.verified = None;
        if matches!(
            response.as_ref().err().map(String::as_str),
            Some("DENIED" | "EXPIRED" | "CONFLICT")
        ) {
            state.clear();
        }
        return;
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
    if req["action"] == "poll" && req["connected"] == true && req["generation"] == generation {
        state.verified = Some(Instant::now());
    }
}

#[tauri::command]
pub async fn support_save_document(
    app: AppHandle,
    room: String,
    generation: u64,
    doc: Document,
) -> Result<Receipt, &'static str> {
    if app.config().identifier == crate::config::SUPPORT_ID {
        return Err(SESSION);
    }
    let documents = app.path().document_dir().map_err(|_| "storage")?;
    let epoch = {
        let gate = ACTIVE.lock().map_err(|_| SESSION)?;
        if !gate.allowed(&room, generation) {
            return Err(SESSION);
        }
        gate.epoch
    };
    tokio::task::spawn_blocking(move || {
        doc.save(&documents, || {
            ACTIVE
                .lock()
                .is_ok_and(|s| s.epoch == epoch && s.allowed(&room, generation))
        })
    })
    .await
    .map_err(|_| "storage")?
}

// Available only from the customer's own button. No MCP method calls this.
#[tauri::command]
pub fn support_open_documents(app: AppHandle) -> Result<(), String> {
    let documents = app.path().document_dir().map_err(|_| "storage")?;
    let dir = mosshub_support_documents::folder(&documents)?;
    crate::host_open::open_path(&app, &dir).map_err(|_| "storage".to_owned())
}
