// ─── export_relation 控制命令桥（由 build-wasm.mjs include 到 protocol.rs）──
//
// 放在 protocol.rs 模块内部，才能访问 Engine 的私有 sessions 字段；
// 真正的读取/状态逻辑在 crate::export_relation。

impl Engine {
    /// 拦截 `export_relation_begin / cancel / release` 控制命令；非导出命令返回 None。
    pub(crate) fn export_dispatch(&mut self, line: &str) -> Option<String> {
        let value: Value = serde_json::from_str(line).ok()?;
        let command = value.get("command").and_then(Value::as_str).unwrap_or("");
        if !command.starts_with("export_relation_") {
            return None;
        }
        let request_id = value
            .get("requestId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let response = match crate::export_relation::handle_control(
            &mut self.sessions,
            command,
            &value,
        ) {
            Ok(result) => Response::success(request_id, result),
            Err(failure) => Response::failure(request_id, failure.code, failure.message),
        };
        Some(serde_json::to_string(&response).unwrap_or_default())
    }

    /// 二进制 ABI `xlsx_export_next` 的引擎入口。
    pub(crate) fn export_next_frame(
        &mut self,
        export_id: &str,
        max_bytes: u32,
    ) -> Result<Vec<u8>, crate::export_relation::ExportFailure> {
        crate::export_relation::next_frame(&mut self.sessions, export_id, max_bytes as usize)
    }
}
