#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Scratch(PathBuf);

impl Scratch {
    fn new(prefix: &str) -> Self {
        for n in 0..100 {
            let path = std::env::temp_dir().join(format!(
                "harmony-review-{prefix}-{}-{n}",
                std::process::id()
            ));
            match fs::DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => return Self(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("could not create fixture directory: {error}"),
            }
        }
        panic!("could not allocate fixture directory");
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Connection {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Connection {
    fn frame(&mut self, frame: &str) -> Value {
        writeln!(self.input.as_mut().unwrap(), "{frame}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn request(&mut self, operation: &str, params: Value) -> Value {
        let mut request = json!({"id":"fixture","version":1,"operation":operation});
        if !params.is_null() {
            request["params"] = params;
        }
        self.frame(&request.to_string())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        drop(self.input.take());
        let _ = self.child.wait();
    }
}

#[test]
fn external_review_is_one_use_and_local_to_one_stream() {
    let scratch = Scratch::new("text");
    let home = scratch.0.join("home");
    let project = scratch.0.join("project");
    let references = scratch.0.join("references");
    for dir in [&home, &project, &references] {
        fs::create_dir(dir).unwrap();
    }
    fs::write(references.join("note.txt"), "reference fixture").unwrap();
    let references = references.canonicalize().unwrap();
    let policy = json!({
        "profile":"reader",
        "profiles":{"reader":[
            {"action":"external_directory","resource":references,"effect":"ask"},
            {"action":"read","resource":references,"effect":"allow"},
            {"action":"read","resource":references.join("note.txt"),"effect":"allow"}
        ]}
    });
    let connect = |policy: &Value, pilot: bool| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", &project)
            .env("HARMONY_EXTERNAL_READ_ROOT", &references)
            .env(
                "HARMONY_EXTERNAL_DIRECTORY_PILOT",
                if pilot { "1" } else { "0" },
            )
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .current_dir(&project)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().unwrap());
        Connection {
            child,
            input,
            output,
        }
    };
    let mut legacy = connect(&policy, false);
    let preview = legacy.request("external.prepare", json!({"path":"note.txt"}));
    assert_eq!(preview["status"], "ok", "{preview}");
    assert!(preview["result"].get("directory_scope").is_none());
    assert!(preview["result"].get("standing").is_some());
    let mut primary = connect(&policy, true);
    let prepare = |client: &mut Connection| {
        let preview = client.request("external.prepare", json!({"path":"note.txt"}));
        assert_eq!(preview["status"], "ok", "{preview}");
        assert!(preview["result"].get("text").is_none());
        let scope = &preview["result"]["directory_scope"];
        assert_eq!(scope["project"], json!(project));
        assert!(scope["project_identity"].as_str().unwrap().contains(':'));
        assert_eq!(scope["root_identity"], preview["result"]["root_identity"]);
        json!({"path":"note.txt","approval":preview["result"]["approval"]})
    };
    let params = prepare(&mut primary);
    let mut other = connect(&policy, true);
    assert_eq!(
        other.request("external.read", params.clone())["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        primary.request("external.read", params.clone())["result"]["text"],
        "reference fixture"
    );
    assert_eq!(
        primary.request("external.read", params)["error"]["code"],
        "external_changed"
    );

    for intervening in ["invalid_frame", "capabilities"] {
        let params = prepare(&mut primary);
        if intervening == "invalid_frame" {
            assert_eq!(primary.frame("invalid")["error"]["code"], "invalid_request");
        } else {
            assert_eq!(primary.request(intervening, Value::Null)["status"], "ok");
        }
        assert_eq!(
            primary.request("external.read", params)["error"]["code"],
            "external_changed"
        );
    }

    let old = prepare(&mut primary);
    let current = prepare(&mut primary);
    assert_ne!(old["approval"], current["approval"]);
    assert_eq!(
        primary.request("external.read", old)["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        primary.request("external.read", current)["error"]["code"],
        "external_changed"
    );
    for (field, effect) in [("force_ask", "ask"), ("no_save", "deny")] {
        let mut managed = policy.clone();
        managed[field] =
            json!([{"action":"external_directory","resource":references,"effect":effect}]);
        let mut channel = connect(&managed, true);
        let preview = channel.request("external.prepare", json!({"path":"note.txt"}));
        assert_eq!(preview["status"], "ok", "{preview}");
        assert!(preview["result"].get("directory_scope").is_none());
        assert!(preview["result"].get("standing").is_none());
        assert!(preview["result"].get("text").is_none());
    }
}

#[test]
fn private_raster_review_keeps_exact_file_and_separate_view_policy() {
    const OP: &str = "attachment.external_raster";
    let scratch = Scratch::new("raster");
    let home = scratch.0.join("home");
    let project = home.join("project");
    let photos = home.join("photos");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&photos).unwrap();
    fs::write(photos.join("fixture.png"), "not an image").unwrap();
    fs::write(photos.join("other.png"), "separate fixture").unwrap();
    std::os::unix::fs::symlink("fixture.png", photos.join("link.png")).unwrap();
    let spawn = |private: bool, view: bool| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_harmony"));
        if private {
            command.arg("--operator-external-raster");
        }
        let policy = json!({"profile":"operator","profiles":{"operator":[
            {"action":"external_directory","resource":photos,"effect":"ask"},
            {"action":"read","resource":"*","effect":"allow"},
            {"action":"view","resource":"*","effect":if view {"ask"} else {"deny"}}
        ]}});
        let mut child = command
            .env_clear()
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", &project)
            .env("HARMONY_EXTERNAL_READ_ROOT", &photos)
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .current_dir(&project)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().unwrap());
        Connection {
            child,
            input,
            output,
        }
    };
    let prepare = |conn: &mut Connection, path: &str| {
        conn.request(OP, json!({"action":"prepare", "path":path}))
    };
    let read = |conn: &mut Connection, path: &str, token: &Value| {
        conn.request(OP, json!({"action":"read", "path":path, "approval":token}))
    };
    let mut public = spawn(false, true);
    assert_eq!(prepare(&mut public, "fixture.png")["status"], "error");

    let mut denied = spawn(true, false);
    assert_eq!(
        prepare(&mut denied, "fixture.png")["error"]["code"],
        "permission_denied"
    );
    let mut one = spawn(true, true);
    let mut other = spawn(true, true);
    assert_eq!(prepare(&mut one, "link.png")["status"], "error");
    assert_eq!(prepare(&mut one, "../project/file.png")["status"], "error");
    let preview = prepare(&mut one, "fixture.png");
    assert_eq!(preview["status"], "ok", "{preview}");
    let token = &preview["result"]["approval"];
    assert!(!token.as_str().unwrap().is_empty());
    assert_eq!(preview["result"].as_object().unwrap().len(), 3);
    assert_eq!(
        read(&mut other, "fixture.png", token)["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        read(&mut one, "other.png", token)["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        read(&mut one, "fixture.png", token)["error"]["code"],
        "external_changed"
    );
    let token = prepare(&mut one, "fixture.png")["result"]["approval"].clone();
    assert_eq!(
        read(&mut one, "fixture.png", &token)["error"]["code"],
        "external_image_required"
    );
    assert_eq!(
        read(&mut one, "fixture.png", &token)["error"]["code"],
        "external_changed"
    );
    let token = prepare(&mut one, "fixture.png")["result"]["approval"].clone();
    fs::write(photos.join("fixture.png"), "content changed after prepare").unwrap();
    assert_eq!(
        read(&mut one, "fixture.png", &token)["error"]["code"],
        "external_changed"
    );
    // Exercise the actual private CLI and its normal renderer, not a mocked frame.
    let pixel: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
        0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 88, 229, 162, 4, 0,
        2, 172, 1, 17, 193, 248, 248, 227, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];
    fs::write(photos.join("pixel.png"), pixel).unwrap();
    let token = prepare(&mut one, "pixel.png")["result"]["approval"].clone();
    let frame = read(&mut one, "pixel.png", &token);
    assert_eq!(frame["status"], "ok", "{frame}");
    assert_eq!(frame["result"]["source_mime"], "image/png");
    assert_eq!(frame["result"]["raster"]["width"], 1);
    assert_eq!(frame["result"]["next_byte_offset"], Value::Null);
    assert!(
        frame["result"]["data"]
            .as_str()
            .unwrap()
            .starts_with("iVBOR")
    );
    let check = json!({"action":"check", "path":"pixel.png", "approval":token});
    assert_eq!(one.request(OP, check.clone())["result"]["checked"], true);
    assert_eq!(one.request(OP, check)["error"]["code"], "external_changed");

    // A seeded color grid keeps the normalized PNG larger than one JSONL frame.
    let mut ppm = b"P6\n160 160\n255\n".to_vec();
    let mut seed = 17u32;
    for _ in 0..(160 * 160 * 3) {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        ppm.push((seed >> 24) as u8);
    }
    fs::write(photos.join("grid.ppm"), ppm).unwrap();
    assert!(
        Command::new("/usr/bin/magick")
            .current_dir(&photos)
            .args(["grid.ppm", "png24:grid.png"])
            .status()
            .unwrap()
            .success()
    );
    let token = prepare(&mut one, "grid.png")["result"]["approval"].clone();
    let mut frame = read(&mut one, "grid.png", &token);
    assert_eq!(frame["status"], "ok", "{frame}");
    let total = frame["result"]["total_bytes"].as_u64().unwrap();
    let revision = frame["result"]["revision"].clone();
    let mut expected_offset = 0;
    let mut pages = 0;
    loop {
        let part = &frame["result"];
        assert_eq!(part["byte_offset"], expected_offset);
        assert_eq!(part["revision"], revision);
        assert_eq!(part["total_bytes"], total);
        let next = part["next_byte_offset"].as_u64().unwrap_or(total);
        assert!(next > expected_offset && next <= total);
        assert_eq!(
            part["data"].as_str().unwrap().len() as u64,
            4 * (next - expected_offset).div_ceil(3)
        );
        pages += 1;
        if next == total {
            break;
        }
        expected_offset = next;
        frame = one.request(
            OP,
            json!({"action":"next", "path":"grid.png", "approval":token,"offset":next}),
        );
        assert_eq!(frame["status"], "ok", "{frame}");
    }
    assert!(pages > 1);
    assert_eq!(
        one.request(
            OP,
            json!({"action":"check", "path":"grid.png", "approval":token})
        )["result"]["checked"],
        true
    );
}
