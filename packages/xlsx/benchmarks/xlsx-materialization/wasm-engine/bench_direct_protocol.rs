// Benchmark-only protocol bridge (included into protocol.rs by build-wasm.mjs --bench-overlay).
// 放在 protocol.rs 模块内部，才能访问 Engine 的私有 sessions 字段。

impl Engine {
    pub(crate) fn bench_dispatch(&mut self, line: &str) -> Option<String> {
        let value: Value = serde_json::from_str(line).ok()?;
        let command = value.get("command").and_then(Value::as_str).unwrap_or("");
        if command != "bench_column_reader" {
            return None;
        }
        let request_id = value
            .get("requestId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let response = match crate::bench_direct::handle_control(&mut self.sessions, &value) {
            Ok(result) => Response::success(request_id, result),
            Err((code, message)) => Response::failure(request_id, code, message),
        };
        Some(serde_json::to_string(&response).unwrap_or_default())
    }
}
