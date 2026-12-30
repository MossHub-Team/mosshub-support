//! Staff-side MCP adapter for application and customer-authorized desktop tools.
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::{RequestContext, RoleServer},
    ErrorData, ServerHandler,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

pub mod codex;
pub mod native;

#[cfg(test)]
mod tests;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Linen,
    Light,
    Dark,
    System,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Target {
    CodexCli,
    CodexDesktop,
    ClaudeCli,
    ClaudeDesktop,
    Opencode,
    Dsh,
    Workbuddy,
}
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Page {
    Clients,
    Settings,
    Support,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub enum Action {
    Desktop {
        value: DesktopRequest,
    },
    Inspect {},
    Refresh {},
    Theme {
        value: Theme,
    },
    Sound {
        value: bool,
    },
    Undo {},
    Clients {},
    Client {
        value: Target,
    },
    Health {},
    Link {},
    Navigate {
        value: Page,
    },
    #[serde(rename = "staff_ssh")]
    StaffSsh {},
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum DesktopRequest {
    Call {
        name: String,
        arguments: serde_json::Map<String, Value>,
    },
}
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopTool {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub input_schema: serde_json::Map<String, Value>,
}
pub fn valid_desktop_tools(tools: &[DesktopTool]) -> bool {
    tools.len() <= 256
        && tools.iter().all(|tool| {
            !tool.name.is_empty()
                && tool.name.len() <= 128
                && tool
                    .name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                && tool.input_schema.get("type").and_then(Value::as_str) == Some("object")
        })
        && tools
            .iter()
            .map(|t| &t.name)
            .collect::<std::collections::HashSet<_>>()
            .len()
            == tools.len()
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: String,
    ready: u8,
    missing: u8,
    repair: u8,
    unavailable: u8,
    checking: bool,
    theme: Theme,
    sound: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Report {
    ok: bool,
    data: Snapshot,
    undoable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    detail: Option<Detail>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ClientRow {
    id: Target,
    state: String,
    version: String,
    available: String,
    check: String,
    task: String,
}
#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Detail {
    Clients {
        rows: Vec<ClientRow>,
    },
    Health {
        engine: String,
        release: bool,
        account: bool,
        deployment: bool,
        mcp: bool,
    },
    Link {
        rtt: i32,
        bandwidth: i32,
        queued: i32,
    },
}
fn version(s: &str) -> bool {
    s == "-"
        || ((2..=4).contains(&s.split('.').count())
            && s.split('.')
                .all(|v| !v.is_empty() && v.len() <= 5 && v.bytes().all(|c| c.is_ascii_digit())))
}
impl Detail {
    fn valid(&self) -> bool {
        match self {
            Self::Clients { rows } => {
                (1..=7).contains(&rows.len())
                    && rows.iter().all(|row| {
                        version(&row.version)
                            && version(&row.available)
                            && matches!(
                                row.state.as_str(),
                                "ready" | "missing" | "repair" | "unavailable"
                            )
                            && matches!(
                                row.check.as_str(),
                                "pending" | "failed" | "complete" | "unknown"
                            )
                            && matches!(
                                row.task.as_str(),
                                "idle"
                                    | "active"
                                    | "failed"
                                    | "interrupted"
                                    | "in_use"
                                    | "needs_recheck"
                            )
                    })
            }
            Self::Health { engine, .. } => matches!(
                engine.as_str(),
                "pwsh7" | "pwsh6" | "windows" | "cmd" | "native"
            ),
            Self::Link {
                rtt,
                bandwidth,
                queued,
            } => *rtt >= -1 && *bandwidth >= -1 && *queued >= -1,
        }
    }
}

// Reconstruct the result before releasing it to the model. Raw client JSON
// and errors (including paths and diagnostics) cannot become model context.
fn sanitize(raw: Value) -> Option<Value> {
    let report: Report = serde_json::from_value(raw).ok()?;
    if report.detail.as_ref().is_some_and(|d| !d.valid()) {
        return None;
    }
    let d = &report.data;
    let v = &d.version;
    let numeric = v.split('.').count() == 3
        && v.split('.')
            .all(|n| !n.is_empty() && n.len() <= 5 && n.bytes().all(|b| b.is_ascii_digit()));
    if !report.ok
        || !(v == "-" || numeric)
        || [d.ready, d.missing, d.repair, d.unavailable]
            .iter()
            .any(|n| *n > 100)
    {
        return None;
    }
    serde_json::to_value(report).ok()
}

pub struct Exchange {
    pub action: Action,
    pub reply: oneshot::Sender<Value>,
}

#[derive(Clone)]
pub(crate) struct Tools(pub mpsc::Sender<Exchange>, pub Vec<DesktopTool>);

fn descriptors() -> Vec<Tool> {
    [
        ("mosshub_inspect", "读取 MossHub 版本、客户端检测计数、外观和提示音状态", None),
        ("mosshub_staff_ssh","仅当客服明确要求下载或准备 SSH 客户端时，在客服机准备经校验的 Windows x64 便携 OpenSSH 客户端包。不会运行程序、建立连接或更改客户机",None),
        ("mosshub_clients","获取受支持客户端的版本、可用更新及安装任务状态",None),
        ("mosshub_client","单独复检指定客户端的当前安装状态和版本",Some(json!({"type":"string","enum":["codex-cli","codex-desktop","claude-cli","claude-desktop","opencode","dsh","workbuddy"]}))),
        ("mosshub_health","自检 MossHub 发行清单和账户、部署、MCP 组件是否存在，返回可用检查方式。不能推断签名是否有效",None),
        ("mosshub_link","本次直连往返延迟（毫秒）、估计上行带宽（千比特每秒）与聊天通道积压（字节）。-1 表示暂无数据",None),
        ("mosshub_navigate","按客服明确要求引导客户查看应用内页面",Some(json!({"type":"string","enum":["clients","settings","support"]}))),
        ("mosshub_refresh", "重新检测受支持客户端并返回计数，不安装或更新软件", None),
        ("mosshub_theme", "按客服明确要求切换 MossHub 外观，可撤销", Some(json!({"type":"string","enum":["light","dark","linen","system"]}))),
        ("mosshub_sound", "按客服明确要求设置 MossHub 任务提示音，可撤销", Some(json!({"type":"boolean"}))),
        ("mosshub_undo", "应客服要求撤销本次支持最后一次外观或提示音调整", None),
    ].into_iter().map(|(name, description, value)| {
        let schema = match value {
            None => json!({"type":"object","properties":{},"required":[],"additionalProperties":false}),
            Some(ty) => json!({"type":"object","properties":{"value":ty},"required":["value"],"additionalProperties":false}),
        };
        Tool::new(name,description,schema.as_object().unwrap().clone())
    }).collect()
}

fn parse(request: CallToolRequestParams) -> Option<Action> {
    let op = request.name.strip_prefix("mosshub_")?;
    if op == "desktop" {
        return None;
    }
    let mut args = request.arguments.unwrap_or_default();
    if args.insert("op".into(), json!(op)).is_some() {
        return None;
    }
    serde_json::from_value(Value::Object(args)).ok()
}

impl ServerHandler for Tools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut tools = descriptors();
        tools.extend(self.1.iter().map(|tool| {
            Tool::new(
                format!("desktop_{}", tool.name),
                format!("在已授权客户机上执行。{}", tool.description),
                tool.input_schema.clone(),
            )
        }));
        Ok(ListToolsResult::with_all_items(tools))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let action = if let Some(name) = request.name.strip_prefix("desktop_") {
            if !self.1.iter().any(|tool| tool.name == name) {
                return Err(ErrorData::invalid_params("Unknown customer tool", None));
            }
            Action::Desktop {
                value: DesktopRequest::Call {
                    name: name.to_owned(),
                    arguments: request.arguments.unwrap_or_default(),
                },
            }
        } else {
            parse(request).ok_or_else(|| ErrorData::invalid_params("Unsupported action", None))?
        };
        let desktop = matches!(action, Action::Desktop { .. });
        let package = matches!(action, Action::StaffSsh {});
        let diagnostic = matches!(
            action,
            Action::Inspect {}
                | Action::Refresh {}
                | Action::Clients {}
                | Action::Client { .. }
                | Action::Health {}
                | Action::Link {}
        );
        let (reply, rx) = oneshot::channel();
        let unavailable = || ErrorData::internal_error("No verified result", None);
        self.0
            .send(Exchange { action, reply })
            .await
            .map_err(|_| unavailable())?;
        let response = rx.await.map_err(|_| unavailable())?;
        if desktop {
            if response["ok"] != true {
                // An absent execution receipt stops the turn, preserving unknown outcomes.
                return Err(unavailable());
            }
            let result: CallToolResult =
                serde_json::from_value(response["desktop"]["result"].clone())
                    .map_err(|_| unavailable())?;
            return Ok(result.into());
        }
        // Let the agent select a different diagnostic when one probe is
        // unavailable. A lost mutation receipt never becomes a retry hint.
        if diagnostic
            && (response == json!({"ok":false,"error":"failed"})
                || response == json!({"ok":false,"error":"busy"}))
        {
            return Ok(CallToolResult::structured_error(response).into());
        }
        let value = if package {
            if response != true {
                return Err(unavailable());
            }
            json!({"prepared":true,"location":"staff","format":"zip","connected":false})
        } else {
            sanitize(response).ok_or_else(unavailable)?
        };
        Ok(CallToolResult::structured(value).into())
    }
}
pub mod portable;
