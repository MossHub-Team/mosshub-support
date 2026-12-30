// No Tauri command: only messages read from the signed local host reach this
// method. The account worker retains the cookie, endpoint and retry policy.
pub(crate) async fn support_network(
    app: AppHandle,
    user_id: String,
    request: Value,
) -> Result<Value, String> {
    dispatch(app, "support_network", json!({"user_id":user_id, "request":request})).await
}

#[tauri::command]
pub async fn mosshub_support(
    app: AppHandle,
    user_id: String,
    request: Value,
    document_agreement: Option<String>,
    desktop_agreement: Option<String>,
) -> Result<Value, String> {
    let staff = app.config().identifier == crate::config::SUPPORT_ID;
    if request["staff"].as_bool() != Some(staff) {
        return Err("当前版本无法使用此支持入口".into());
    }
    let customer = !staff;
    let desktop_ticket = if customer {
        let prepared = crate::support_core::before(&user_id, &request)?;
        crate::support_desktop::begin(&request, desktop_agreement.as_deref(), prepared)
    } else {
        None
    };
    let document_ticket = if customer {
        crate::support_documents::begin(&request, document_agreement.as_deref())
    } else {
        None
    };
    #[cfg(feature = "support-assistant")]
    let grant = if staff {
        crate::support_assistant::begin(&request)
    } else {
        None
    };
    let ticket = if customer {
        crate::diagnostic_upload::support_request(
            request["action"].as_str().unwrap_or_default(),
            request["room"].as_str().unwrap_or_default(),
        )
    } else {
        None
    };
    let transport = crate::chat::support::begin(&user_id, &request).await;
    let mut result = dispatch(
        app,
        "support",
        json!({"user_id":user_id, "request":request}),
    )
    .await;
    crate::chat::support::observe(transport, &result).await;
    if customer {
        crate::support_core::observe(&user_id, &request, &result);
        crate::support_desktop::observe(desktop_ticket, &request, &result);
    }
    if customer {
        crate::support_documents::observe(document_ticket, &request, &result);
    }
    #[cfg(feature = "support-assistant")]
    if staff {
        crate::support_assistant::observe(grant, &request, &result);
    }
    let trace = result
        .as_mut()
        .ok()
        .and_then(Value::as_object_mut)
        .and_then(|fields| fields.remove("diagnostic"));
    if customer {
        crate::diagnostic_upload::support_response(ticket, trace.as_ref().and_then(Value::as_str));
    }
    result
}
