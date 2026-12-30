//! Opt-in: two isolated copies of the real host with a loopback Core pair.
//! Never open a user profile or print control messages or session identifiers.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{env, path::Path, process::Stdio, time::Instant};
use tokio::{process::Command, task::JoinHandle};

fn fixture() -> (Value, String) {
    let file = env::var_os("SUPPORT_FIXTURE_INFO").expect("isolated fixture required");
    let info: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    let port = info["url"]
        .as_str()
        .and_then(|s| s.strip_prefix("http://127.0.0.1:"))
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .expect("loopback fixture only");
    (info, format!("http://127.0.0.1:{port}"))
}

fn host(dir: &Path) -> Host {
    let bin = env::var_os("MH_SUPPORT_TEST_HOST").expect("test host path");
    let profile = dir.join("profile");
    let unselected = profile.join("unselected");
    std::fs::create_dir_all(&unselected).unwrap();
    let mut cmd = Command::new(bin);
    cmd.env_clear()
        .env("SystemRoot", env::var_os("SystemRoot").unwrap())
        .env("PATH", dir)
        .env("MOSSHUB_NATIVE_READER", "1")
        .current_dir(&profile)
        .arg("--data-dir")
        .arg(&profile)
        .arg("--workspace")
        .arg(unselected)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for name in [
        "USERPROFILE",
        "HOME",
        "TEMP",
        "TMP",
        "CC_SWITCH_TEST_HOME",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "WORKBUDDY_CONFIG_DIR",
        "DSH_HOME",
        "XDG_DATA_HOME",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        cmd.env(name, dir);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Host::start(cmd.spawn().unwrap(), |_| {}, profile).unwrap()
}

fn identity(info: &Value, staff: bool) -> Key {
    let device = wire::uuid(&info[if staff { "agent" } else { "customer" }]).unwrap();
    Key {
        id: Uuid::new_v4(),
        room: Room {
            staff,
            owner: Uuid::new_v4(),
            room: wire::uuid(&info["room"]).unwrap(),
            generation: wire::generation(&info["generation"]).unwrap(),
            device,
        },
    }
}

async fn invoke(link: &Link, request: Value) -> Value {
    let (key, action) = wire::parse(link.key.room.owner, link.key.room.staff, &request).unwrap();
    assert!(key == link.key);
    let value = wire::public(link.rpc(request).await.expect("support RPC"), action);
    assert!(
        value["ok"] == true,
        "support call {:?} failed ({})",
        action,
        value["code"].as_str().unwrap_or("unknown")
    );
    value
}

async fn start(
    host: &Host,
    key: Key,
    url: String,
    http: reqwest::Client,
) -> (Arc<Link>, JoinHandle<()>) {
    let link = Link::new(key, host.support_port());
    let start = invoke(&link, key.request("start")).await;
    assert!(start["state"] == "connecting" || start["state"] == "open");
    let driver = tokio::spawn(control::run(link.clone(), move |mut request| {
        let http = http.clone();
        let url = url.clone();
        async move {
            assert!(
                request["room"] == key.room.room.to_string()
                    && request["device"] == key.room.device.to_string()
            );
            assert!(
                request["staff"] == key.room.staff && request["generation"] == key.room.generation
            );
            let body = request["network"].take();
            assert!(body["action"].is_string() && body["v"].is_u64());
            let res = http
                .post(url)
                .json(&body)
                .send()
                .await
                .map_err(|_| "OFFLINE".to_string())?;
            let status = res.status().as_u16();
            if status != 200 {
                return Ok(json!({"status":status}));
            }
            let reply: Value = res.json().await.map_err(|_| "OFFLINE".to_string())?;
            Ok(json!({"status":200,"reply":reply}))
        }
    }));
    (link, driver)
}

async fn poll(link: &Link) -> Value {
    let mut query = link.key.request("poll");
    query["waitMs"] = json!(300);
    invoke(link, query).await
}

async fn opened(link: &Link) {
    loop {
        let status = poll(link).await;
        if status["state"] == "open" {
            eprintln!(
                "native support role={} open direct={}",
                if link.key.room.staff {
                    "agent"
                } else {
                    "customer"
                },
                status["path"] == "direct"
            );
            return;
        }
        assert!(status["state"] == "connecting");
    }
}

async fn transmit(from: &Link, to: &Link, tag: u8) {
    let mut expected = Vec::new();
    for (lane, binary, size) in [
        ("chat", false, 25usize),
        ("file", true, 131072),
        ("assist", true, 113),
        ("file", true, 127000),
        ("chat", true, 431),
        ("assist", false, 9),
    ] {
        let data = (0..size)
            .map(|i| {
                if binary {
                    (i as u8).wrapping_add(tag)
                } else {
                    tag
                }
            })
            .collect::<Vec<_>>();
        expected.push(json!({"channel":lane,"binary":binary,"data":STANDARD.encode(data)}));
    }
    let mut send = from.key.request("send");
    send["frames"] = json!(&expected);
    let (submitted, received) = tokio::join!(invoke(from, send), async {
        let mut received = Vec::new();
        while received.len() < expected.len() {
            let mut v = poll(to).await;
            if let Some(frames) = v["frames"].as_array_mut() {
                received.append(frames);
            }
            assert!(v["state"] == "open");
        }
        received
    });
    assert!(submitted["state"] == "open");
    assert_eq!(received.len(), expected.len());
    // Independent lanes have no global ordering guarantee.
    for lane in ["chat", "file", "assist"] {
        assert!(expected
            .iter()
            .filter(|f| f["channel"] == lane)
            .eq(received.iter().filter(|f| f["channel"] == lane)));
    }
}

async fn exchange(info: &Value, endpoint: &str, http: &reqwest::Client) {
    let tmp = tempfile::tempdir().unwrap();
    let customer = host(&tmp.path().join("a"));
    let agent = host(&tmp.path().join("b"));
    let c = identity(info, false);
    let a = identity(info, true);
    let begin = Instant::now();
    let ((left, ld), (right, rd)) = tokio::join!(
        start(&customer, c, format!("{endpoint}/customer"), http.clone()),
        start(&agent, a, format!("{endpoint}/agent"), http.clone())
    );
    tokio::join!(opened(&left), opened(&right));
    eprintln!(
        "native support both open after_ms={}",
        begin.elapsed().as_millis()
    );
    tokio::join!(transmit(&left, &right, 65), transmit(&right, &left, 82));
    let mut batch = c.request("send");
    batch["frames"] = json!((0..3)
        .map(|i| json!({"channel":"file","binary":true,"data":STANDARD.encode(vec![i;131072])}))
        .collect::<Vec<_>>());
    invoke(&left, batch.clone()).await;
    let mut count = 0;
    while count < 3 {
        let packet = poll(&right).await;
        if let Some(frames) = packet["frames"].as_array() {
            for f in frames {
                assert!(*f == batch["frames"][count]);
                count += 1;
            }
        }
    }
    assert_eq!(count, 3);
    eprintln!(
        "native support full duplex verified frames=15 lanes=3 max_batch_bytes=393216 after_ms={}",
        begin.elapsed().as_millis()
    );
    let mut stale = c;
    stale.id = Uuid::new_v4();
    assert!(left.rpc(stale.request("close")).await.unwrap()["ok"] == true);
    assert!(poll(&left).await["state"] == "open");
    let mut waiting = c.request("poll");
    waiting["waitMs"] = json!(1000);
    let (result, ()) = tokio::join!(left.rpc(waiting), async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        left.stop();
        left.stop();
    });
    assert!(result.is_err());
    right.stop();
    ld.await.unwrap();
    rd.await.unwrap();
    for h in [&customer, &agent] {
        let rx = h.submit("chat.capabilities", json!({})).unwrap();
        let caps = process::receive(rx).await.unwrap();
        assert!(caps["methods"].is_array());
    }
    tokio::join!(customer.shutdown(), agent.shutdown());
    assert!(left
        .port
        .submit(c.request("next"))
        .is_err_and(|e| e.code == "disconnected"));
    eprintln!("native support stale_close=ignored pending_poll=cancelled chat_hosts_survived=2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires two isolated host profiles and a TestSupportNativeBridge loopback"]
async fn two_hosts_real_control() {
    let (info, url) = fixture();
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(18))
        .build()
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(75), exchange(&info, &url, &http)).await;
    let _ = http.post(format!("{url}/done")).send().await;
    result.expect("isolated support link timed out");
}
