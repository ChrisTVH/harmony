#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::symlink,
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-read-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn call(&self, params: Value) -> Value {
        self.operation("read.file", params)
    }

    fn operation(&self, operation: &str, params: Value) -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"id":"read-test","version":1,"operation":operation,"params":params})
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert!(output.stdout.len() <= 65_537);
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(response["id"], "read-test");
        response
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn reads_pages_without_leaking_other_files_or_opening_special_paths() {
    let work = Workspace::new();
    let outside = Workspace::new();
    fs::write(work.0.join("note"), "first\r\nsecond\nlast").unwrap();
    fs::write(work.0.join("binary"), b"bad\x00contents").unwrap();
    fs::write(work.0.join("broken-utf8"), b"bad\xffencoding").unwrap();
    fs::write(work.0.join("pdf"), b"%PDF-1.7\n").unwrap();
    fs::create_dir(work.0.join(".git")).unwrap();
    fs::write(work.0.join(".git/config"), "hidden").unwrap();
    fs::write(outside.0.join("secret"), "outside").unwrap();
    symlink(outside.0.join("secret"), work.0.join("shortcut")).unwrap();

    let page = work.call(json!({"path":"note","limit":2}));
    assert_eq!(page["result"]["content"], "first\r\nsecond\n");
    assert_eq!(page["result"]["next"], 3);
    assert_eq!(
        work.call(json!({"path":"note","offset":-1}))["result"]["content"],
        "last"
    );
    for (path, code) in [
        ("shortcut", "unsafe_path"),
        (".git/config", "invalid_request"),
        ("../secret", "invalid_request"),
        (".", "not_regular_file"),
        ("missing", "file_not_found"),
        ("binary", "unsupported_format"),
        ("broken-utf8", "unsupported_format"),
    ] {
        assert_eq!(work.call(json!({"path":path}))["error"]["code"], code);
    }
}

fn png_fixture() -> Vec<u8> {
    let rendered = Command::new("/usr/bin/magick")
        .args([
            "-seed", "42", "-size", "320x240", "xc:black", "+noise", "Random", "-depth", "8",
            "png:-",
        ])
        .output()
        .unwrap();
    assert!(rendered.status.success());
    rendered.stdout
}

#[test]
fn enforces_frame_budget_and_rejects_an_image_changed_between_pages() {
    let work = Workspace::new();
    let path = work.0.join("screenshot.txt");
    let image = png_fixture();
    fs::write(&path, &image).unwrap();
    let first = work.call(json!({"path":"screenshot.txt"}))["result"].clone();
    assert_eq!(first["kind"], "image");
    assert_eq!(first["mime"], "image/png");
    assert_eq!(first["data"].as_str().unwrap().len(), 61_440);
    let args = json!({
        "path":"screenshot.txt",
        "byte_offset": first["next_byte_offset"],
        "revision": first["revision"],
    });
    assert_eq!(work.call(args.clone())["result"]["byte_offset"], 46_080);
    fs::rename(&path, work.0.join("old")).unwrap();
    fs::write(&path, &image).unwrap();
    assert_eq!(work.call(args)["error"]["code"], "file_changed");

    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(8 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        work.call(json!({"path":"screenshot.txt"}))["error"]["code"],
        "image_too_large"
    );
}

#[test]
fn reviewed_text_is_single_use_and_bound_to_the_file_snapshot() {
    use std::io::{BufRead, BufReader};
    let work = Workspace::new();
    let note = work.0.join("note.txt");
    fs::write(&note, "fixture original\n").unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0)
        .env_clear()
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[{"action":"read","resource":"note.txt","effect":"ask"}]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut request = |operation: &str, params: Value| -> Value {
        writeln!(
            input,
            "{}",
            json!({ "id":"read-review","version":1,"operation":operation,"params":params })
        )
        .unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    let args = json!({"path":"note.txt","view":"text"});
    assert_eq!(
        request("read.file", args.clone())["error"]["code"],
        "permission_required"
    );
    let prepare = request("read.prepare", args.clone());
    assert_eq!(prepare["result"]["path"], "note.txt");
    assert!(!prepare.to_string().contains("fixture original"));
    let approval = json!({"review_id":prepare["result"]["review_id"]});
    assert_eq!(
        request("read.approve", approval.clone())["result"]["content"],
        "fixture original\n"
    );
    assert_eq!(
        request("read.approve", approval)["error"]["code"],
        "stale_read_review"
    );
    let second = request("read.prepare", args);
    fs::write(&note, "fixture changed after review\n").unwrap();
    let stale = request(
        "read.approve",
        json!({"review_id":second["result"]["review_id"]}),
    );
    assert_eq!(stale["error"]["code"], "stale_read_review");
    assert!(stale.get("result").is_none());
    drop(input);
    assert!(child.wait().unwrap().success());
}

#[test]
fn reviewed_visual_continuation_is_bounded_to_the_prepared_image_and_next_offset() {
    use std::io::{BufRead, BufReader};
    let work = Workspace::new();
    let path = work.0.join("visual.bin");
    let mut image = png_fixture();
    fs::write(&path, &image).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0)
        .env_clear()
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[{"action":"read","resource":"visual.bin","effect":"ask"}]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut request = |operation: &str, params: Value| -> Value {
        writeln!(
            input,
            "{}",
            json!({"id":"visual-review","version":1,"operation":operation,"params":params})
        )
        .unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert!(line.len() <= 65_537);
        serde_json::from_str(&line).unwrap()
    };
    let args = json!({"path":"visual.bin","view":"image"});
    assert_eq!(
        request("read.file", args.clone())["error"]["code"],
        "permission_required"
    );
    let review = request("read.prepare", args.clone());
    assert_eq!(review["result"]["view"], "image");
    assert!(review["result"].get("data").is_none());
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id": id}));
    assert_eq!(first["result"]["kind"], "image");
    let offset = first["result"]["next_byte_offset"].as_u64().unwrap();
    let next = request("read.continue", json!({"review_id":id,"offset":offset}));
    assert_eq!(next["result"]["byte_offset"], offset);
    assert_eq!(next["result"]["revision"], first["result"]["revision"]);
    let mut cursor = next["result"]["next_byte_offset"].as_u64();
    let mut last = offset;
    while let Some(next_offset) = cursor {
        let page = request(
            "read.continue",
            json!({"review_id":id,"offset":next_offset}),
        );
        assert_eq!(page["result"]["byte_offset"], next_offset);
        assert_eq!(page["result"]["revision"], first["result"]["revision"]);
        last = next_offset;
        cursor = page["result"]["next_byte_offset"].as_u64();
    }
    assert_eq!(
        request("read.continue", json!({"review_id":id,"offset":last}))["error"]["code"],
        "stale_read_review"
    );

    let review = request("read.prepare", args.clone());
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id":id}));
    let offset = &first["result"]["next_byte_offset"];
    assert_eq!(
        request(
            "read.continue",
            json!({"review_id":id,"offset":offset,"page":2})
        )["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        request("read.continue", json!({"review_id":id,"offset":offset}))["error"]["code"],
        "stale_read_review"
    );

    let review = request("read.prepare", args);
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id":id}));
    image.push(7);
    fs::write(&path, &image).unwrap();
    let changed = request(
        "read.continue",
        json!({"review_id":id,"offset":first["result"]["next_byte_offset"]}),
    );
    assert_eq!(changed["error"]["code"], "stale_read_review");
    assert!(changed.get("result").is_none());
    drop(input);
    assert!(child.wait().unwrap().success());
}

#[test]
fn visual_permission_is_independent_and_blocks_implicit_attachments() {
    let work = Workspace::new();
    fs::write(work.0.join("note.txt"), "fixture text\n").unwrap();
    let mut image = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    image.resize(64, 0x35);
    fs::write(work.0.join("visual.png"), image).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0).env_clear()
        .env("HARMONY_PERMISSION_RULES", r#"{"rules":[{"action":"read","resource":"*","effect":"allow"},{"action":"view","resource":"*","effect":"deny"}]}"#)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let requests = [
        ("read.file", json!({"path":"note.txt","view":"text"})),
        ("read.file", json!({"path":"visual.png","view":"image"})),
        ("read.file", json!({"path":"visual.png"})),
        (
            "read.prepare",
            json!({"path":"visual.png","view":"image","page":0}),
        ),
        ("read.prepare", json!({"path":"visual.png","view":"image"})),
    ];
    for (i, (operation, params)) in requests.into_iter().enumerate() {
        writeln!(
            input,
            "{}",
            json!({"id":i.to_string(),"version":1,"operation":operation,"params":params})
        )
        .unwrap();
    }
    drop(input);
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let answers: Vec<Value> = String::from_utf8(result.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers.len(), 5);
    assert_eq!(answers[0]["result"]["content"], "fixture text\n");
    for index in [1, 2, 4] {
        assert_eq!(answers[index]["error"]["code"], "permission_denied");
        assert!(answers[index].get("result").is_none());
    }
    assert_eq!(answers[3]["error"]["code"], "invalid_request");
}

#[test]
fn delegation_uses_only_plain_text_and_never_reuses_a_saved_read_grant() {
    let work = Workspace::new();
    let root = work.0.canonicalize().unwrap();
    fs::write(root.join("public.txt"), "allowed snapshot").unwrap();
    fs::write(root.join("review.txt"), "not delegated").unwrap();
    fs::write(root.join("worker-only.txt"), "worker fixture").unwrap();
    fs::write(root.join("oversize.txt"), "x".repeat(4097)).unwrap();
    fs::write(root.join("binary.txt"), b"bad\0bytes").unwrap();
    symlink(root.join("public.txt"), root.join("alias.txt")).unwrap();
    let policy = json!({
        "profile":"primary", "secondary_baseline":"project-base",
        "profiles":{"project-base":[
            {"action":"read","resource":"*","effect":"allow"}
        ],"primary":[
            {"action":"delegate","resource":"reader","effect":"ask"},
            {"action":"read","resource":"*","effect":"allow"},
            {"action":"read","resource":"review.txt","effect":"ask"},
            {"action":"read","resource":"worker-only.txt","effect":"deny"}
        ]},
        "saved":[{"project":root,"profile":"primary","action":"read","resource":"review.txt"}]
    });
    let call = |operation: &str,
                path: &str,
                agent: Option<&str>,
                bind_identity: bool,
                limits: Option<Value>| {
        let mut params = json!({"path":path});
        if let Some(agent) = agent {
            params["agent"] = json!(agent);
            if bind_identity {
                params["bind_identity"] = json!(true);
            }
        }
        if let Some(limits) = limits {
            params["secondary"] = limits;
        }
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&root)
            .env("HARMONY_READ_ROOT", &root)
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({
                "id":"test","version":1,"operation":operation,"params":params
            })
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    assert_eq!(
        call("read.file", "review.txt", None, false, None)["result"]["content"],
        "not delegated"
    );
    assert_eq!(
        call("read.delegated", "public.txt", Some("reader"), false, None)["result"]["text"],
        "allowed snapshot"
    );
    assert_eq!(
        call("read.file", "worker-only.txt", None, false, None)["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        call(
            "read.delegated",
            "worker-only.txt",
            Some("reader"),
            false,
            None
        )["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        call(
            "read.delegated",
            "worker-only.txt",
            Some("reader"),
            false,
            Some(json!({}))
        )["result"]["text"],
        "worker fixture"
    );
    assert_eq!(
        call(
            "read.delegated",
            "worker-only.txt",
            Some("reader"),
            false,
            Some(json!({"deny":[{"action":"read","resource":"worker-only.txt"}]}))
        )["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        call(
            "read.delegated",
            "public.txt",
            Some("reader"),
            false,
            Some(Value::Null)
        )["error"]["code"],
        "invalid_request"
    );
    let before = call("read.delegated", "public.txt", Some("reader"), true, None);
    fs::write(root.join("replacement.txt"), "allowed snapshot").unwrap();
    fs::rename(root.join("replacement.txt"), root.join("public.txt")).unwrap();
    let after = call("read.delegated", "public.txt", Some("reader"), true, None);
    assert_eq!(before["result"]["text"], after["result"]["text"]);
    assert_ne!(before["result"]["identity"], after["result"]["identity"]);
    for (path, agent, code) in [
        ("review.txt", "reader", "permission_required"),
        ("public.txt", "different", "permission_denied"),
        ("oversize.txt", "reader", "limit_exceeded"),
        ("binary.txt", "reader", "unsupported_type"),
        ("alias.txt", "reader", "unsafe_path"),
        ("../public.txt", "reader", "invalid_request"),
    ] {
        assert_eq!(
            call("read.delegated", path, Some(agent), false, None)["error"]["code"],
            code,
            "{path}"
        );
    }
}

#[test]
fn raster_preparation_checks_dimensions_and_only_delivers_prepared_bytes() {
    let work = Workspace::new();
    let image = |args: &[&str]| {
        let bytes = Command::new("/usr/bin/magick").args(args).output().unwrap();
        assert!(bytes.status.success());
        bytes.stdout
    };
    fs::write(
        work.0.join("wide"),
        image(&[
            "-size",
            "1200x600",
            "xc:none",
            "-fill",
            "red",
            "-draw",
            "rectangle 0,0 100,100",
            "png:-",
        ]),
    )
    .unwrap();
    let standard = work.call(json!({"path":"wide","view":"image"}))["result"].clone();
    let high = work.call(json!({"path":"wide","view":"image","detail":"high"}))["result"].clone();
    assert_eq!(
        standard["raster"],
        json!({"source_width":1200,"source_height":600,"width":960,"height":480,"detail":"standard"})
    );
    assert_eq!(
        high["raster"],
        json!({"source_width":1200,"source_height":600,"width":1200,"height":600,"detail":"high"})
    );
    assert_ne!(standard["revision"], high["revision"]);
    fs::write(
        work.0.join("too-wide"),
        image(&["-size", "8193x1", "xc:red", "png:-"]),
    )
    .unwrap();
    assert_eq!(
        work.call(json!({"path":"too-wide","view":"image"}))["error"]["code"],
        "image_dimensions_limit"
    );
    fs::write(work.0.join("truncated"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR").unwrap();
    assert_eq!(
        work.call(json!({"path":"truncated","view":"image"}))["error"]["code"],
        "invalid_image"
    );
    assert_eq!(
        work.call(json!({"path":"wide","view":"text","detail":"high"}))["error"]["code"],
        "invalid_request"
    );

    let jpeg = image(&["-size", "32x24", "xc:red", "jpeg:-"]);
    let mut oriented = jpeg[..2].to_vec();
    // Minimal EXIF IFD with Orientation=6 (90 degrees clockwise).
    oriented.extend_from_slice(
        b"\xff\xe1\x00\x22Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0",
    );
    oriented.extend_from_slice(&jpeg[2..]);
    fs::write(work.0.join("rotated"), oriented).unwrap();
    let rotated = work.call(json!({"path":"rotated","view":"image"}));
    assert_eq!(
        rotated["result"]["raster"],
        json!({"source_width":32,"source_height":24,"width":24,"height":32,"detail":"standard"}),
        "{rotated}"
    );

    for (format, source, output) in [
        ("jpeg:-", "image/jpeg", "image/jpeg"),
        ("gif:-", "image/gif", "image/png"),
        ("webp:-", "image/webp", "image/png"),
    ] {
        fs::write(
            work.0.join("encoded"),
            image(&["-size", "32x24", "xc:red", format]),
        )
        .unwrap();
        let result = work.call(json!({"path":"encoded","view":"image"}));
        assert_eq!(result["result"]["source_mime"], source, "{result}");
        assert_eq!(result["result"]["mime"], output);
        assert_eq!(result["result"]["raster"]["width"], 32);
    }
}

#[test]
fn delivery_rechecks_project_relative_policy_without_opening_content() {
    let work = Workspace::new();
    let cwd = work.0.join("subdir");
    fs::create_dir(&cwd).unwrap();
    // No source files are needed: this route checks the current policy only.
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&cwd)
        .env_clear()
        .env("HARMONY_READ_ROOT", &work.0)
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[
            {"action":"view","resource":"subdir/review.png","effect":"ask"},
            {"action":"view","resource":"subdir/deny.png","effect":"deny"},
            {"action":"read","resource":"subdir/restricted","effect":"deny"}
        ]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut input = child.stdin.take().unwrap();
        for (index, (path, reviewed)) in [
            ("./review.png", true),
            ("review.png", false),
            ("deny.png", true),
            ("restricted/photo.png", true),
            ("sftp-config.json", true),
        ]
        .into_iter()
        .enumerate()
        {
            writeln!(
                input,
                "{}",
                json!({"id":index.to_string(),"version":1,"operation":"read.check_delivery",
                       "params":{"path":path,"view":"image","reviewed":reviewed}})
            )
            .unwrap();
        }
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let answers: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers.len(), 5);
    assert_eq!(answers[0]["result"], json!({"checked":true}));
    for (response, code) in answers[1..].iter().zip([
        "permission_required",
        "permission_denied",
        "permission_denied",
        "sensitive_path",
    ]) {
        assert_eq!(response["error"]["code"], code);
        assert!(response.get("result").is_none());
    }
}

#[test]
fn rejects_conflicting_visual_options_before_opening_or_requesting_review() {
    let work = Workspace::new();
    for operation in ["read.file", "read.prepare"] {
        for params in [
            json!({"path":"missing.docx", "view":"image", "page":1, "image_index":1}),
            json!({"path":"missing.png", "view":"image", "page":1, "detail":"high"}),
        ] {
            assert_eq!(
                work.operation(operation, params)["error"]["code"],
                "invalid_request"
            );
        }
    }
}

#[test]
fn delegated_png_preview_requires_project_and_current_read_and_view() {
    let work = Workspace::new();
    let render = |color: &str| {
        let result = Command::new("/usr/bin/magick")
            .args(["-size", "16x16", &format!("xc:{color}"), "png:-"])
            .output()
            .unwrap();
        assert!(result.status.success());
        result.stdout
    };
    fs::write(work.0.join("approved.png"), render("red")).unwrap();
    fs::write(work.0.join("text.png"), b"synthetic text").unwrap();
    fs::write(work.0.join("large.png"), vec![0; 2 * 1024 * 1024 + 1]).unwrap();
    symlink(work.0.join("approved.png"), work.0.join("link.png")).unwrap();
    let call = |path: &str, limits: Value, enabled: bool, rooted: bool, view: &str| {
        let policy = json!({
            "profile":"primary",
            "secondary_baseline":"baseline",
            "profiles":{
                "primary":[{"action":"delegate","resource":"fixture","effect":"allow"}],
                "baseline":[
                    {"action":"read","resource":"*","effect":"allow"},
                    {"action":"view","resource":"*","effect":view}
                ]
            }
        });
        let mut command = Command::new(env!("CARGO_BIN_EXE_harmony"));
        command
            .current_dir(&work.0)
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .env(
                "HARMONY_SECONDARY_IMAGE_PREVIEW",
                if enabled { "1" } else { "0" },
            )
            .env_remove("HARMONY_READ_ROOT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if rooted {
            command.env("HARMONY_READ_ROOT", &work.0);
        }
        let mut child = command.spawn().unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({
                "id":"fixture","version":1,"operation":"read.delegated_image",
                "params":{"path":path,"agent":"fixture","secondary":limits}
            })
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert!(output.stdout.len() <= 65_537);
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };

    for (path, limits, enabled, rooted, view, error) in [
        (
            "approved.png",
            json!({}),
            false,
            true,
            "allow",
            "permission_denied",
        ),
        (
            "approved.png",
            json!({}),
            true,
            false,
            "allow",
            "workspace_required",
        ),
        (
            "approved.png",
            Value::Null,
            true,
            true,
            "allow",
            "invalid_request",
        ),
        (
            "approved.png",
            json!({}),
            true,
            true,
            "deny",
            "permission_denied",
        ),
        (
            "approved.png",
            json!({}),
            true,
            true,
            "ask",
            "permission_denied",
        ),
        (
            "approved.png",
            json!({"deny":[{"action":"read","resource":"approved.png"}]}),
            true,
            true,
            "allow",
            "permission_denied",
        ),
        (
            "./approved.png",
            json!({}),
            true,
            true,
            "allow",
            "invalid_request",
        ),
        ("link.png", json!({}), true, true, "allow", "unsafe_path"),
        (
            "text.png",
            json!({}),
            true,
            true,
            "allow",
            "unsupported_type",
        ),
        (
            "large.png",
            json!({}),
            true,
            true,
            "allow",
            "image_too_large",
        ),
    ] {
        assert_eq!(
            call(path, limits, enabled, rooted, view)["error"]["code"],
            error,
            "{path}"
        );
    }
    let first = call("approved.png", json!({}), true, true, "allow");
    assert_eq!(
        first["result"]["kind"], "delegated_image_preview",
        "{first}"
    );
    assert_eq!(first["result"]["mime"], "image/png");
    assert!(
        first["result"]["data"]
            .as_str()
            .unwrap()
            .starts_with("iVBORw0KGgo")
    );
    fs::write(work.0.join("approved.png"), render("blue")).unwrap();
    let second = call("approved.png", json!({}), true, true, "allow");
    assert_eq!(
        second["result"]["kind"], "delegated_image_preview",
        "{second}"
    );
    for entry in ["revision", "source_sha256", "preview_sha256", "data"] {
        assert_ne!(first["result"][entry], second["result"][entry], "{entry}");
    }
}
