use super::*;
use std::sync::Arc;

fn tools() -> Vec<DesktopTool> {
    serde_json::from_str(include_str!("../../../desktop-runtime/desktop-tools.json")).unwrap()
}

fn server(dir: &Path) -> StatusService {
    StatusService {
        dir: dir.to_path_buf(),
        tools: tools(),
    }
}

fn sample() -> Sample {
    serde_json::from_value(json!({
        "link":{"rtt":70,"bandwidth":-1,"queued":0},
        "app":{"version":"0.1.81","ready":3,"missing":2,"repair":1,"unavailable":0,"checking":false,"theme":"linen","sound":true}
    })).unwrap()
}

#[test]
fn offline_unknown_and_expired_data_are_not_reports() {
    let temp = tempfile::tempdir().unwrap();
    let server = server(temp.path());
    let read_state = || {
        server
            .query(CallToolRequestParams::new("support_status"))
            .unwrap()
    };
    assert_eq!(read_state(), json!({"state":"unavailable"}));
    publish(temp.path(), sample(), Duration::from_secs(30)).unwrap();
    assert_eq!(
        read_state()["link"],
        json!({"roundTripMs":70,"staffUploadKbps":null,"queuedBytes":0})
    );
    assert_eq!(
        server
            .query(CallToolRequestParams::new("support_diagnostics"))
            .unwrap()["lastAppSummary"]["ready"],
        3
    );
    clear(temp.path());
    assert_eq!(read_state()["state"], "unavailable");
    for (sampled, ttl) in [(0, 1000), (now() + 30_000, 1000), (now(), MAX_AGE + 1)] {
        let value = Stored {
            sampled,
            ttl,
            sample: sample(),
        };
        atomic_write(
            &temp.path().join(FILE),
            &serde_json::to_vec(&value).unwrap(),
        )
        .unwrap();
        assert_eq!(read_state()["state"], "unavailable");
    }
}

#[test]
fn reject_free_text_and_non_summary_fields() {
    let temp = tempfile::tempdir().unwrap();
    let server = server(temp.path());
    let mut incoming = serde_json::to_value(sample()).unwrap();
    incoming["email"] = json!("unexpected");
    assert!(serde_json::from_value::<Sample>(incoming).is_err());
    let mut invalid = sample();
    invalid.app.as_mut().unwrap().version = "invalid".into();
    assert!(publish(temp.path(), invalid, Duration::from_secs(3)).is_err());
    let mut invalid = sample();
    invalid.link.as_mut().unwrap().rtt = -5;
    assert!(publish(temp.path(), invalid, Duration::from_secs(3)).is_err());
    assert!(server.query(CallToolRequestParams::new("other")).is_err());
    let unexpected = json!({"id":5}).as_object().unwrap().clone();
    assert!(server
        .query(CallToolRequestParams::new("support_status").with_arguments(unexpected))
        .is_err());
}

#[test]
fn desktop_catalog_contains_all_upstream_tools() {
    let tools = tools();
    assert_eq!(tools.len(), 25);
    let names = tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<std::collections::HashSet<_>>();
    let expected_names = [
        "get_config",
        "set_config_value",
        "read_file",
        "read_multiple_files",
        "write_file",
        "write_pdf",
        "create_directory",
        "list_directory",
        "move_file",
        "start_search",
        "get_more_search_results",
        "stop_search",
        "list_searches",
        "get_file_info",
        "edit_block",
        "start_process",
        "read_process_output",
        "interact_with_process",
        "force_terminate",
        "list_sessions",
        "list_processes",
        "kill_process",
        "get_usage_stats",
        "get_recent_tool_calls",
        "give_feedback_to_desktop_commander",
    ]
    .into_iter()
    .collect::<std::collections::HashSet<_>>();
    assert_eq!(names, expected_names);
    assert!(tools
        .iter()
        .all(|tool| tool.input_schema.get("type").and_then(Value::as_str) == Some("object")));
    assert!(tools.iter().any(|tool| tool.annotations.is_some()));
    let descriptors = tool_descriptors(&tools);
    assert_eq!(descriptors.len(), 27);
    assert!(descriptors.iter().any(|tool| tool.name == "support_status"));
    assert!(descriptors
        .iter()
        .any(|tool| tool.name == "support_diagnostics"));
    for source in &tools {
        let registered = descriptors
            .iter()
            .find(|tool| tool.name == format!("desktop_{}", source.name))
            .unwrap();
        assert_eq!(
            serde_json::Value::Object((*registered.input_schema).clone()),
            Value::Object(source.input_schema.clone())
        );
        assert_eq!(registered.annotations.as_ref(), source.annotations.as_ref());
    }
}

#[test]
fn desktop_mailbox_claims_requests_and_cleans_them_on_clear() {
    let temp = tempfile::tempdir().unwrap();
    let request = DesktopCall {
        id: "call-1".into(),
        name: "read_file".into(),
        arguments: json!({"path":"C:/customer/file.txt"})
            .as_object()
            .unwrap()
            .clone(),
    };
    let path = temp.path().join("requests/call-1.request");
    atomic_write(&path, &serde_json::to_vec(&request).unwrap()).unwrap();
    assert_eq!(
        take_desktop_call(temp.path()).unwrap().unwrap().name,
        "read_file"
    );
    assert!(take_desktop_call(temp.path()).unwrap().is_none());
    let mcp_result = json!({
        "structuredContent":{"text":"contents"},
        "content":[{"type":"text","text":"contents"}]
    });
    complete_desktop_call(
        temp.path(),
        "call-1",
        json!({"ok":true,"desktop":{"result":mcp_result}}),
    ).unwrap();
    publish(temp.path(), sample(), Duration::from_secs(10)).unwrap();
    clear(temp.path());
    assert!(!temp.path().join(FILE).exists());
    assert!(fs::read_dir(temp.path().join("requests"))
        .unwrap()
        .next()
        .is_none());
}

#[tokio::test]
async fn desktop_tool_call_waits_for_authorized_mailbox_receipt() {
    let temp = tempfile::tempdir().unwrap();
    publish(temp.path(), sample(), Duration::from_secs(10)).unwrap();
    let service = Arc::new(server(temp.path()));
    let caller = {
        let service = Arc::clone(&service);
        tokio::spawn(async move {
            service
                .call_desktop(
                    "read_file",
                    json!({"path":"C:/customer/file.txt"})
                        .as_object()
                        .unwrap()
                        .clone(),
                )
                .await
        })
    };

    let call = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(call) = take_desktop_call(temp.path()).unwrap() {
                break call;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(call.name, "read_file");
    assert_eq!(call.arguments["path"], "C:/customer/file.txt");
    let mcp_result = json!({
        "structuredContent":{"text":"contents"},
        "content":[{"type":"text","text":"contents"}],
        "isError":false
    });
    complete_desktop_call(
        temp.path(),
        &call.id,
        json!({"ok":true,"desktop":{"result":mcp_result.clone()}}),
    )
    .unwrap();
    let result = caller.await.unwrap().unwrap();
    assert_eq!(serde_json::to_value(result).unwrap(), mcp_result);
}

#[tokio::test]
async fn desktop_tool_calls_fail_without_live_summary() {
    let temp = tempfile::tempdir().unwrap();
    let service = server(temp.path());
    let error = service
        .call_desktop("read_file", serde_json::Map::new())
        .await
        .unwrap_err();
    assert!(error.message.contains("没有有效的客户支持连接"));
}

#[test]
fn a_foreign_marketplace_is_never_replaced_or_removed() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("native");
    for mode in [Mode::Enable, Mode::Disable] {
        let result = configure(
            &dir,
            &temp.path().join("staff"),
            temp.path(),
            mode,
            &mut |args| {
                assert_eq!(args, ["plugin", "marketplace", "list", "--json"]);
                Ok(json!({"marketplaces":[{"name":"mosshub-staff","root":temp.path()}]}))
            },
        );
        assert_eq!(result, Err("CONFLICT"));
        assert!(!dir.exists());
    }
}

#[test]
fn failed_first_install_removes_only_the_local_source() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("native");
    let root = temp.path().join("mosshub-staff-local");
    let mut added = false;
    let mut removed = false;
    let result = configure(
        &dir,
        &temp.path().join("staff"),
        temp.path(),
        Mode::Enable,
        &mut |args| match args {
            ["plugin", "marketplace", "list", "--json"] if added => {
                Ok(json!({"marketplaces":[{"name":"mosshub-staff","root":root}]}))
            }
            ["plugin", "marketplace", "list", "--json"] => Ok(json!({"marketplaces":[]})),
            ["plugin", "list", "--marketplace", "mosshub-staff", "--json"] => Ok(json!({"installed":[]})),
            ["plugin", "marketplace", "add", "./mosshub-staff-local", "--json"] => {
                added = true;
                Ok(json!({"marketplaceName":"mosshub-staff","installedRoot":root}))
            }
            ["plugin", "add", "mosshub-support@mosshub-staff", "--json"] => Err("CODEX"),
            ["plugin", "marketplace", "remove", "mosshub-staff", "--json"] => {
                removed = true;
                Ok(json!({}))
            }
            _ => panic!("unexpected installer operation"),
        },
    );
    assert_eq!(result, Err("CODEX"));
    assert!(added && removed);
}
