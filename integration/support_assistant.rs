//! This module is linked only by the support edition. All grants originate in
//! successful, authenticated, connected polls through the account service.
use mosshub_support_assistant::{codex, portable, Action, DesktopTool, Exchange};
use serde_json::{json, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle};
use tokio::sync::{mpsc, oneshot};

const SESSION: &str = "SESSION";
const STOPPED: &str = "STOPPED";

struct Grant {
    room: String,
    generation: u64,
    seen: Instant,
}
struct Job {
    id: String,
    cancel: oneshot::Sender<()>,
    reply: Option<(u32, oneshot::Sender<Value>)>,
}
struct Gate {
    epoch: u64,
    grant: Option<Grant>,
    job: Option<Job>,
}
impl Gate {
    fn revoke(&mut self) {
        if self.grant.is_some() {
            crate::support_native::clear();
        }
        self.epoch = self.epoch.wrapping_add(1);
        self.grant = None;
        if let Some(job) = self.job.take() {
            let _ = job.cancel.send(());
        }
    }
    fn matches(&self, room: &str, generation: u64) -> bool {
        self.grant.as_ref().is_some_and(|g| {
            g.room == room
                && g.generation == generation
                && g.seen.elapsed() < Duration::from_secs(35)
        })
    }
    fn running(&self, id: &str) -> bool {
        self.job.as_ref().is_some_and(|job| job.id == id)
    }
}

static GATE: Mutex<Gate> = Mutex::new(Gate {
    epoch: 0,
    grant: None,
    job: None,
});

pub(crate) fn begin(req: &Value) -> Option<u64> {
    let mut gate = GATE.lock().ok()?;
    match req["action"].as_str()? {
        "end" | "restart" | "invite" => {
            gate.revoke();
            None
        }
        "poll" => Some(gate.epoch),
        _ => None,
    }
}

pub(crate) fn observe(ticket: Option<u64>, req: &Value, res: &Result<Value, String>) {
    let Ok(mut gate) = GATE.lock() else { return };
    if ticket != Some(gate.epoch) {
        return;
    }
    let value = match res {
        Err(code) if code == "OFFLINE" => return,
        Ok(value) if value["state"] == "accepted" => value,
        _ => {
            gate.revoke();
            return;
        }
    };
    let Some(room) = value["room"].as_str().filter(|s| !s.is_empty()) else {
        gate.revoke();
        return;
    };
    let Some(generation) = value["generation"].as_u64().filter(|n| *n > 0) else {
        gate.revoke();
        return;
    };
    if gate.grant.is_some() && !gate.matches(room, generation) {
        gate.revoke();
    }
    if req["connected"] == true && req["room"] == room && req["generation"] == generation {
        gate.grant = Some(Grant {
            room: room.into(),
            generation,
            seen: Instant::now(),
        });
    }
}

pub(super) fn with_live_grant<T>(
    room: &str,
    generation: u64,
    publish: impl FnOnce(Duration) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let gate = GATE.lock().map_err(|_| SESSION)?;
    if !gate.matches(room, generation) {
        return Err(SESSION);
    }
    let elapsed = gate.grant.as_ref().ok_or(SESSION)?.seen.elapsed();
    publish(Duration::from_secs(35).saturating_sub(elapsed))
}

pub(super) fn check_edition(app: &AppHandle) -> Result<(), &'static str> {
    if app.config().identifier != crate::config::SUPPORT_ID {
        return Err(SESSION);
    }
    Ok(())
}
struct Cleanup(String);
impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Ok(mut gate) = GATE.lock() {
            if gate.running(&self.0) {
                gate.job = None;
            }
        }
    }
}

#[tauri::command]
pub async fn support_assistant_start(
    app: AppHandle,
    room: String,
    generation: u64,
    run: String,
    task: String,
    desktop_tools: Option<Vec<DesktopTool>>,
    on_tool: Channel<Value>,
) -> Result<String, &'static str> {
    check_edition(&app)?;
    codex::check_task(&task)?;
    let desktop_tools = desktop_tools.unwrap_or_default();
    if !mosshub_support_assistant::valid_desktop_tools(&desktop_tools) {
        return Err(SESSION);
    }
    uuid::Uuid::parse_str(&run).map_err(|_| SESSION)?;
    let (cancel, mut cancelled) = oneshot::channel();
    {
        let mut gate = GATE.lock().map_err(|_| SESSION)?;
        if !gate.matches(&room, generation) || gate.job.is_some() {
            return Err(SESSION);
        }
        gate.job = Some(Job {
            id: run.clone(),
            cancel,
            reply: None,
        });
    }
    let _cleanup = Cleanup(run.clone());
    let root = crate::config::get_device_config_dir().join("assistant");
    let (tx, mut calls) = mpsc::channel::<Exchange>(1);
    let work = tokio::time::timeout(
        Duration::from_secs(900),
        codex::run_with_tools(&root, &task, tx, desktop_tools),
    );
    tokio::pin!(work);
    let mut timer = tokio::time::interval(Duration::from_secs(1));
    let mut seq: u32 = 0;
    loop {
        tokio::select! {
            biased;
            _ = &mut cancelled => return Err(STOPPED),
            result = &mut work => {
                let gate = GATE.lock().map_err(|_|SESSION)?;
                if !gate.matches(&room,generation) || !gate.running(&run) {return Err(SESSION);}
                return result.map_err(|_|"TIMEOUT")?;
            },
            _ = timer.tick() => {
                let gate = GATE.lock().map_err(|_|SESSION)?;
                if !gate.matches(&room,generation) || !gate.running(&run) {return Err(SESSION);}
            },
            Some(exchange) = calls.recv() => {
                if matches!(exchange.action, Action::StaffSsh{}) {
                    let request = task.to_ascii_lowercase();
                    if !request.contains("ssh") || !["准备","下载","download","prepare"].iter().any(|s|request.contains(s)) {
                        return Err(STOPPED);
                    }
                }
                seq += 1;
                {
                    let mut gate = GATE.lock().map_err(|_|SESSION)?;
                    if !gate.matches(&room,generation) || !gate.running(&run) {return Err(SESSION);}
                    let job = gate.job.as_mut().ok_or(SESSION)?;
                    if job.reply.is_some() {return Err(STOPPED);}
                    job.reply = Some((seq,exchange.reply));
                }
                on_tool.send(json!({"seq":seq,"action":exchange.action})).map_err(|_|STOPPED)?;
            }
        }
    }
}

#[tauri::command]
pub async fn support_prepare_package(
    app: AppHandle,
    room: String,
    generation: u64,
) -> Result<(), &'static str> {
    check_edition(&app)?;
    let valid = || {
        GATE.lock()
            .is_ok_and(|gate| gate.matches(&room, generation))
    };
    if !valid() {
        return Err(SESSION);
    }
    let dir = crate::config::get_device_config_dir()
        .join("assistant")
        .join("packages");
    let work = tokio::time::timeout(Duration::from_secs(90), portable::prepare(&dir));
    tokio::pin!(work);
    let mut timer = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            answer=&mut work => return answer.map_err(|_|"TIMEOUT")?,
            _=timer.tick() => if !valid() {return Err(SESSION);},
        }
    }
}

#[tauri::command]
pub fn support_assistant_reply(
    app: AppHandle,
    run: String,
    seq: u32,
    result: Value,
) -> Result<(), &'static str> {
    check_edition(&app)?;
    let mut gate = GATE.lock().map_err(|_| SESSION)?;
    if !gate.running(&run) {
        return Err(STOPPED);
    }
    let slot = &mut gate.job.as_mut().ok_or(STOPPED)?.reply;
    if slot.as_ref().map(|entry| entry.0) != Some(seq) {
        return Err(STOPPED);
    }
    let (_, send) = slot.take().ok_or(STOPPED)?;
    send.send(result).map_err(|_| STOPPED)
}

#[tauri::command]
pub fn support_assistant_cancel(app: AppHandle, run: String) -> Result<(), &'static str> {
    check_edition(&app)?;
    let mut gate = GATE.lock().map_err(|_| SESSION)?;
    if gate.running(&run) {
        if let Some(job) = gate.job.take() {
            let _ = job.cancel.send(());
        }
    }
    Ok(())
}
