//! Native Codex reads short-lived support state and forwards authorized
//! customer-tool calls through a bounded local mailbox to the staff UI.
mod install;
#[cfg(test)]
mod tests;
use crate::{sanitize, Snapshot};
pub use install::{configure, Mode, MCP_FLAG};
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
    },
    service::{RequestContext, RoleServer},
    ErrorData, ServerHandler, ServiceExt,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const FILE: &str = "active-summary.json";
const MAX_AGE: u64 = 15_000;
const MAX_CALL_BYTES: usize = 16 * 1024 * 1024;
const WAIT: Duration = Duration::from_secs(180);
static NEXT_CALL: AtomicU64 = AtomicU64::new(0);
type Result<T> = std::result::Result<T, &'static str>;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or("STORAGE")?;
    fs::create_dir_all(dir).map_err(|_| "STORAGE")?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "STORAGE")?;
    temp.write_all(data).map_err(|_| "STORAGE")?;
    temp.persist(path).map_err(|_| "STORAGE")?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Link {
    rtt: i32,
    bandwidth: i32,
    queued: i32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    link: Option<Link>,
    app: Option<Snapshot>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTool {
    name: String,
    description: String,
    input_schema: serde_json::Map<String, Value>,
    annotations: Option<ToolAnnotations>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Map<String, Value>,
}

pub fn take_desktop_call(dir: &Path) -> Result<Option<DesktopCall>> {
    let requests = dir.join("requests");
    let entries = match fs::read_dir(&requests) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("STORAGE"),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "STORAGE")?;
        let source = entry.path();
        if source.extension().and_then(|extension| extension.to_str()) != Some("request")
            || entry.file_type().map_err(|_| "STORAGE")?.is_symlink()
        {
            continue;
        }
        let destination = source.with_extension("claimed");
        if fs::rename(&source, &destination).is_err() {
            continue;
        }
        let call = fs::read(&destination)
            .map_err(|_| "STORAGE")
            .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|_| "STORAGE"));
        let _ = fs::remove_file(destination);
        return call.map(Some);
    }
    Ok(None)
}

pub fn complete_desktop_call(dir: &Path, id: &str, result: Value) -> Result<()> {
    if !valid_call_id(id) || result.to_string().len() > MAX_CALL_BYTES {
        return Err("SESSION");
    }
    let requests = dir.join("requests");
    let path = requests.join(format!("{id}.response"));
    let bytes = serde_json::to_vec(&result).map_err(|_| "SESSION")?;
    atomic_write(&path, &bytes)
}

fn valid_call_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}
impl Sample {
    fn valid(&self) -> bool {
        self.link
            .as_ref()
            .is_none_or(|l| l.rtt >= -1 && l.bandwidth >= -1 && l.queued >= -1)
            && self
                .app
                .as_ref()
                .is_none_or(|s| sanitize(json!({"ok":true,"data":s,"undoable":false})).is_some())
    }
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    sampled: u64,
    ttl: u64,
    sample: Sample,
}
pub fn clear(dir: &Path) {
    let _ = fs::remove_file(dir.join(FILE));
    let requests = dir.join("requests");
    if let Ok(entries) = fs::read_dir(requests) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}
pub fn publish(dir: &Path, sample: Sample, remaining: Duration) -> Result<()> {
    let ttl = remaining.as_millis().min(u128::from(MAX_AGE)) as u64;
    if ttl == 0 || !sample.valid() {
        return Err("SESSION");
    }
    let bytes = serde_json::to_vec(&Stored {
        sampled: now(),
        ttl,
        sample,
    })
    .map_err(|_| "SESSION")?;
    atomic_write(&dir.join(FILE), &bytes)
}
fn read(dir: &Path) -> Option<Stored> {
    let mut data = Vec::new();
    fs::File::open(dir.join(FILE))
        .ok()?
        .take(4097)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > 4096 {
        return None;
    }
    let s: Stored = serde_json::from_slice(&data).ok()?;
    (s.ttl <= MAX_AGE && now().checked_sub(s.sampled)? < s.ttl && s.sample.valid()).then_some(s)
}

struct StatusService {
    dir: PathBuf,
    tools: Vec<DesktopTool>,
}
fn tool_descriptors(tools: &[DesktopTool]) -> Vec<Tool> {
    let schema = json!({
        "type":"object",
        "properties":{},
        "additionalProperties":false
    });
    let mut items: Vec<Tool> = [
        (
            "support_status",
            "只读查看 MossHub 客服端当前支持会话及直连质量。unavailable 表示没有有效的本次会话数据。",
        ),
        (
            "support_diagnostics",
            "读取客服端本次会话已获取的最近一次应用检测摘要，null 表示尚未获取。",
        ),
    ]
    .into_iter()
    .map(|(name, description)| {
        Tool::new(name, description, schema.as_object().unwrap().clone())
    })
    .collect();
    items.extend(tools.iter().map(|tool| {
        let descriptor = Tool::new(
            format!("desktop_{}", tool.name),
            format!("在客户明确接受本次远程支持后执行。{}", tool.description),
            tool.input_schema.clone(),
        );
        match &tool.annotations {
            Some(annotations) => descriptor.with_annotations(annotations.clone()),
            None => descriptor,
        }
    }));
    items
}

impl StatusService {
    fn query(&self, request: CallToolRequestParams) -> std::result::Result<Value, ErrorData> {
        let name = request.name.as_ref();
        if !matches!(name, "support_status" | "support_diagnostics")
            || request.arguments.is_some_and(|a| !a.is_empty())
        {
            return Err(ErrorData::invalid_params(
                "仅可读取会话状态与诊断摘要，无需参数",
                None,
            ));
        }
        let Some(s) = read(&self.dir) else {
            return Ok(json!({"state":"unavailable"}));
        };
        if name == "support_status" {
            let value = |n: i32| (n >= 0).then_some(n);
            let link=s.sample.link.map(|l| json!({"roundTripMs":value(l.rtt),"staffUploadKbps":value(l.bandwidth),"queuedBytes":value(l.queued)}));
            Ok(json!({"state":"connected","sampleTimeMs":s.sampled,"link":link}))
        } else {
            Ok(json!({"state":"connected","sampleTimeMs":s.sampled,"lastAppSummary":s.sample.app}))
        }
    }

    async fn call_desktop(
        &self,
        name: &str,
        arguments: serde_json::Map<String, Value>,
    ) -> std::result::Result<CallToolResult, ErrorData> {
        if !self.tools.iter().any(|tool| tool.name == name) {
            return Err(ErrorData::invalid_params("未知客户机工具", None));
        }
        if read(&self.dir).is_none() {
            return Err(ErrorData::internal_error(
                "当前没有有效的客户支持连接",
                None,
            ));
        }
        let id = format!(
            "{}-{}-{}",
            std::process::id(),
            now(),
            NEXT_CALL.fetch_add(1, Ordering::Relaxed)
        );
        let requests = self.dir.join("requests");
        fs::create_dir_all(&requests)
            .map_err(|_| ErrorData::internal_error("本地请求队列不可用", None))?;
        let request = DesktopCall {
            id: id.clone(),
            name: name.into(),
            arguments,
        };
        let bytes = serde_json::to_vec(&request)
            .map_err(|_| ErrorData::internal_error("客户机工具参数无效", None))?;
        if bytes.len() > MAX_CALL_BYTES {
            return Err(ErrorData::invalid_params("客户机工具参数超过 16 MiB", None));
        }
        atomic_write(&requests.join(format!("{id}.request")), &bytes)
            .map_err(|_| ErrorData::internal_error("无法排入客户机工具请求", None))?;
        let response_path = requests.join(format!("{id}.response"));
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            if read(&self.dir).is_none() {
                let _ = fs::remove_file(requests.join(format!("{id}.request")));
                let _ = fs::remove_file(&response_path);
                return Err(ErrorData::internal_error("客户支持连接已结束", None));
            }
            if let Ok(metadata) = tokio::fs::metadata(&response_path).await {
                if metadata.len() as usize > MAX_CALL_BYTES {
                    let _ = tokio::fs::remove_file(&response_path).await;
                    return Err(ErrorData::internal_error("客户机工具回执超过 16 MiB", None));
                }
                let bytes = tokio::fs::read(&response_path)
                    .await
                    .map_err(|_| ErrorData::internal_error("无法读取客户机工具回执", None))?;
                let _ = tokio::fs::remove_file(&response_path).await;
                let value: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| ErrorData::internal_error("客户机工具回执无效", None))?;
                if value["ok"] != true {
                    return Err(ErrorData::internal_error("客户机工具调用失败", None));
                }
                let result: CallToolResult =
                    serde_json::from_value(value["desktop"]["result"].clone())
                        .map_err(|_| ErrorData::internal_error("客户机工具结果格式无效", None))?;
                return Ok(result);
            }
            if tokio::time::timeout_at(deadline, tokio::time::sleep(Duration::from_millis(80)))
                .await
                .is_err()
            {
                let _ = fs::remove_file(requests.join(format!("{id}.request")));
                return Err(ErrorData::internal_error(
                    "客户机工具等待超时，请先检查操作状态",
                    None,
                ));
            }
        }
    }
}
impl ServerHandler for StatusService {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(tool_descriptors(
            &self.tools,
        )))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<CallToolResponse, ErrorData> {
        if let Some(name) = request.name.strip_prefix("desktop_") {
            let arguments = request.arguments.unwrap_or_default();
            let result = self.call_desktop(name, arguments).await?;
            return Ok(result.into());
        }
        Ok(CallToolResult::structured(self.query(request)?).into())
    }
}

pub fn stdio(dir: PathBuf, tools_path: &Path) -> Result<()> {
    let file = fs::File::open(tools_path).map_err(|_| "STORAGE")?;
    let mut bytes = Vec::new();
    file.take(1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|_| "STORAGE")?;
    let tools: Vec<DesktopTool> = serde_json::from_slice(&bytes).map_err(|_| "STORAGE")?;
    let unique_names = tools
        .iter()
        .map(|tool| &tool.name)
        .collect::<std::collections::HashSet<_>>();
    if tools.len() != 25
        || unique_names.len() != tools.len()
        || tools.iter().any(|tool| {
            tool.name.is_empty()
                || !tool
                    .name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
                || tool.input_schema.get("type").and_then(Value::as_str) != Some("object")
        })
    {
        return Err("STORAGE");
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "IO")?
        .block_on(async {
            StatusService { dir, tools }
                .serve((tokio::io::stdin(), tokio::io::stdout()))
                .await
                .map_err(|_| "IO")?
                .waiting()
                .await
                .map_err(|_| "IO")?;
            Ok(())
        })
}
