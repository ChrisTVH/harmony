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
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"id":"read-test","version":1,"operation":"read.file","params":params})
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

#[test]
fn enforces_frame_budget_and_rejects_an_image_changed_between_pages() {
    let work = Workspace::new();
    let path = work.0.join("screenshot.txt");
    // A PNG header is enough for MIME routing; real PNG decoding is tested through Pi.
    let mut image = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    image.resize(100_000, 0x19);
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
        .set_len(2_097_153)
        .unwrap();
    assert_eq!(
        work.call(json!({"path":"screenshot.txt"}))["error"]["code"],
        "image_too_large"
    );
}
