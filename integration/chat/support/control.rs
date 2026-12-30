//! Translate host control messages to the existing native account service.
//! No renderer callback and no cookie, bearer token or endpoint in host params.
use super::{Key, Link};
use serde_json::{json, Value};
use std::{future::Future, sync::Arc, time::Duration};
use tauri::AppHandle;
use tokio::task::JoinSet;

pub(super) fn start(link: Arc<Link>, app: AppHandle) {
    let owner = link.key.room.owner.to_string();
    tauri::async_runtime::spawn(run(link, move |request| {
        crate::mosshub_account::support_network(app.clone(), owner.clone(), request)
    }));
}

pub(super) fn account_request(key: Key, network: Value) -> Value {
    let room = key.room;
    json!({"device":room.device.to_string(), "room":room.room.to_string(),
        "staff":room.staff, "generation":room.generation, "network":network})
}

pub(super) fn complete(key: Key, seq: u64, response: Result<Value, String>) -> Value {
    let mut params = key.request("complete");
    params["seq"] = json!(seq);
    let status = match response {
        Ok(mut value) => match value["status"].as_u64() {
            Some(200) if value["reply"].is_object() => {
                params["reply"] = value["reply"].take();
                200
            }
            Some(code @ 100..=599) if code != 200 => code,
            _ => 0,
        },
        Err(code) => match code.as_str() {
            "INVALID" => 400,
            "EXPIRED" => 401,
            "DENIED" => 403,
            "CONFLICT" => 409,
            "BUSY" => 429,
            _ => 0,
        },
    };
    params["status"] = json!(status);
    params
}

type AccountResult = Result<Value, String>;

pub(super) async fn run<F, Fut>(link: Arc<Link>, account: F)
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = AccountResult> + Send + 'static,
{
    let mut stop = link.stopped.subscribe();
    if *stop.borrow_and_update() {
        return;
    }
    let driver = async {
        // A long rendezvous poll must not prevent an offer or reply from
        // reaching the other participant. Keep a single pending next call.
        let mut pending = JoinSet::new();
        loop {
            while pending.try_join_next().is_some() {}
            if pending.len() >= 3 {
                pending.join_next().await;
            }
            let mut req = link.key.request("next");
            req["waitMs"] = json!(900);
            let mut next = match link.rpc(req).await {
                Ok(v) if v["ok"] == true => v,
                Ok(v) if v["code"] == "busy" && v["state"] != "closed" => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                Err(e) if e.code == "not_sent" => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                _ => return,
            };
            let Some(seq) = next["seq"].as_u64().filter(|n| *n > 0) else {
                if next["state"] == "closed" {
                    return;
                }
                continue;
            };
            if !next["network"].is_object() || link.closed() {
                return;
            }
            let call = account(account_request(link.key, next["network"].take()));
            let link = link.clone();
            pending.spawn(async move {
                if link.closed() {
                    return;
                }
                let params = complete(link.key, seq, call.await);
                // Retry only an explicit refusal by the local stdio queue,
                // never reissue the HTTP request or business payload.
                for _ in 0..6 {
                    match link.rpc(params.clone()).await {
                        Err(e) if e.code == "not_sent" => {
                            tokio::time::sleep(Duration::from_millis(50)).await
                        }
                        _ => break,
                    }
                }
            });
        }
    };
    // Dropping the join set cancels outstanding control requests as a group.
    tokio::select! {
        biased;
        _ = stop.changed() => (),
        _ = driver => (),
    }
}
