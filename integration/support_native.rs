//! Staff-only plugin configuration, session summaries and customer activity exchange.
use crate::support_assistant::{check_edition, with_live_grant};
use mosshub_support_assistant::native::{self, Mode, Sample};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Mutex};
use tauri::AppHandle;

static CONFIGURING: Mutex<()> = Mutex::new(());
static ENABLED: Mutex<bool> = Mutex::new(false);

fn directory() -> PathBuf {
    crate::config::get_home_dir()
        .join(".mosshub-support")
        .join("native-codex")
}

// The plugin starts only the stdio reader. Do not initialize Tauri, a second
// window, single-instance handling, account services or any network client.
pub fn run_support_status() {
    let dir = directory();
    let exe = std::env::current_exe().ok();
    let bundled = exe
        .as_ref()
        .and_then(|exe| exe.parent())
        .map(|root| root.join("modules/support/desktop/desktop-tools.json"));
    let tools = bundled.filter(|path| path.is_file()).unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../modules/support/desktop-runtime/desktop-tools.json")
    });
    if dir.is_absolute() && tools.is_file() {
        let _ = native::stdio(dir, &tools);
    }
}

pub(super) fn clear() {
    if let Ok(active) = ENABLED.lock() {
        if *active {
            native::clear(&directory())
        }
    }
}

#[tauri::command]
pub async fn support_codex_configure(app: AppHandle, mode: Mode) -> Result<bool, &'static str> {
    check_edition(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = CONFIGURING.lock().map_err(|_| "CODEX")?;
        let dir = directory();
        let exe = std::env::current_exe().map_err(|_| "STORAGE")?;
        let home = crate::codex_config::get_codex_config_dir();
        if crate::config::is_wsl_path(&home) {
            return Err("PLATFORM");
        }
        if mode == Mode::Disable {
            let mut active = ENABLED.lock().map_err(|_| "CODEX")?;
            *active = false;
            native::clear(&dir);
        }
        let verified = native::configure(
            &dir,
            &exe,
            &home,
            mode,
            &mut crate::services::plugin_manager::staff_codex_plugin,
        );
        let mut active = ENABLED.lock().map_err(|_| "CODEX")?;
        if verified != Ok(true) || !*active {
            native::clear(&dir);
        }
        *active = verified == Ok(true);
        verified
    })
    .await
    .map_err(|_| "CODEX")?
}

#[tauri::command]
pub fn support_codex_summary(
    app: AppHandle,
    room: String,
    generation: u64,
    sample: Option<Sample>,
) -> Result<(), &'static str> {
    check_edition(&app)?;
    with_live_grant(&room, generation, |remaining| {
        let active = ENABLED.lock().map_err(|_| "CODEX")?;
        if !*active {
            return Err("DISABLED");
        }
        if let Some(value) = sample {
            native::publish(&directory(), value, remaining)
        } else {
            native::clear(&directory());
            Ok(())
        }
    })
}

#[tauri::command]
pub fn support_codex_next(
    app: AppHandle,
    room: String,
    generation: u64,
) -> Result<Option<Value>, &'static str> {
    check_edition(&app)?;
    with_live_grant(&room, generation, |_| {
        if !*ENABLED.lock().map_err(|_| "DISABLED")? {
            return Err("DISABLED");
        }
        native::take_desktop_call(&directory()).map(|call| call.map(|call| json!(call)))
    })
}

#[tauri::command]
pub fn support_codex_reply(
    app: AppHandle,
    room: String,
    generation: u64,
    id: String,
    result: Value,
) -> Result<(), &'static str> {
    check_edition(&app)?;
    with_live_grant(&room, generation, |_| {
        if !*ENABLED.lock().map_err(|_| "DISABLED")? {
            return Err("DISABLED");
        }
        native::complete_desktop_call(&directory(), &id, result)
    })
}
