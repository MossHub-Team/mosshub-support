//! Disposable home and loopback model. Only the explicit package variant
//! downloads a public artifact. Neither test uses a user account.
use mosshub_support_assistant::{codex, portable, Action, DesktopRequest, DesktopTool};
use mosshub_support_desktop::{Desktop, Request};
use std::{fs, time::Duration};
use tokio::sync::mpsc;

#[tokio::test]
#[ignore = "requires a local fixture and installed Codex"]
async fn installed_app_server_fixture() {
    let exe = std::env::var_os("TEST_MOSSHUB_CODEX").unwrap();
    let port: u16 = std::env::var("TEST_MOSSHUB_PORT").unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for sub in ["profile", "empty", "bin"] {
        fs::create_dir(root.join(sub)).unwrap();
    }
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    fs::copy(exe, root.join("bin").join(name)).unwrap();
    fs::write(
        root.join("profile/config.toml"),
        format!(
            r#"
model_provider="localfixture"
model="gpt-5.4"
web_search="disabled"
check_for_update_on_startup=false
[model_providers.localfixture]
name="Local test"
base_url="http://127.0.0.1:{port}/v1"
wire_api="responses"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
[analytics]
enabled=false
"#
        ),
    )
    .unwrap();
    let (tx, mut rx) = mpsc::channel(1);
    let package = std::env::var_os("TEST_MOSSHUB_PACKAGE").is_some();
    let task = if package {
        "准备客服端 SSH 客户端"
    } else {
        "查看应用状态"
    };
    let desktop = if std::env::var_os("TEST_MOSSHUB_DESKTOP").is_some() {
        let node = std::env::var_os("TEST_MOSSHUB_NODE").unwrap();
        let module = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../desktop-runtime")
            .canonicalize()
            .unwrap();
        let upstream = module
            .join("../third-party/DesktopCommanderMCP")
            .canonicalize()
            .unwrap();
        Some(
            Desktop::start(
                std::path::Path::new(&node),
                &upstream,
                &module.join("launcher.mjs"),
                root,
            )
            .await
            .unwrap(),
        )
    } else {
        None
    };
    let tools: Vec<DesktopTool> = if let Some(desktop) = &desktop {
        serde_json::from_value(desktop.request(Request::List).await.unwrap()["tools"].clone())
            .unwrap()
    } else {
        Vec::new()
    };
    let work = codex::run_with_tools(root, task, tx, tools);
    tokio::pin!(work);
    let mut seen = 0;
    let outcome = tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            tokio::select! {
                answer=&mut work => break answer,
                Some(exchange)=rx.recv() => {
                    if let Some(desktop) = &desktop {
                        let Action::Desktop { value: DesktopRequest::Call { name, arguments } } = exchange.action else { panic!("wrong machine"); };
                        let result = desktop.request(Request::Call { name, arguments }).await.unwrap();
                        assert_ne!(result["result"]["isError"], true, "{result}");
                        assert!(result.to_string().contains("MOSSHUB_REMOTE_CODEX_OK"), "{result}");
                        exchange.reply.send(serde_json::json!({"ok":true,"desktop":result})).unwrap();
                        seen += 1;
                        continue;
                    }
                    if package {
                        assert!(matches!(exchange.action,Action::StaffSsh{}));
                        assert_eq!(seen,0);
                        let dir=root.join("packages");
                        portable::prepare(&dir).await.unwrap();
                        assert!(dir.join(portable::FILENAME).is_file());
                        exchange.reply.send(serde_json::json!(true)).unwrap();
                        seen+=1;
                        continue;
                    }
                    assert!(matches!(exchange.action,Action::Inspect{}));
                    seen+=1;
                    exchange.reply.send(serde_json::json!({"ok":true,"undoable":false,
                        "data":{"version":"0.1.81","ready":4,"repair":1,"missing":2,
                        "unavailable":0,"theme":"linen","checking":false,"sound":false}})).unwrap();
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(outcome, Ok("检测完成".to_string()));
    assert_eq!(seen, 1);
}
