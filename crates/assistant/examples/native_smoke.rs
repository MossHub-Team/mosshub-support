//! Offline smoke fixture. Run through check-native-codex.py in the review directory.
//! No production account, profile, Tauri host or support endpoint is involved.
#![cfg_attr(windows, windows_subsystem = "windows")]
use mosshub_support_assistant::native::{self, Mode};
use serde_json::json;
use std::{env, fs, path::PathBuf, process::Command, time::Duration};

fn main() {
    let exe = env::current_exe().unwrap();
    let base = exe.parent().unwrap();
    let dir = base.join("fixture-feed");
    if env::args().nth(1).as_deref() == Some(native::MCP_FLAG) {
        let tools =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../desktop-runtime/desktop-tools.json");
        native::stdio(dir, &tools).unwrap();
        return;
    }
    let profile = base.join("isolated-codex");
    assert!(profile.is_dir() && base.join("fixture-only").is_file());
    let mode = match env::args().nth(1).as_deref() {
        Some("enable") => Mode::Enable,
        Some("disable") => Mode::Disable,
        Some("status") => Mode::Status,
        Some("publish") => {
            let data = json!({"link":{"rtt":43,"bandwidth":1000,"queued":0},
               "app":{"version":"0.1.81","ready":4,"missing":2,"repair":1,"unavailable":0,
                "checking":false,"theme":"linen","sound":true}});
            native::publish(
                &dir,
                serde_json::from_value(data).unwrap(),
                Duration::from_secs(15),
            )
            .unwrap();
            return;
        }
        _ => panic!("fixture mode required"),
    };
    let cli = env::var_os("TEST_MOSSHUB_CODEX").unwrap();
    let result = native::configure(&dir, &exe, &profile, mode, &mut |args| {
        let out = Command::new(&cli)
            .current_dir(&profile)
            .env("CODEX_HOME", &profile)
            .args(args)
            .output()
            .map_err(|_| "CLI")?;
        if !out.status.success() {
            return Err("CLI");
        }
        serde_json::from_slice(&out.stdout).map_err(|_| "CLI JSON")
    });
    fs::write(
        base.join("fixture-answer.json"),
        serde_json::to_vec(&result).unwrap(),
    )
    .unwrap();
}
