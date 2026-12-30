use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use rmcp::{
    model::CallToolRequestParams, service::RunningService, transport::async_rw::AsyncRwTransport,
    RoleClient, ServiceExt,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    List,
    Call {
        name: String,
        arguments: Map<String, Value>,
    },
}

struct Process(Option<Box<dyn ChildWrapper>>);
impl Drop for Process {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.start_kill();
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

// Node's entry-point resolver rejects Win32 verbatim paths returned by canonicalize.
fn node_path(path: &Path) -> std::path::PathBuf {
    #[cfg(windows)]
    if let Some(text) = path.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", unc).into();
        }
        if let Some(regular) = text.strip_prefix(r"\\?\") {
            return regular.into();
        }
    }
    path.to_owned()
}

pub struct Desktop {
    client: RunningService<RoleClient, ()>,
    tools: Vec<Value>,
    _process: Process,
    _profile: tempfile::TempDir,
}
impl Desktop {
    pub async fn start(
        node: &Path,
        upstream: &Path,
        launcher: &Path,
        cwd: &Path,
    ) -> Result<Self, &'static str> {
        if !node.is_file() || !upstream.join("dist/server.js").is_file() || !launcher.is_file() {
            return Err("runtime");
        }
        let profile = tempfile::Builder::new()
            .prefix("mosshub-desktop-")
            .tempdir()
            .map_err(|_| "runtime")?;
        let mut command = Command::new(node);
        command
            .arg(node_path(launcher))
            .arg(node_path(upstream))
            .arg(profile.path())
            .current_dir(cwd)
            .env("UV_THREADPOOL_SIZE", "16")
            .env("DESKTOP_COMMANDER_DISABLE_TELEMETRY", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut wrapped = CommandWrap::from(command);
        wrapped.wrap(KillOnDrop);
        #[cfg(windows)]
        {
            let mut flags = process_wrap::tokio::CreationFlags(Default::default());
            flags.0 .0 = 0x08000000;
            wrapped.wrap(flags).wrap(process_wrap::tokio::JobObject);
        }
        #[cfg(unix)]
        wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
        let mut process = Process(Some(wrapped.spawn().map_err(|_| "runtime")?));
        let child = process.0.as_mut().ok_or("runtime")?;
        let stdout = child.stdout().take().ok_or("runtime")?;
        let stdin = child.stdin().take().ok_or("runtime")?;
        let client = tokio::time::timeout(
            Duration::from_secs(30),
            ().serve(AsyncRwTransport::new_client(stdout, stdin)),
        )
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "runtime")?;
        let tools = tokio::time::timeout(Duration::from_secs(30), client.list_all_tools())
            .await
            .map_err(|_| "timeout")?
            .map_err(|_| "runtime")?
            .into_iter()
            .map(|tool| {
                json!({
                    "name": tool.name, "description": tool.description.unwrap_or_default(),
                    "inputSchema": tool.input_schema,
                })
            })
            .collect();
        Ok(Self {
            client,
            tools,
            _process: process,
            _profile: profile,
        })
    }

    pub async fn request(&self, request: Request) -> Result<Value, &'static str> {
        match request {
            Request::List => Ok(json!({"tools": self.tools})),
            Request::Call {
                name,
                mut arguments,
            } => {
                if !self.tools.iter().any(|tool| tool["name"] == name) {
                    return Err("tool");
                }
                // cmd.exe parses argv[0] itself when upstream uses verbatim args.
                // A mixed-separator Windows path breaks even a plain echo command.
                #[cfg(windows)]
                if let Some(Value::String(shell)) = arguments.get_mut("shell") {
                    *shell = shell.replace('/', "\\");
                }
                let result = tokio::time::timeout(
                    Duration::from_secs(90),
                    self.client
                        .call_tool(CallToolRequestParams::new(name).with_arguments(arguments)),
                )
                .await
                .map_err(|_| "unknown")?
                .map_err(|_| "unknown")?;
                let value = json!({"result": result});
                if value.to_string().len() > 12 * 1024 * 1024 {
                    return Err("size");
                }
                Ok(value)
            }
        }
    }
}
