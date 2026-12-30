use serde_json::{json, Value};
use std::sync::{atomic::AtomicU64, Arc};
use tokio::sync::{mpsc, oneshot, Mutex};
use uuid::Uuid;
#[path = "../../integration/chat/support.rs"]
pub mod support;
static EPOCH: AtomicU64 = AtomicU64::new(0);
pub static GATE: Mutex<Gate> = Mutex::const_new(Gate {
    owner: None,
    support: support::State::new(),
    host: None,
});
pub struct Gate {
    pub owner: Option<Uuid>,
    support: support::State,
    host: Option<process::Host>,
}
impl Gate {
    fn authorize(&self, label: &str, id: &str) -> Result<(), ()> {
        if label == "main" && self.owner.is_some() && self.owner == Uuid::parse_str(id).ok() {
            Ok(())
        } else {
            Err(())
        }
    }
    async fn close(&mut self) {
        self.support.detach();
        self.host = None;
    }
    fn ensure_host(
        &mut self,
        _: &tauri::AppHandle,
        _: Uuid,
        _: Span,
        _: bool,
    ) -> Result<(), ChatError> {
        if self.host.is_none() {
            self.host = Some(process::Host::open()?)
        }
        Ok(())
    }
}
struct Span;
impl Span {
    fn notice() -> Self {
        Self
    }
}
struct ChatError {
    code: String,
}
impl ChatError {
    fn closed() -> Self {
        Self {
            code: "closed".into(),
        }
    }
}
type Reply = Result<Value, ChatError>;
mod process {
    use super::*;
    use std::{collections::HashMap, process::Stdio, time::Duration};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    type Sender = mpsc::Sender<(Value, oneshot::Sender<Reply>)>;
    pub struct Host(Sender);
    pub struct SupportPort(Sender);
    impl Host {
        pub fn open() -> Result<Self, ChatError> {
            let path = std::env::current_exe()
                .map_err(|_| ChatError::closed())?
                .with_file_name(format!("support-host{}", std::env::consts::EXE_SUFFIX));
            let mut cmd = tokio::process::Command::new(path);
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);
            let mut child = cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| ChatError::closed())?;
            let mut input = child.stdin.take().unwrap();
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            let (tx, mut rx) = mpsc::channel::<(Value, oneshot::Sender<Reply>)>(64);
            tauri::async_runtime::spawn(async move {
                let mut n = 0u64;
                let mut calls = HashMap::new();
                loop {
                    tokio::select! {
                    v=rx.recv()=>{let Some((params,res))=v else{break};n+=1;calls.insert(n,res);
                    let buf=format!("{}\n",json!({"ID":n,"Params":params}));if input.write_all(buf.as_bytes()).await.is_err(){break}},
                    v=lines.next_line()=>{let Ok(Some(line))=v else{break};let Ok(mut reply)=serde_json::from_str::<Value>(&line)else{break};
                    if let Some(ch)=calls.remove(&reply["id"].as_u64().unwrap_or(0)){let _=ch.send(Ok(reply["reply"].take()));}}
                    }
                }
                let _ = child.kill().await;
            });
            Ok(Self(tx))
        }
        pub fn closed(&self) -> bool {
            self.0.is_closed()
        }
        pub fn support_port(&self) -> SupportPort {
            SupportPort(self.0.clone())
        }
    }
    impl SupportPort {
        pub fn submit(&self, v: Value) -> Result<oneshot::Receiver<Reply>, ChatError> {
            let (tx, rx) = oneshot::channel();
            self.0.try_send((v, tx)).map_err(|_| ChatError {
                code: "not_sent".into(),
            })?;
            Ok(rx)
        }
    }
    pub async fn receive_with_timeout(rx: oneshot::Receiver<Reply>, t: Duration) -> Reply {
        tokio::time::timeout(t, rx)
            .await
            .map_err(|_| ChatError {
                code: "timeout".into(),
            })?
            .map_err(|_| ChatError::closed())?
    }
}
