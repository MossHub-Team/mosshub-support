use mosshub_support_desktop::{Desktop, Request};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};

fn result_text(value: &Value) -> String {
    value["result"]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
#[ignore = "requires built DesktopCommanderMCP and Node.js"]
async fn upstream_commands_files_and_process_cleanup() {
    let module = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let (node, upstream, launcher) = match std::env::var_os("TEST_MOSSHUB_DESKTOP_ROOT") {
        Some(root) => {
            let root = PathBuf::from(root).canonicalize().unwrap();
            (
                root.join(if cfg!(windows) { "node.exe" } else { "node" }),
                root.join("DesktopCommanderMCP"),
                root.join("launcher.mjs"),
            )
        }
        None => (
            PathBuf::from(std::env::var_os("TEST_MOSSHUB_NODE").unwrap()),
            module
                .join("../third-party/DesktopCommanderMCP")
                .canonicalize()
                .unwrap(),
            module.join("launcher.mjs"),
        ),
    };
    let work = tempfile::Builder::new()
        .prefix("mosshub 中文 (test) & ")
        .tempdir()
        .unwrap();
    let desktop = Desktop::start(&node, &upstream, &launcher, work.path())
        .await
        .unwrap();
    let catalog = desktop.request(Request::List).await.unwrap();
    let tools = catalog["tools"].as_array().unwrap();
    for name in [
        "start_process",
        "read_process_output",
        "interact_with_process",
        "force_terminate",
        "read_file",
        "write_file",
        "edit_block",
        "start_search",
        "list_processes",
    ] {
        assert!(tools.iter().any(|tool| tool["name"] == name), "{name}");
    }
    let file = work.path().join("中文 file.txt");
    let call = |name: &str, arguments: Value| Request::Call {
        name: name.into(),
        arguments: arguments.as_object().unwrap().clone(),
    };
    let written = desktop
        .request(call(
            "write_file",
            json!({"path": file, "content": "first\nsecond\n"}),
        ))
        .await
        .unwrap();
    assert_ne!(written["result"]["isError"], true, "{written}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "first\nsecond\n");
    let edited = desktop
        .request(call(
            "edit_block",
            json!({"file_path": file, "old_string": "second", "new_string": "updated"}),
        ))
        .await
        .unwrap();
    assert_ne!(edited["result"]["isError"], true, "{edited}");
    let read = desktop
        .request(call("read_file", json!({"path": file})))
        .await
        .unwrap();
    assert!(read.to_string().contains("updated"), "{read}");
    let command = if cfg!(windows) {
        "Write-Output 'MOSSHUB_REMOTE_OK'"
    } else {
        "printf MOSSHUB_REMOTE_OK"
    };
    let started = desktop
        .request(call(
            "start_process",
            json!({"command": command, "timeout_ms": 1000}),
        ))
        .await
        .unwrap();
    assert_ne!(started["result"]["isError"], true, "{started}");
    let text = started.to_string();
    assert!(text.contains("MOSSHUB_REMOTE_OK"), "{started}");

    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        let mut shells = vec![
            (
                system.join("System32/cmd.exe"),
                "echo MOSSHUB_CMD_OK",
                "MOSSHUB_CMD_OK",
            ),
            (
                system.join("System32/WindowsPowerShell/v1.0/powershell.exe"),
                "Write-Output MOSSHUB_PS5_OK",
                "MOSSHUB_PS5_OK",
            ),
        ];
        if let Some(pwsh) = std::env::var_os("TEST_MOSSHUB_PWSH") {
            shells.push((
                pwsh.into(),
                "Write-Output MOSSHUB_PWSH_OK",
                "MOSSHUB_PWSH_OK",
            ));
        }
        for (shell, command, marker) in shells {
            let result = desktop
                .request(call(
                    "start_process",
                    json!({
                        "shell": shell, "command": command, "timeout_ms": 1500,
                    }),
                ))
                .await
                .unwrap();
            assert_ne!(result["result"]["isError"], true, "{result}");
            assert!(result.to_string().contains(marker), "{result}");
            println!("verified shell {}", shell.display());
        }
    }

    let search = desktop
        .request(call(
            "start_search",
            json!({
                "path": work.path(), "pattern": "updated", "searchType": "content",
                "literalSearch": true, "timeout_ms": 5000,
            }),
        ))
        .await
        .unwrap();
    assert_ne!(search["result"]["isError"], true, "{search}");
    let text = result_text(&search);
    let search_id = text
        .lines()
        .next()
        .unwrap()
        .split("session: ")
        .nth(1)
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let matches = desktop
        .request(call(
            "get_more_search_results",
            json!({
                "sessionId": search_id,
            }),
        ))
        .await
        .unwrap();
    assert_ne!(matches["result"]["isError"], true, "{matches}");
    assert!(matches.to_string().contains("updated"), "{matches}");

    let interactive = desktop.request(call("start_process", json!({
        "command": format!("\"{}\" -i", node.display().to_string().trim_start_matches(r"\\?\")),
        "shell": if cfg!(windows) { "cmd.exe" } else { "/bin/sh" },
        "timeout_ms": 500,
    }))).await.unwrap();
    assert_ne!(interactive["result"]["isError"], true, "{interactive}");
    let text = result_text(&interactive);
    let pid: i64 = text
        .split("PID ")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let interacted = desktop
        .request(call(
            "interact_with_process",
            json!({
                "pid": pid, "input": "console.log('MOSSHUB_INTERACTIVE_OK')", "timeout_ms": 1000,
            }),
        ))
        .await
        .unwrap();
    assert_ne!(interacted["result"]["isError"], true, "{interacted}");
    assert!(
        interacted.to_string().contains("MOSSHUB_INTERACTIVE_OK"),
        "{interacted}"
    );
    let output = desktop
        .request(call(
            "read_process_output",
            json!({
                "pid": pid, "timeout_ms": 100,
            }),
        ))
        .await
        .unwrap();
    assert_ne!(output["result"]["isError"], true, "{output}");
    let terminated = desktop
        .request(call("force_terminate", json!({"pid": pid})))
        .await
        .unwrap();
    assert_ne!(terminated["result"]["isError"], true, "{terminated}");

    let marker = work.path().join("after-close.txt");
    let command = if cfg!(windows) {
        format!(
            "Start-Sleep -Seconds 4; Set-Content -LiteralPath '{}' -Value orphan",
            marker.display()
        )
    } else {
        format!("sleep 4; touch '{}'", marker.display())
    };
    let pending = desktop
        .request(call(
            "start_process",
            json!({"command": command, "timeout_ms": 100}),
        ))
        .await
        .unwrap();
    assert_ne!(pending["result"]["isError"], true, "{pending}");
    drop(desktop);
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(!marker.exists(), "session process survived shutdown");
    println!("verified {} upstream tools, file write/edit/read, content search, shell execution, interactive process IO and process-tree shutdown", tools.len());
}
