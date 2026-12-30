use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn key(staff: bool) -> Key {
    Key {
        id: Uuid::new_v4(),
        room: Room {
            owner: Uuid::new_v4(),
            room: Uuid::new_v4(),
            device: Uuid::new_v4(),
            staff,
            generation: 1,
        },
    }
}

fn accepted(k: Key) -> Value {
    json!({"room":k.room.room.to_string(), "generation":k.room.generation,"state":"accepted","mossnet":true})
}

fn frame(channel: &str, n: usize) -> Value {
    json!({"channel":channel, "binary":true, "data":STANDARD.encode(vec![47u8;n])})
}

#[test]
fn webview_has_no_control_path_or_role_override() {
    for staff in [false, true] {
        let k = key(staff);
        let parse = |req: &Value| wire::parse(k.room.owner, staff, req);
        for action in ["start", "close", "poll"] {
            assert!(parse(&k.request(action)).is_ok());
        }
        for action in ["network", "next", "complete", "send", "unknown"] {
            assert!(parse(&k.request(action)).is_err());
        }
        assert!(wire::parse(k.room.owner, !staff, &k.request("start")).is_err());
        for (field, val) in [
            ("id", json!(Uuid::nil().to_string())),
            ("device", json!("other")),
            ("room", json!("")),
            ("generation", json!(0)),
            ("network", json!({})),
            ("userId", json!("any")),
            ("waitMs", json!(1001)),
        ] {
            let mut bad = k.request("poll");
            bad[field] = val;
            assert!(parse(&bad).is_err());
        }
        assert!(super::super::validate("device.support", &k.request("start")).is_err());
        assert!(super::super::validate(
            "chat.remote",
            &json!({"method":"device.support","params":k.request("next"),"deviceId":"remote"})
        )
        .is_err());
    }
}

#[test]
fn decoded_frame_budget_and_lanes_are_symmetric() {
    let k = key(false);
    let test = |frames: Vec<Value>, valid: bool| {
        let mut req = k.request("send");
        req["frames"] = json!(frames);
        assert_eq!(wire::parse(k.room.owner, false, &req).is_ok(), valid);
        let public = wire::public(
            json!({"ok":true,"state":"open","frames":frames}),
            Action::Poll,
        );
        assert_eq!(public["ok"] == true, valid || frames.is_empty());
    };
    test(vec![], false);
    test(vec![frame("chat", 1); 64], true);
    test(vec![frame("chat", 1); 65], false);
    test(vec![frame("file", 131072); 3], true);
    test(vec![frame("assist", 131073)], false);
    test(
        vec![
            frame("file", 131072),
            frame("chat", 131072),
            frame("assist", 131072),
            frame("file", 1),
        ],
        false,
    );
    test(vec![frame("control", 1)], false);
    test(
        vec![json!({"binary":false,"channel":"chat","data":"/w=="})],
        false,
    );
    test(
        vec![json!({"binary":true,"channel":"file","data":"*="})],
        false,
    );
    test(
        vec![json!({"binary":false,"channel":"chat","data":STANDARD.encode("双端连接")})],
        true,
    );
}

#[test]
fn terminal_poll_keeps_acknowledgements_and_only_public_fields() {
    let ack = frame("chat", 16);
    let output = wire::public(
        json!({"ok":false,"code":"disconnected","state":"closed","frames":[ack],"network":{},"seq":9,"reply":{},"token":"sample","rttMs":12,"upKbps":340,"buffered":0,"path":"direct"}),
        Action::Poll,
    );
    assert!(
        output
            == json!({"ok":false,"state":"closed","frames":[ack],"code":"disconnected","rttMs":12,"upKbps":340,"buffered":0,"path":"direct"})
    );
    assert_eq!(
        wire::public(
            json!({"ok":false,"code":"unexpected","state":"closed"}),
            Action::Poll
        )["code"],
        "protocol"
    );
}

#[test]
fn legacy_and_unaccepted_sessions_never_start_and_late_polls_never_revive() {
    let k = key(false);
    let mut state = State::new();
    let begin = |s: &mut State| s.begin(k.room.owner, &k.request("poll")).unwrap();
    for (tag, value) in [
        ("state", json!("pending")),
        ("mossnet", json!(false)),
        ("generation", json!(0)),
        ("room", json!(Uuid::new_v4().to_string())),
    ] {
        let mut result = accepted(k);
        result[tag] = value;
        let ticket = begin(&mut state);
        state.observe(ticket, &Ok(result));
        assert!(state.accepted.is_none());
    }
    let earlier = begin(&mut state);
    let newer = begin(&mut state);
    let mut next = k;
    next.room.generation = 2;
    state.observe(newer, &Ok(accepted(next)));
    state.observe(earlier, &Ok(accepted(k)));
    assert!(state.accepted == Some(next.room));
    let delayed = begin(&mut state);
    state.observe(delayed, &Ok(accepted(k)));
    let offline = begin(&mut state);
    state.observe(offline, &Err("OFFLINE".into()));
    assert!(state.accepted == Some(next.room));
    let after = begin(&mut state);
    state.begin(k.room.owner, &k.request("end"));
    state.observe(after, &Ok(accepted(next)));
    assert!(state.accepted.is_none());
    for error in ["DENIED", "EXPIRED", "CONFLICT"] {
        let ticket = begin(&mut state);
        state.observe(ticket, &Ok(accepted(next)));
        assert!(state.accepted.is_some());
        let ticket = begin(&mut state);
        state.observe(ticket, &Err(error.to_string()));
        assert!(state.accepted.is_none());
    }
}

#[test]
fn close_before_start_retires_only_the_matching_attempt() {
    let k = key(false);
    let mut state = State::new();
    state.change(Some(k.room));
    let mut other = k;
    other.room.generation += 1;
    state.close_attempt(other);
    assert!(state.retired.is_empty());
    state.close_attempt(k);
    state.close_attempt(k);
    assert!(state.retired.len() == 1 && state.retired.contains(&k.id));
    assert!(state.accepted == Some(k.room));
    for _ in 0..50 {
        state.close_attempt(Key {
            id: Uuid::new_v4(),
            room: k.room,
        });
    }
    assert_eq!(state.retired.len(), 32);
}

#[test]
fn controls_bind_identity_and_forward_only_structured_success() {
    let k = key(true);
    let req = control::account_request(k, json!({"v":1,"action":"poll"}));
    assert!(
        req["device"] == k.room.device.to_string()
            && req["staff"] == true
            && req["room"] == k.room.room.to_string()
            && req["generation"] == 1
    );
    assert_eq!(req.as_object().unwrap().len(), 5);
    for (code, status) in [
        ("INVALID", 400),
        ("EXPIRED", 401),
        ("DENIED", 403),
        ("CONFLICT", 409),
        ("BUSY", 429),
        ("OFFLINE", 0),
    ] {
        let out = control::complete(k, 3, Err(code.into()));
        assert!(out["seq"] == 3 && out["status"] == status && out.get("reply").is_none());
    }
    let rejected = control::complete(k, 4, Ok(json!({"status":503,"reply":{"ignored":true}})));
    assert!(rejected["status"] == 503 && rejected.get("reply").is_none());
    let approved = control::complete(
        k,
        5,
        Ok(json!({"status":200,"reply":{"v":1},"ignored":true})),
    );
    assert!(approved["reply"]["v"] == 1 && approved.get("ignored").is_none());
}
