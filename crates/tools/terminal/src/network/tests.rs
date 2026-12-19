//! The upstream fixture replaces only the public server; real npm, mirror, and Bubblewrap are used.
use super::*;
use crate::isolation::{Selection, Toolchain};
use crate::workdir::Workspace;
use std::{ffi::OsString, os::unix::process::CommandExt, path::Path, sync::Mutex};

#[test]
fn package_manager_worker() {
    if std::env::var_os("HARMONY_FIXTURE_PACKAGE_WORKER").is_none() {
        return;
    }
    const INSTALL: &str = r#"set -eu
        cd /tmp/harmony
        mkdir npm-test && cd npm-test
        printf '{}' > package.json
        npm install --fetch-retries=0 --ignore-scripts --no-audit --no-fund --registry "$HARMONY_REGISTRY_URL" harmony-fixture@1.0.0
        test -f node_modules/harmony-fixture/package.json
        if command -v bun >/dev/null; then
            mkdir /tmp/harmony/bun-test && cd /tmp/harmony/bun-test
            printf '{"dependencies":{"harmony-fixture":"1.0.0"}}' > package.json
            bun install --ignore-scripts --registry "$HARMONY_REGISTRY_URL" --cache-dir /tmp/harmony/bun-cache
            test -f node_modules/harmony-fixture/package.json
            printf 'verified bun registry install\n'
        fi
        test ! -e /tmp/postinstall"#;
    bridge::run(
        [
            "bridge",
            "--terminal-registry-bridge",
            "/bin/sh",
            "-c",
            INSTALL,
        ]
        .into_iter()
        .map(OsString::from),
    )
    .unwrap()
}

#[test]
fn package_manager_installs_from_private_mirror_with_fixture_upstream() {
    if !Path::new("/usr/bin/npm").is_file() || !Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut rnd = [0; 16];
    SystemRandom::new().fill(&mut rnd).unwrap();
    let dir = PathBuf::from(format!(
        "/tmp/harmony-npm-fixture-{:032x}",
        u128::from_le_bytes(rnd)
    ));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let broker = Broker {
        dir,
        stop: None,
        exe: File::open("/proc/self/exe").unwrap(),
        index: 0,
    };
    let socket = UnixListener::bind(broker.dir.join("socket")).unwrap();
    socket.set_nonblocking(true).unwrap();
    let scope = vec!["https://registry.npmjs.org".to_string()];
    let seen = Arc::new(Mutex::new(Vec::new()));
    let worker_seen = seen.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let worker = thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let listener = tokio::net::UnixListener::from_std(socket).unwrap();
            let mut work = Box::pin(async {
                while let Ok((stream, _)) = listener.accept().await {
                    let seen_ref = &worker_seen;
                    let scope_ref = &scope;
                    let _ = registry::serve(stream, &scope, |url, _| async move {
                        seen_ref.lock().unwrap().push(url.to_string());
                        match url.path() {
                            "/harmony-fixture" => Ok(registry::Reply {
                                status: 200,
                                kind: "application/json",
                                body: registry::metadata(METADATA.as_bytes().to_vec(), scope_ref)?,
                            }),
                            "/harmony-fixture/-/fixture.tgz" => Ok(registry::Reply {
                                status: 200,
                                kind: "application/octet-stream",
                                body: PACKAGE.to_vec(),
                            }),
                            _ => Err(origins::denied()),
                        }
                    })
                    .await;
                }
            });
            let mut stop = Box::pin(rx);
            std::future::poll_fn(|cx| {
                use std::future::Future;
                if stop.as_mut().poll(cx).is_ready() || work.as_mut().poll(cx).is_ready() {
                    std::task::Poll::Ready(())
                } else {
                    std::task::Poll::Pending
                }
            })
            .await;
        });
    });
    let workspace = Workspace::open(broker.dir.clone()).unwrap();
    let selected = Selection::parse(None, Toolchain::System).unwrap();
    let snapshot = selected.snapshot(&workspace, vec![]).unwrap();
    let cwd = workspace.resolve(Path::new(".")).unwrap();
    let (mut cmd, pass) = snapshot.command(&cwd, false, Some(&broker));
    cmd.env_clear().args(["/bin/sh","-c","export HARMONY_FIXTURE_PACKAGE_WORKER=1; exec /run/harmony-registry/bridge --exact network::tests::package_manager_worker --nocapture --test-threads=1"]);
    // SAFETY: the borrowed descriptors stay owned by snapshot/broker until spawn returns.
    unsafe {
        cmd.pre_exec(move || {
            for fd in &pass {
                if libc::fcntl(*fd, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let out = cmd.output().unwrap();
    let _ = tx.send(());
    worker.join().unwrap();
    assert!(
        out.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if String::from_utf8_lossy(&out.stdout).contains("verified bun registry install") {
        eprintln!("Verified Bun registry installation in the isolated namespace.");
    }
    let requests = seen.lock().unwrap();
    for suffix in ["/harmony-fixture", "/harmony-fixture/-/fixture.tgz"] {
        assert!(
            requests
                .iter()
                .any(|s| s == &format!("https://registry.npmjs.org{suffix}")),
            "{requests:?}"
        );
    }
}

const METADATA: &str = r#"{"name":"harmony-fixture","dist-tags":{"latest":"1.0.0"},"versions":{"1.0.0":{"name":"harmony-fixture","version":"1.0.0","scripts":{"postinstall":"touch /tmp/postinstall"},"dist":{"tarball":"https://registry.npmjs.org/harmony-fixture/-/fixture.tgz","integrity":"sha512-BvlNrOsYGEHnJZdln3D3CWQ0CCrXA/eWeIwKNSfKhN2pBsDq+gjRM1sdfbX1A4y0XlkUpf45PQVHhz8CKpfy9w=="}}}}"#;
const PACKAGE: &[u8] = &[
    31, 139, 8, 0, 0, 0, 0, 0, 0, 255, 237, 207, 193, 10, 194, 48, 12, 198, 241, 61, 138, 228, 172,
    91, 166, 162, 176, 183, 41, 99, 234, 212, 181, 165, 237, 68, 25, 190, 187, 160, 32, 34, 30, 69,
    69, 254, 191, 203, 23, 146, 67, 18, 111, 234, 157, 89, 55, 133, 191, 101, 190, 141, 206, 102,
    111, 166, 170, 186, 152, 207, 175, 169, 170, 207, 169, 229, 108, 121, 175, 175, 253, 178, 92,
    76, 151, 217, 72, 223, 125, 200, 43, 125, 76, 38, 100, 250, 145, 93, 63, 104, 16, 107, 186, 70,
    42, 217, 152, 208, 57, 123, 154, 172, 218, 99, 234, 67, 35, 99, 57, 52, 33, 182, 206, 74, 37,
    101, 174, 185, 202, 88, 98, 29, 90, 159, 162, 84, 131, 120, 23, 83, 107, 99, 50, 251, 189, 84,
    146, 92, 95, 111, 70, 69, 234, 124, 241, 56, 56, 159, 191, 253, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 252, 173, 11, 169, 202, 56, 254, 0, 40, 0, 0,
];
