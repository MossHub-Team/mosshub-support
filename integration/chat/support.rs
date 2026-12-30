//! One transient support transport for the authenticated desktop. It shares
//! the signed host process but never registers the customer's personal device.
#[cfg(test)]
#[path="support/bridge_test.rs"] mod bridge_test;
#[path="support/control.rs"] mod control;
#[cfg(test)]
#[path="support/tests.rs"] mod tests;
#[path="support/wire.rs"] mod wire;

use super::{
    process::{self, Host, SupportPort},
    ChatError, Reply, Span, EPOCH, GATE,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tauri::{AppHandle, WebviewWindow};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;
use wire::Action;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Room {
    owner: Uuid,
    device: Uuid,
    staff: bool,
    room: Uuid,
    generation: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Key {
    room: Room,
    id: Uuid,
}

impl Key {
    fn request(&self, action: &str) -> Value {
        json!({"action":action, "id":self.id.to_string(), "room":self.room.room.to_string(),
            "device":self.room.device.to_string(),"staff":self.room.staff,"generation":self.room.generation})
    }
}

fn failure(code: &str) -> Value {
    json!({"ok":false, "state":if code=="busy" {"open"} else {"closed"}, "code":code})
}

fn failed(error: &ChatError) -> Value {
    failure(match error.code.as_str() {
        "not_sent" | "busy" => "busy",
        "timeout" => "timeout",
        "invalid_params" => "invalid",
        "stale" | "conflict" => "stale",
        "unsupported" | "host_missing" => "unsupported",
        "owner_mismatch" | "permission_denied" => "denied",
        "offline" | "unavailable" => "offline",
        _ => "disconnected",
    })
}

struct Link {
    key: Key,
    port: SupportPort,
    stopped: watch::Sender<bool>,
    read: Mutex<()>,
    write: Mutex<()>,
}

impl Link {
    fn new(key: Key, port: SupportPort) -> Arc<Self> {
        Arc::new(Self {
            key,
            port,
            stopped: watch::channel(false).0,
            read: Mutex::new(()),
            write: Mutex::new(()),
        })
    }

    fn closed(&self) -> bool {
        *self.stopped.borrow()
    }

    async fn rpc(&self, params: Value) -> Reply {
        let mut stop = self.stopped.subscribe();
        if *stop.borrow_and_update() {
            return Err(ChatError::closed());
        }
        let rx = self.port.submit(params)?;
        tokio::select! {
            biased;
            _ = stop.changed() => Err(ChatError::closed()),
            reply = process::receive_with_timeout(rx, Duration::from_secs(12)) => reply,
        }
    }

    fn stop(self: &Arc<Self>) {
        if self.stopped.send_replace(true) {
            return;
        }
        let link = self.clone();
        // Submit close first, without waiting for the control HTTP request.
        // The process deliberately drops requests whose receiver is gone.
        let first = link.port.submit(link.key.request("close"));
        tauri::async_runtime::spawn(async move {
            let mut reply = first;
            // A full local queue provides an explicit guarantee of no delivery.
            // Keep trying through a host call deadline, but never follow a new host.
            for attempt in 0..=60 {
                let result = match reply {
                    Ok(rx) => process::receive_with_timeout(rx, Duration::from_secs(3)).await,
                    Err(err) => Err(err),
                };
                if attempt == 60 || !result.is_err_and(|e| e.code == "not_sent") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(if attempt < 5 { 50 } else { 250 })).await;
                reply = link.port.submit(link.key.request("close"));
            }
        });
    }
}

// Only trusted responses from the original support service mint this binding.
// Approval for documents, tools and desktop access remains separate.
pub(super) struct State {
    issued: u64,
    applied: u64,
    accepted: Option<Room>,
    link: Option<Arc<Link>>,
    retired: VecDeque<Uuid>,
}

pub(crate) struct Ticket {
    order: u64,
    epoch: u64,
    owner: Uuid,
    device: Uuid,
    staff: bool,
    room: Option<Uuid>,
}

impl State {
    pub(super) const fn new() -> Self {
        Self {
            issued: 0,
            applied: 0,
            accepted: None,
            link: None,
            retired: VecDeque::new(),
        }
    }

    fn retire(&mut self, id: Uuid) {
        if self.retired.contains(&id) {
            return;
        }
        if self.retired.len() >= 32 {
            self.retired.pop_front();
        }
        self.retired.push_back(id);
    }

    fn close_attempt(&mut self, key: Key) {
        if self.current(key).is_some() {
            self.detach();
        } else if self.accepted == Some(key.room) {
            // A close can enter the Tauri queue before the start it cancels.
            // Never let that delayed start replace a newer connection.
            self.retire(key.id);
        }
    }

    pub(super) fn detach(&mut self) {
        if let Some(link) = self.link.take() {
            self.retire(link.key.id);
            link.stop();
        }
    }

    fn change(&mut self, room: Option<Room>) {
        if self.accepted != room {
            self.detach();
            self.accepted = room;
        }
    }

    fn begin(&mut self, owner: Uuid, req: &Value) -> Option<Ticket> {
        let action = req["action"].as_str()?;
        if !matches!(action, "invite" | "poll" | "accept" | "restart" | "end") {
            return None;
        }
        let staff = req["staff"].as_bool()?;
        let device = wire::uuid(&req["device"])?;
        let room = wire::uuid(&req["room"]);
        self.issued = self.issued.wrapping_add(1);
        if action == "end" {
            if self
                .accepted
                .is_none_or(|r| r.device == device && r.staff == staff && Some(r.room) == room)
            {
                // End also wins over polls that were still in flight while offline.
                self.applied = self.issued;
                self.change(None);
            }
            return None;
        }
        if action == "invite"
            || action == "accept" && self.accepted.is_some_and(|r| Some(r.room) != room)
        {
            self.applied = self.issued;
            self.change(None);
        }
        Some(Ticket {
            order: self.issued,
            epoch: EPOCH.load(Ordering::SeqCst),
            owner,
            staff,
            device,
            room,
        })
    }

    fn observe(&mut self, ticket: Ticket, result: &Result<Value, String>) {
        if ticket.order < self.applied || ticket.epoch != EPOCH.load(Ordering::SeqCst) {
            return;
        }
        let value = match result {
            Err(code) if matches!(code.as_str(), "DENIED" | "EXPIRED" | "CONFLICT") => {
                self.applied = ticket.order;
                self.change(None);
                return;
            }
            Err(_) => return,
            Ok(value) => value,
        };
        let next = (|| {
            if value["state"] != "accepted" || value["mossnet"] != true {
                return None;
            }
            let room = wire::uuid(&value["room"])?;
            if ticket.room.is_some_and(|expected| expected != room) {
                return None;
            }
            Some(Room {
                owner: ticket.owner,
                device: ticket.device,
                staff: ticket.staff,
                room,
                generation: wire::generation(&value["generation"])?,
            })
        })();
        if let (Some(old), Some(new)) = (self.accepted, next) {
            if old.room == new.room && old.generation > new.generation {
                return;
            }
        }
        self.applied = ticket.order;
        self.change(next);
    }

    fn current(&self, key: Key) -> Option<Arc<Link>> {
        self.link
            .as_ref()
            .filter(|l| l.key == key && !l.closed())
            .cloned()
    }
}

pub(crate) async fn begin(owner: &str, request: &Value) -> Option<Ticket> {
    let owner = Uuid::parse_str(owner).ok()?;
    let mut gate = GATE.lock().await;
    if gate.owner != Some(owner) || owner.is_nil() {
        return None;
    }
    gate.support.begin(owner, request)
}

pub(crate) async fn observe(ticket: Option<Ticket>, result: &Result<Value, String>) {
    let Some(ticket) = ticket else { return };
    let mut gate = GATE.lock().await;
    if gate.owner == Some(ticket.owner) {
        gate.support.observe(ticket, result);
    }
}

#[tauri::command]
pub async fn mosshub_support_net(
    app: AppHandle,
    window: WebviewWindow,
    user_id: String,
    request: Value,
) -> Value {
    let staff = app.config().identifier == crate::config::SUPPORT_ID;
    let Some(owner) = Uuid::parse_str(&user_id).ok().filter(|x| !x.is_nil()) else {
        return failure("denied");
    };
    let (key, action) = match wire::parse(owner, staff, &request) {
        Ok(v) => v,
        Err(code) => return failure(code),
    };
    let mut gate = GATE.lock().await;
    if gate.authorize(window.label(), &user_id).is_err() {
        return failure("denied");
    }
    if action == Action::Close {
        gate.support.close_attempt(key);
        return json!({"ok":true,"state":"closed"});
    }
    if gate.support.accepted != Some(key.room) || gate.support.retired.contains(&key.id) {
        return failure("stale");
    }
    let link = if action == Action::Start {
        if gate.host.as_ref().is_some_and(Host::closed) {
            gate.close().await;
            if gate.support.retired.contains(&key.id) {
                return failure("stale");
            }
        }
        if gate.support.current(key).is_some() {
            return json!({"ok":true,"state":"connecting"});
        }
        // No device.connect, trust upgrade, cwd change or personal sync enrollment.
        if let Err(e) = gate.ensure_host(&app, owner, Span::notice(), true) {
            return failed(&e);
        }
        gate.support.detach();
        let Some(host) = gate.host.as_ref() else {
            return failure("disconnected");
        };
        let link = Link::new(key, host.support_port());
        gate.support.link = Some(link.clone());
        link
    } else {
        let Some(link) = gate.support.current(key) else {
            return failure("stale");
        };
        link
    };
    drop(gate);

    let out = match action {
        Action::Start => link.rpc(request).await,
        Action::Poll | Action::Send => {
            let queue = if action == Action::Send {
                &link.write
            } else {
                &link.read
            };
            let Ok(_slot) = queue.try_lock() else {
                return failure("busy");
            };
            link.rpc(request).await
        }
        Action::Close => unreachable!(),
    };
    let out = match out {
        Ok(v) => wire::public(v, action),
        Err(e) => failed(&e),
    };
    let mut gate = GATE.lock().await;
    if gate
        .support
        .current(key)
        .is_none_or(|active| !Arc::ptr_eq(&active, &link))
    {
        return failure("stale");
    }
    if out["state"] == "closed" || action == Action::Start && out["ok"] != true {
        gate.support.detach();
    } else if action == Action::Start {
        control::start(link, app);
    }
    out
}
