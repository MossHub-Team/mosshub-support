use std::sync::{LazyLock, Mutex};
use std::time::Instant;
use uuid::Uuid;
struct Run {
    id: Uuid,
    support: Option<(String, Instant)>,
    support_room: Option<Uuid>,
    support_revision: u64,
}
static RUN: LazyLock<Mutex<Option<Run>>> = LazyLock::new(|| {
    Mutex::new(Some(Run {
        id: Uuid::new_v4(),
        support: None,
        support_room: None,
        support_revision: 0,
    }))
});
pub(crate) fn support_request(action: &str, room: &str) -> Option<(Uuid, u64)> {
    let room = Uuid::parse_str(room).ok()?;
    let mut state = RUN.lock().ok()?;
    let run = state.as_mut()?;
    if action == "accept" {
        run.support = None;
        run.support_room = Some(room);
        run.support_revision += 1;
    }
    if run.support_room != Some(room) {
        return None;
    }
    if action == "end" {
        run.support = None;
        run.support_room = None;
        run.support_revision += 1;
        return None;
    }
    Some((run.id, run.support_revision))
}

pub(crate) fn support_response(ticket: Option<(Uuid, u64)>, trace: Option<&str>) {
    let Ok(mut state) = RUN.lock() else { return };
    let Some(run) = state.as_mut() else { return };
    if ticket != Some((run.id, run.support_revision)) {
        return;
    }
    run.support = trace
        .filter(|v| {
            v.len() == 32
                && v.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .map(|s| (s.to_string(), Instant::now()));
}
#[tauri::command]
pub async fn mosshub_ui_event(action: String) -> Result<(), String> {
    if !matches!(
        action.as_str(),
        "support_ice_timeout"
            | "support_ice_restored"
            | "support_ice_lost"
            | "support_ice_failed"
            | "support_ice_signal"
    ) {
        return Ok(());
    }
    let trace = RUN
        .lock()
        .ok()
        .and_then(|s| s.as_ref()?.support.as_ref().map(|s| s.0.clone()))
        .ok_or("inactive")?;
    let token = crate::stored_session()?.ok_or("inactive")?;
    crate::route::client()
        .post(format!("{}/v1/me/support/event", crate::ORIGIN))
        .header("Origin", crate::ORIGIN)
        .header("Cookie", format!("{}={}", crate::COOKIE, token))
        .json(&serde_json::json!({"trace":trace,"action":action}))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "offline")?;
    Ok(())
}
