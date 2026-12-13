use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

#[test]
fn syntax_is_discoverable_without_authorizing_mutation() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for (id, operation, params) in [
        ("discover", "capabilities", Value::Null),
        (
            "valid",
            "patch.check_syntax",
            json!({"patchText": concat!(
                "*** Begin Patch\r\n",
                "*** Add File: missing-parent/new.txt\r\n",
                "+do not echo this payload\r\n",
                "*** Update File: missing.txt\r\n",
                "*** Move to: missing-parent/target.txt\r\n",
                "*** Delete File: missing-parent/old.txt\r\n",
                "*** End Patch\r\n"
            )}),
        ),
        (
            "bad-grammar",
            "patch.check_syntax",
            json!({"patchText": "*** Begin Patch\n*** Delete File: file.txt\n+invalid\n*** End Patch"}),
        ),
        (
            "bad-schema",
            "patch.check_syntax",
            json!({"patchText": "x", "root": "/"}),
        ),
        (
            "cap",
            "patch.check_syntax",
            json!({"patchText": format!("*** Begin Patch\n{}*** End Patch", "*** Delete File: absent.txt\n".repeat(129))}),
        ),
        (
            "apply",
            "apply_patch",
            json!({"patchText": "*** Begin Patch\n*** Add File: new.txt\n*** End Patch"}),
        ),
    ] {
        writeln!(
            input,
            "{}",
            json!({"id": id, "version": 1, "operation": operation, "params": params})
        )
        .unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = std::str::from_utf8(&output.stdout).unwrap();
    assert!(!stdout.contains("do not echo this payload"));
    let replies: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 6);
    let operations = replies[0]["result"]["operations"].as_array().unwrap();
    assert!(
        operations
            .iter()
            .any(|op| op["operation"] == "patch.check_syntax" && op["permissions"] == json!([]))
    );
    assert!(
        operations
            .iter()
            .any(|op| op["operation"] == "apply_patch" && op["permissions"] == json!(["write"]))
    );
    assert_eq!(
        replies[1],
        json!({"id":"valid", "status":"ok", "result":{"operations":[
            {"line":2, "kind":"add", "path":"missing-parent/new.txt"},
            {"line":4, "kind":"move", "path":"missing.txt", "to":"missing-parent/target.txt", "hunks":0},
            {"line":6, "kind":"delete", "path":"missing-parent/old.txt"}
        ]}})
    );
    assert_eq!(replies[2]["error"]["code"], "invalid_patch");
    assert_eq!(replies[2]["error"]["data"]["line"], 3);
    assert_eq!(replies[3]["error"]["code"], "invalid_request");
    assert_eq!(replies[4]["error"]["code"], "limit_exceeded");
    assert_eq!(replies[5]["error"]["code"], "permission_denied");
}

#[test]
fn bounds_the_complete_response_and_preserves_stream_recovery() {
    const LIMIT: usize = 64 * 1024;

    fn at_limit(mut request: Value) -> (String, String) {
        let id = "i".repeat(LIMIT - request.to_string().len());
        request["id"] = json!(id);
        let frame = request.to_string();
        assert_eq!(frame.len(), LIMIT);
        (frame, id)
    }

    let patch = format!(
        "*** Begin Patch\n{}*** End Patch",
        "*** Delete File: absent.txt\n".repeat(128)
    );
    let (patch_frame, patch_id) = at_limit(json!({
        "id": "", "version": 1, "operation": "patch.check_syntax", "params": {"patchText": patch}
    }));
    let (status_frame, _) = at_limit(json!({"id":"","version":1,"operation":"status"}));
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || {
        writeln!(input, "{patch_frame}").unwrap();
        writeln!(input, "{status_frame}").unwrap();
        writeln!(
            input,
            "{}",
            json!({"id":"next","version":1,"operation":"status"})
        )
        .unwrap();
    });
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
    assert!(output.status.success());
    let replies: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| {
            assert!(line.len() <= LIMIT);
            serde_json::from_str(line).unwrap()
        })
        .collect();
    assert_eq!(replies.len(), 3);
    assert_eq!(replies[0]["id"], patch_id);
    assert_eq!(replies[0]["error"]["code"], "limit_exceeded");
    assert_eq!(replies[1]["id"], Value::Null);
    assert_eq!(replies[1]["error"]["code"], "limit_exceeded");
    assert_eq!(replies[2]["id"], "next");
    assert_eq!(replies[2]["result"]["ready"], true);
}
