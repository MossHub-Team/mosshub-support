use super::{profile, route, stored_session, COOKIE, ORIGIN};
use reqwest::header;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Read;

const MAX_REPLY: usize = 128 * 1024;

fn expand(body: &[u8]) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(body)
        .take((MAX_REPLY + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "支持服务响应不完整")?;
    if bytes.len() > MAX_REPLY {
        return Err("支持服务响应过大".into());
    }
    Ok(bytes)
}

pub(super) async fn response_bytes(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let gzip = match response
        .headers()
        .get(header::CONTENT_ENCODING)
        .map(|v| v.as_bytes())
    {
        None | Some(b"identity") => false,
        Some(b"gzip") => true,
        _ => return Err("支持服务响应格式不可用".into()),
    };
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "网络连接中断")? {
        if body.len() + chunk.len() > MAX_REPLY {
            return Err("支持服务响应过大".into());
        }
        body.extend_from_slice(&chunk);
    }
    if gzip {
        expand(&body)
    } else {
        Ok(body)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    action: String,
    device: String,
    staff: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    room: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    email: String,
    #[serde(default)]
    generation: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    sdp: String,
    #[serde(default, skip_serializing)]
    connected: bool,
}

// Only the signed native account worker advertises the transport. The webview
// cannot choose the network capability or issue an SDK control request.
fn command(user_id: String, request: Request) -> Result<(Value, bool), String> {
    if !matches!(
        request.action.as_str(),
        "poll" | "invite" | "accept" | "end" | "offer" | "answer" | "restart" | "logs"
    ) || (request.action == "invite" && !request.staff)
        || (request.action == "accept" && request.staff)
        || request.device.len() != 36
        || request.room.len() > 36
        || request.email.len() > 254
        || request.sdp.len() > 32768
    {
        return Err("INVALID".into());
    }
    let connected = request.action == "poll" && request.connected && request.generation > 0;
    let negotiate = matches!(request.action.as_str(), "poll" | "invite" | "accept" | "restart");
    let mut data = serde_json::to_value(request).map_err(|_| "INVALID")?;
    data["user"] = Value::String(user_id);
    if negotiate {
        data["supportVersion"] = Value::from(1);
    }
    Ok((data, connected))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Network {
    device: String,
    staff: bool,
    room: String,
    generation: u32,
    network: Value,
}

fn control(user_id: String, request: Network) -> Result<Value, String> {
    if request.device.len() != 36 || request.room.len() != 36 || request.generation == 0
        || !request.network["action"].is_string() || !request.network["v"].is_u64()
    {
        return Err("INVALID".into());
    }
    let mut data = serde_json::to_value(request).map_err(|_| "INVALID")?;
    data["user"] = Value::String(user_id);
    data["action"] = Value::from("network");
    data["supportVersion"] = Value::from(1);
    Ok(data)
}

async fn post(data: Value, connected: bool) -> Result<(u16, Value), String> {
    let token = stored_session()?.ok_or("EXPIRED")?;
    let response = route::send("support", |client| {
        let builder = client
            .post(format!("{ORIGIN}/v1/me/support"))
            .header(header::ORIGIN, ORIGIN)
            .header(header::ACCEPT_ENCODING, "gzip")
            .header(header::COOKIE, format!("{COOKIE}={token}"))
            .json(&data);
        if connected {
            builder.header("X-MossHub-Connected", "1")
        } else {
            builder
        }
    })
    .await
    .map_err(|_| "OFFLINE")?;
    let status = response.status().as_u16();
    profile::current(&token).map_err(|_| "EXPIRED")?;
    let value = if status == 200 {
        response.json::<Value>().await.map_err(|_| "OFFLINE")?
    } else {
        Value::Null
    };
    profile::current(&token).map_err(|_| "EXPIRED")?;
    Ok((status, value))
}

pub async fn execute(user_id: String, request: Request) -> Result<Value, String> {
    let (data, connected) = command(user_id, request)?;
    let (status, value) = post(data, connected).await?;
    match status {
        200 => Ok(value),
        400 => Err("INVALID".into()),
        401 => Err("EXPIRED".into()),
        403 => Err("DENIED".into()),
        409 => Err("CONFLICT".into()),
        429 => Err("BUSY".into()),
        _ => Err("OFFLINE".into()),
    }
}

pub async fn network(user_id: String, request: Network) -> Result<Value, String> {
    let (status, reply) = post(control(user_id, request)?, false).await?;
    // Return the actual status even on non-JSON errors. Only control.Reply
    // travels to the local SDK. No HTTP headers or raw failure bodies do.
    if status == 200 {
        if !reply.is_object() {
            return Err("OFFLINE".into());
        }
        Ok(serde_json::json!({"status":status,"reply":reply}))
    } else {
        Ok(serde_json::json!({"status":status}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_capability_preserves_heartbeat_and_old_signaling() {
        let device = "10000000-0000-4000-8000-000000000001";
        for action in ["poll", "invite", "accept", "restart", "offer", "answer", "logs", "end"] {
            let request = serde_json::from_value(json!({
                "action":action, "device":device, "staff":action=="invite",
                "generation":2, "connected":true, "sdp":if action=="offer" {"sdp"} else {""}
            })).unwrap();
            let (v, connected) = command("user".into(), request).unwrap();
            assert_eq!(connected, action == "poll");
            assert!(v.get("connected").is_none());
            assert_eq!(v["supportVersion"] == 1, matches!(action, "invite" | "accept" | "poll" | "restart"));
            if action == "offer" { assert_eq!(v["sdp"], "sdp"); }
        }
    }

    #[test]
    fn only_internal_control_can_use_network() {
        let mut v = json!({"device":"10000000-0000-4000-8000-000000000001","staff":false,
            "room":"20000000-0000-4000-8000-000000000002","generation":2,
            "network":{"v":1,"action":"poll","after":9}});
        let out = control("owner".into(), serde_json::from_value(v.clone()).unwrap()).unwrap();
        assert_eq!(out["network"], v["network"]);
        assert_eq!(out["supportVersion"], 1);
        assert_eq!(out["user"], "owner");
        assert_eq!(out["action"], "network");
        assert!(serde_json::from_value::<Request>(out).is_err());
        v["action"] = json!("network");
        assert!(serde_json::from_value::<Request>(v.clone()).is_err());
        v.as_object_mut().unwrap().remove("network");
        assert_eq!(command("owner".into(), serde_json::from_value(v).unwrap()).unwrap_err(), "INVALID");
    }
    use std::io::Write;

    #[test]
    fn support_gzip_checks_size_and_integrity() {
        let zip = |size| {
            let mut encoder =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            encoder.write_all(&vec![b'x'; size]).unwrap();
            encoder.finish().unwrap()
        };
        let mut valid = zip(MAX_REPLY);
        assert_eq!(expand(&valid).unwrap().len(), MAX_REPLY);
        valid.pop();
        assert!(expand(&valid).is_err());
        assert!(expand(&zip(MAX_REPLY + 1)).is_err());
    }

    #[tokio::test]
    async fn fixed_origin_retries_preserve_prefix_after_416_and_truncated_full_response() {
        use std::{io::{Read, Write}, sync::{Arc, Mutex}, time::Duration};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let observed = requests.clone();
        let server = std::thread::spawn(move || {
            for attempt in 0..4 {
                let (mut socket, _) = listener.accept().unwrap();
                let mut bytes = [0u8; 4096];
                let count = socket.read(&mut bytes).unwrap();
                observed.lock().unwrap().push(String::from_utf8_lossy(&bytes[..count]).to_ascii_lowercase());
                let reply: &[u8] = match attempt {
                    0 => b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nConnection: close\r\n\r\nabcd",
                    1 => b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    2 => b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nxy",
                    _ => b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/10\r\nContent-Length: 6\r\nConnection: close\r\n\r\nefghij",
                };
                socket.write_all(reply).unwrap();
            }
        });
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("active"), b"").unwrap();
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build().unwrap();
        super::download_support_body(&client, &format!("http://{address}/fixed"), "fixture=only", dir.path(), 10).await.unwrap();
        server.join().unwrap();
        assert_eq!(std::fs::read(dir.path().join("package.zip")).unwrap(), b"abcdefghij");
        let req = requests.lock().unwrap();
        assert!(req[1].contains("range: bytes=4-"));
        assert!(!req[2].contains("range:"));
        assert!(req[3].contains("range: bytes=4-"));
        assert!(req[1].contains("if-range: wed, 21 oct 2015 07:28:00 gmt"));
        assert!(req[3].contains("if-range: wed, 21 oct 2015 07:28:00 gmt"));
        assert!(req.iter().all(|request| request.contains("cookie: fixture=only")));
    }
}

// Only the signed host can initiate this fixed-origin, staff-authorized download.
// The renderer never receives session data or a writable destination.
fn support_range_matches(value: Option<&header::HeaderValue>, start: u64, size: u64) -> bool {
    value.and_then(|value| value.to_str().ok())
        == Some(format!("bytes {start}-{}/{}", size - 1, size).as_str())
}

async fn download_support_body(
    client: &reqwest::Client, url: &str, cookie: &str, dir: &std::path::Path, size: u64,
) -> Result<(), String> {
    use std::io::Write;
    let dest = dir.join("package.zip");
    std::fs::OpenOptions::new().write(true).create_new(true).open(&dest)
        .map_err(|_| "无法创建更新文件")?;
    let mut written = 0u64;
    let mut validator: Option<header::HeaderValue> = None;
    let mut clean = false;
    let mut last_error = "下载中断".to_owned();
    for _ in 0..4 {
        if !dir.join("active").is_file() { return Err("下载已取消".into()); }
        let start = if clean { 0 } else { written };
        let mut request = client.get(url).header(header::ORIGIN, ORIGIN).header(header::COOKIE, cookie);
        if start > 0 {
            request = request.header(header::RANGE, format!("bytes={start}-"));
            if let Some(value) = &validator { request = request.header(header::IF_RANGE, value.clone()); }
        }
        let proxy = reqwest::Url::parse(url).ok().map(|u| mosshub_network_policy::uses_system_proxy(&u));
        let mut response = match mosshub_worker_runtime::diagnostics::send_routed(
            "support_upgrade", request, false, proxy,
        ).await {
            Ok(response) => response,
            Err(_) => { last_error = "下载中断".into(); continue; }
        };
        match response.status().as_u16() {
            401 => return Err("SUPPORT_SESSION_EXPIRED".into()),
            403 => return Err("SUPPORT_DOWNLOAD_DENIED".into()),
            416 if start > 0 => { clean = true; continue; }
            _ => {}
        }
        let partial = start > 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT
            && support_range_matches(response.headers().get(header::CONTENT_RANGE), start, size)
            && response.content_length().is_none_or(|length| length == size - start);
        let whole = response.status() == reqwest::StatusCode::OK
            && response.content_length().is_none_or(|length| length == size);
        if !partial && !whole {
            if start > 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT { clean = true; }
            last_error = "客服版更新包不可用".into();
            continue;
        }
        if whole && written == 0 {
            validator = response.headers().get(header::ETAG)
                .filter(|value| !value.as_bytes().starts_with(b"W/"))
                .or_else(|| response.headers().get(header::LAST_MODIFIED)).cloned();
        }
        // A full response after a partial transfer is written separately. The
        // existing resumable prefix survives if that replacement is interrupted.
        let replace = whole && written > 0;
        let mut scratch = if replace { Some(tempfile::NamedTempFile::new_in(dir).map_err(|_| "无法创建更新文件")?) } else { None };
        let mut output = if let Some(file) = &scratch {
            file.reopen().map_err(|_| "无法写入更新文件")?
        } else {
            std::fs::OpenOptions::new().write(true).append(partial).truncate(!partial).open(&dest)
                .map_err(|_| "无法写入更新文件")?
        };
        let mut received = if partial { start } else { 0 };
        let mut failed = false;
        loop {
            let block = match response.chunk().await {
                Ok(Some(block)) => block,
                Ok(None) => break,
                Err(_) => { failed = true; break; }
            };
            if !dir.join("active").is_file() { return Err("下载已取消".into()); }
            received = received.checked_add(block.len() as u64).ok_or("下载不完整")?;
            if received > size { failed = true; break; }
            output.write_all(&block).map_err(|_| "无法写入更新文件")?;
            if !replace { written = received; }
        }
        output.flush().map_err(|_| "无法写入更新文件")?;
        drop(output);
        if !failed && received == size {
            if let Some(file) = scratch.take() { file.persist(&dest).map_err(|_| "无法保存更新文件")?; }
            return Ok(());
        }
        last_error = "下载不完整".into();
        // A failed clean replacement does not destroy the old prefix.
        clean = false;
    }
    Err(last_error)
}

pub async fn download_update(ticket: String, size: u64) -> Result<Value, String> {
    use std::time::Duration;
    if ticket.len() != 32 || !ticket.bytes().all(|b| b.is_ascii_alphanumeric())
        || !(1..=256*1024*1024).contains(&size) { return Err("INVALID".into()); }
    let dir = std::env::temp_dir().join(format!("MossHubSupport-{ticket}"));
    let token = stored_session()?.ok_or("SUPPORT_SIGN_IN")?;
    let client = reqwest::Client::builder()
        .https_only(true).redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(900)).build().map_err(|_| "OFFLINE")?;
    download_support_body(&client, &format!("{ORIGIN}/auth-bff/v1/admin/support/download"),
        &format!("{COOKIE}={token}"), &dir, size).await?;
    profile::current(&token).map_err(|_| "SUPPORT_ACCOUNT_CHANGED")?;
    Ok(Value::Bool(true))
}
