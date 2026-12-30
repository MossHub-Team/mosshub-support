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
    let negotiate = matches!(
        request.action.as_str(),
        "poll" | "invite" | "accept" | "restart"
    );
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
    if request.device.len() != 36
        || request.room.len() != 36
        || request.generation == 0
        || !request.network["action"].is_string()
        || !request.network["v"].is_u64()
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
        serde_json::from_slice::<Value>(&response_bytes(response).await?).map_err(|_| "OFFLINE")?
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
