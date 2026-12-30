use super::*;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

fn sample() -> Value {
    json!({"ok":true,"undoable":false,"data":{"version":"0.1.81","ready":4,"repair":1,"missing":2,
        "unavailable":0,"theme":"linen","checking":false,"sound":true}})
}

#[test]
fn finite_tool_set_and_closed_schemas() {
    let catalog = descriptors();
    assert_eq!(catalog.len(), 11);
    for t in &catalog {
        assert_eq!(t.input_schema["additionalProperties"], false);
    }
    for (name, input) in [
        ("mosshub_inspect", json!({"target":"extra"})),
        ("mosshub_theme", json!({"value":"external"})),
        ("mosshub_sound", json!({"value":1})),
        ("mosshub_undo", json!({"op":"inspect"})),
        ("other", json!({})),
    ] {
        assert!(parse(
            CallToolRequestParams::new(name.to_string())
                .with_arguments(input.as_object().unwrap().clone())
        )
        .is_none());
    }
    for theme in ["light", "dark", "linen", "system"] {
        assert!(parse(
            CallToolRequestParams::new("mosshub_theme")
                .with_arguments(json!({"value":theme}).as_object().unwrap().clone())
        )
        .is_some());
    }
}
#[test]
fn application_reports_reject_unknown_fields_and_tasks_are_bounded() {
    assert_eq!(sanitize(sample()).unwrap(), sample());
    for field in ["version", "path", "ready", "theme", "email"] {
        let mut raw = sample();
        raw["data"][field] = json!("private");
        assert!(sanitize(raw).is_none());
    }
    assert!(codex::check_task("").is_err());
    assert!(codex::check_task(&"字".repeat(4001)).is_err());
    assert!(codex::check_task(&"字".repeat(4000)).is_ok());
    assert!(codex::check_task(
        r"检查 D:\应用\config.json 和 https://example.com，联系 support@example.com"
    )
    .is_ok());
}

type LineReader = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
async fn get(reader: &mut LineReader) -> Value {
    let line = reader.next_line().await.unwrap().unwrap();
    serde_json::from_str(&line).unwrap()
}
async fn put(w: &mut tokio::io::WriteHalf<DuplexStream>, msg: Value) {
    w.write_all(format!("{msg}\n").as_bytes()).await.unwrap();
}
async fn scenario(case: &str) -> Result<String, &'static str> {
    let (test, app) = tokio::io::duplex(65536);
    let (input, output) = tokio::io::split(app);
    let (tx, mut rx) = mpsc::channel(1);
    let bridge = tokio::spawn(codex::interact(input, output, "检查应用", tx));
    let (r, mut w) = tokio::io::split(test);
    let mut reader = BufReader::new(r).lines();
    assert_eq!(get(&mut reader).await["method"], "initialize");
    put(&mut w, json!({"id":1,"result":{}})).await;
    assert_eq!(get(&mut reader).await["method"], "initialized");
    let thread = get(&mut reader).await;
    assert_eq!(thread["method"], "thread/start");
    assert_eq!(
        thread["params"]["dynamicTools"].as_array().unwrap().len(),
        11
    );
    assert_eq!(thread["params"]["environments"], json!([]));
    assert_eq!(thread["params"]["ephemeral"], true);
    assert_eq!(thread["params"]["sandbox"], "read-only");
    put(&mut w, json!({"id":2,"result":{"thread":{"id":"t"}}})).await;
    assert_eq!(get(&mut reader).await["method"], "turn/start");
    put(&mut w, json!({"id":3,"result":{"turn":{"id":"u"}}})).await;
    let mut req = json!({"id":4,"method":"item/tool/call","params":{
        "threadId":"t","turnId":"u","callId":"c","tool":"mosshub_inspect","arguments":{}
    }});
    match case {
        "foreign" => req["params"]["threadId"] = json!("unrelated"),
        "extra" => req["params"]["arguments"]["unexpected"] = json!("x"),
        "permission" => req["method"] = json!("item/permissions/requestApproval"),
        _ => {}
    }
    put(&mut w, req.clone()).await;
    if matches!(case, "success" | "duplicate" | "private" | "probe-failed") {
        let exchange = rx.recv().await.unwrap();
        assert!(matches!(exchange.action, Action::Inspect {}));
        let mut data = sample();
        if case == "private" {
            data["data"]["path"] = json!("private");
        }
        if case == "probe-failed" {
            data = json!({"ok":false,"error":"failed"});
        }
        exchange.reply.send(data.clone()).unwrap();
        if case != "private" {
            let answer = get(&mut reader).await;
            assert_eq!(answer["id"], 4);
            assert_eq!(answer["result"]["success"], case != "probe-failed");
            assert_eq!(
                serde_json::from_str::<Value>(
                    answer["result"]["contentItems"][0]["text"]
                        .as_str()
                        .unwrap()
                )
                .unwrap(),
                data
            );
            if case == "duplicate" {
                put(&mut w, req).await;
            } else {
                put(&mut w,json!({"method":"item/completed","params":{"threadId":"t","turnId":"u","item":{"type":"agentMessage","text":"检测完成"}}})).await;
                put(&mut w,json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"u","status":"completed"}}})).await;
            }
        }
    }
    let answer = bridge.await.unwrap();
    assert!(rx.try_recv().is_err());
    answer
}
#[tokio::test]
async fn app_server_and_real_in_memory_mcp_round_trip() {
    for case in [
        "success",
        "foreign",
        "extra",
        "permission",
        "duplicate",
        "probe-failed",
        "private",
    ] {
        let result = tokio::time::timeout(Duration::from_secs(5), scenario(case))
            .await
            .unwrap();
        if matches!(case, "success" | "probe-failed") {
            assert_eq!(result.unwrap(), "检测完成");
        } else {
            assert!(result.is_err(), "{case}");
        }
    }
}
#[tokio::test]
async fn missing_staff_runtime_does_not_fall_back_to_path() {
    let (tx, _) = mpsc::channel(1);
    let missing = std::path::Path::new("not-provisioned");
    assert_eq!(
        codex::run(missing, "查看状态", tx).await,
        Err("UNAVAILABLE")
    );
}

#[tokio::test]
async fn desktop_content_images_structured_output_and_errors_reach_app_server() {
    let (test, app) = tokio::io::duplex(65536);
    let (input, output) = tokio::io::split(app);
    let (tx, mut rx) = mpsc::channel(1);
    let tools = vec![DesktopTool {
        name: "read_file".into(),
        description: "Read customer file".into(),
        input_schema: json!({"type":"object","properties":{"path":{"type":"string"}}})
            .as_object()
            .unwrap()
            .clone(),
    }];
    let bridge = tokio::spawn(codex::interact_with_tools(
        input,
        output,
        "读取客户机文件",
        tx,
        tools,
    ));
    let (r, mut w) = tokio::io::split(test);
    let mut reader = BufReader::new(r).lines();
    assert_eq!(get(&mut reader).await["method"], "initialize");
    put(&mut w, json!({"id":1,"result":{}})).await;
    assert_eq!(get(&mut reader).await["method"], "initialized");
    let thread = get(&mut reader).await;
    assert!(thread["params"]["dynamicTools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["name"] == "desktop_read_file"));
    put(&mut w, json!({"id":2,"result":{"thread":{"id":"t"}}})).await;
    assert_eq!(get(&mut reader).await["method"], "turn/start");
    put(&mut w, json!({"id":3,"result":{"turn":{"id":"u"}}})).await;
    for (id, is_error) in [(4, false), (5, true)] {
        put(&mut w, json!({"id":id,"method":"item/tool/call","params":{
            "threadId":"t","turnId":"u","callId":id.to_string(),"tool":"desktop_read_file","arguments":{"path":"D:/客户机/图片.png"}
        }})).await;
        let exchange = rx.recv().await.unwrap();
        assert!(matches!(exchange.action, Action::Desktop { .. }));
        exchange.reply.send(json!({"ok":true,"desktop":{"result":{
            "isError":is_error,
            "content":[{"type":"text","text":"customer output"},{"type":"image","data":"aGVsbG8=","mimeType":"image/png"}],
            "structuredContent":{"complete":true}
        }}})).unwrap();
        let response = get(&mut reader).await;
        assert_eq!(response["result"]["success"], !is_error);
        assert_eq!(
            response["result"]["contentItems"][0]["text"],
            "customer output"
        );
        assert_eq!(
            response["result"]["contentItems"][1]["imageUrl"],
            "data:image/png;base64,aGVsbG8="
        );
        assert_eq!(
            response["result"]["contentItems"][2]["text"],
            r#"{"complete":true}"#
        );
    }
    put(&mut w,json!({"method":"item/completed","params":{"threadId":"t","turnId":"u","item":{"type":"agentMessage","text":"已核对回执"}}})).await;
    put(&mut w,json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"u","status":"completed"}}})).await;
    assert_eq!(bridge.await.unwrap().unwrap(), "已核对回执");
}
