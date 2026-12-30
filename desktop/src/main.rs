#![windows_subsystem = "windows"]
use serde_json::{json, Value};
use tauri::AppHandle;
mod account;
mod chat;
#[path = "../../integration/support_assistant.rs"]
mod support_assistant;
#[path = "../../integration/support_core.rs"]
mod support_core;
#[path = "../../integration/support_desktop.rs"]
mod support_desktop;
#[path = "../../integration/support_documents.rs"]
mod support_documents;
#[path = "../../integration/support_native.rs"]
mod support_native;
mod config {
    use std::path::{Component, Path};
    pub(crate) fn is_wsl_path(path: &Path) -> bool {
        use std::path::Prefix;
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            match prefix.kind() {
                Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => {
                    let s = server.to_string_lossy();
                    s.eq_ignore_ascii_case("wsl$") || s.eq_ignore_ascii_case("wsl.localhost")
                }
                _ => false,
            }
        } else {
            false
        }
    }
    use std::path::PathBuf;
    pub const SUPPORT_ID: &str = "org.example.support.staff";
    pub fn get_home_dir() -> PathBuf {
        std::env::home_dir().expect("home")
    }
    pub fn get_device_config_dir() -> PathBuf {
        get_home_dir().join(".mosshub-support")
    }
}
mod host_open {
    pub fn open_path(_: &tauri::AppHandle, p: &std::path::Path) -> std::io::Result<()> {
        std::process::Command::new("explorer.exe")
            .arg(p)
            .spawn()
            .map(|_| ())
    }
}
const COOKIE: &str = "support_session";
const ORIGIN: &str = env!("SUPPORT_ORIGIN");
static LOGIN: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);
fn stored_session() -> Result<Option<String>, String> {
    Ok(LOGIN
        .lock()
        .map_err(|_| "session")?
        .as_ref()
        .map(|x| x.1.clone()))
}
mod profile {
    pub fn current(t: &str) -> Result<(), ()> {
        if super::stored_session().ok().flatten().as_deref() == Some(t) {
            Ok(())
        } else {
            Err(())
        }
    }
}
mod route {
    pub fn client() -> reqwest::Client {
        static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        C.get_or_init(|| {
            {
                let b = reqwest::Client::builder();
                if super::ORIGIN.starts_with("http://127.0.0.1:") {
                    b.no_proxy()
                } else {
                    b
                }
            }
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap()
        })
        .clone()
    }
    pub async fn send(
        _: &str,
        build: impl FnOnce(&reqwest::Client) -> reqwest::RequestBuilder,
    ) -> reqwest::Result<reqwest::Response> {
        build(&client()).send().await
    }
}
#[tauri::command]
async fn login(account: String, password: String, totp: String) -> Result<String, String> {
    let client = route::client();
    let resp = client
        .post(format!("{ORIGIN}/auth/desktop/password"))
        .json(&json!({"account":account,"password":password,"totp":totp}))
        .send()
        .await
        .map_err(|_| "OFFLINE")?;
    let doc: Value = resp.json().await.map_err(|_| "OFFLINE")?;
    let token = doc["session"]
        .as_str()
        .ok_or(doc["error"].as_str().unwrap_or("INVALID"))?;
    let me: Value = client
        .get(format!("{ORIGIN}/v1/me"))
        .header("Cookie", format!("{COOKIE}={token}"))
        .send()
        .await
        .map_err(|_| "OFFLINE")?
        .json()
        .await
        .map_err(|_| "EXPIRED")?;
    let id = me["id"].as_str().ok_or("EXPIRED")?;
    let mut gate = chat::GATE.lock().await;
    let mut slot = LOGIN.lock().map_err(|_| "session")?;
    if slot.is_some() {
        return Err("session".into());
    }
    gate.owner = Some(uuid::Uuid::parse_str(id).map_err(|_| "EXPIRED")?);
    *slot = Some((id.into(), token.into()));
    Ok(id.into())
}
async fn dispatch(_: AppHandle, op: &str, mut args: Value) -> Result<Value, String> {
    let uid = args["user_id"].as_str().ok_or("INVALID")?.to_owned();
    if !LOGIN
        .lock()
        .map_err(|_| "session")?
        .as_ref()
        .is_some_and(|v| v.0 == uid)
    {
        return Err("EXPIRED".into());
    }
    let data = args["request"].take();
    match op {
        "support" => {
            account::execute(uid, serde_json::from_value(data).map_err(|_| "INVALID")?).await
        }
        "support_network" => {
            account::network(uid, serde_json::from_value(data).map_err(|_| "INVALID")?).await
        }
        _ => Err("INVALID".into()),
    }
}
mod mosshub_account {
    use super::*;
    include!("../../integration/account-commands.rs");
}
#[tauri::command]
async fn mosshub_support_health() -> Option<mosshub_support_health::Health> {
    mosshub_support_health::check().await
}
fn main() {
    if std::env::args_os().skip(1).eq([std::ffi::OsStr::new(
        mosshub_support_assistant::native::MCP_FLAG,
    )]) {
        support_native::run_support_status();
        return;
    }
    let url = reqwest::Url::parse(ORIGIN).expect("SUPPORT_ORIGIN");
    assert!(
        url.origin().ascii_serialization() == ORIGIN
            && (url.scheme() == "https" || url.host_str() == Some("127.0.0.1"))
    );
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            diagnostic_upload::mosshub_ui_event,
            login,
            open_url,
            detect_client,
            mosshub_support_health,
            mosshub_account::mosshub_support,
            chat::support::mosshub_support_net,
            support_core::support_prepare,
            support_core::support_prepare_cancel,
            support_documents::support_save_document,
            support_documents::support_open_documents,
            support_desktop::support_desktop,
            support_desktop::support_desktop_close,
            support_assistant::support_assistant_start,
            support_assistant::support_assistant_cancel,
            support_assistant::support_assistant_reply,
            support_assistant::support_prepare_package,
            support_native::support_codex_configure,
            support_native::support_codex_next,
            support_native::support_codex_reply,
            support_native::support_codex_summary
        ])
        .run(tauri::generate_context!())
        .expect("support");
}
mod diagnostic_upload;

mod codex_config {
    pub fn get_codex_config_dir() -> std::path::PathBuf {
        std::env::var_os("CODEX_HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| super::config::get_home_dir().join(".codex"))
    }
}
mod services {
    pub mod plugin_manager {
        pub(crate) fn staff_codex_plugin(args: &[&str]) -> Result<serde_json::Value, &'static str> {
            if args.first() != Some(&"plugin") || args.last() != Some(&"--json") {
                return Err("CODEX");
            }
            let mut cmd = std::process::Command::new("codex");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let home = crate::codex_config::get_codex_config_dir();
            std::fs::create_dir_all(&home).map_err(|_| "STORAGE")?;
            cmd.current_dir(&home).env("CODEX_HOME", &home);
            let mut child = cmd
                .args(args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .map_err(|_| "NOT_INSTALLED")?;
            let mut stdout = child.stdout.take().ok_or("CODEX")?;
            let read = std::thread::spawn(move || {
                let mut data = Vec::new();
                use std::io::Read;
                stdout.read_to_end(&mut data).map(|_| data)
            });
            let now = std::time::Instant::now();
            loop {
                if let Some(status) = child.try_wait().map_err(|_| "CODEX")? {
                    if !status.success() {
                        return Err("CODEX");
                    }
                    break;
                }
                if now.elapsed().as_secs() >= 25 {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("CODEX");
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            serde_json::from_slice(&read.join().map_err(|_| "CODEX")?.map_err(|_| "CODEX")?)
                .map_err(|_| "CODEX")
        }
    }
}
#[tauri::command]
fn detect_client(id: String) -> Value {
    let exe = match id.as_str() {
        "codex-cli" => "codex",
        "claude-cli" => "claude",
        "opencode" => "opencode",
        "dsh" => "dsh",
        "workbuddy" => "WorkBuddy",
        "codex-desktop" => "Codex.exe",
        "claude-desktop" => "Claude.exe",
        _ => return json!({"state":"unavailable"}),
    };
    let found = std::env::var_os("PATH").is_some_and(|p| {
        std::env::split_paths(&p)
            .filter(|d| d.is_absolute())
            .any(|d| {
                ["", "cmd", "exe"].iter().any(|s| {
                    d.join(exe)
                        .with_extension(if s.is_empty() {
                            std::path::Path::new(exe)
                                .extension()
                                .and_then(|v| v.to_str())
                                .unwrap_or("")
                        } else {
                            s
                        })
                        .is_file()
                })
            })
    });
    json!({"state":if found{"ready"}else{"unavailable"}})
}
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = reqwest::Url::parse(&url).map_err(|_| "invalid")?;
    if !matches!(u.path(), "/terms" | "/privacy") {
        return Err("invalid".into());
    }
    std::process::Command::new("explorer.exe")
        .arg(format!("{}{}#remote-support", ORIGIN, u.path()))
        .spawn()
        .map_err(|_| "open")?;
    Ok(())
}
