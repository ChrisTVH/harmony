//! Per-job public artifact mirror. No host network namespace or proxy credentials are shared.
mod bridge;
mod origins;
mod registry;
#[cfg(test)]
mod tests;
pub use bridge::run as run_bridge;
pub(crate) use origins::validate;

use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs::{self, File},
    io,
    os::{
        fd::{AsRawFd, RawFd},
        unix::{fs::DirBuilderExt, net::UnixListener},
    },
    path::PathBuf,
    process::Command,
    sync::Arc,
    thread,
    time::Duration,
};
pub(crate) struct Broker {
    dir: PathBuf,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    exe: File,
    index: usize,
}
impl Drop for Broker {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        let _ = fs::remove_file(self.dir.join("socket"));
        let _ = fs::remove_dir(&self.dir);
    }
}
impl Broker {
    pub(crate) fn start(origins: &[String], timeout: Duration) -> io::Result<Self> {
        validate(origins)?;
        if origins.is_empty() {
            return Err(origins::denied());
        }
        let exe = File::open("/proc/self/exe")?;
        let mut random = [0; 16];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| io::Error::other("entropy unavailable"))?;
        let name = format!("/tmp/harmony-registry-{:032x}", u128::from_le_bytes(random));
        let dir = PathBuf::from(name);
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let broker = Self {
            dir,
            stop: Some(tx),
            exe,
            index: origins
                .iter()
                .position(|s| s == "https://registry.npmjs.org")
                .unwrap_or(0),
        };
        let socket = UnixListener::bind(broker.dir.join("socket"))?;
        socket.set_nonblocking(true)?;
        let origins = Arc::new(origins.to_owned());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        thread::Builder::new()
            .name("terminal-registry".into())
            .spawn(move || {
                runtime.block_on(async {
                    let Ok(listener) = tokio::net::UnixListener::from_std(socket) else {
                        return;
                    };
                    let mut tasks = tokio::task::JoinSet::new();
                    let handler = async {
                        let mut served = 0;
                        let budget =
                            Arc::new(std::sync::atomic::AtomicUsize::new(64 * 1024 * 1024));
                        loop {
                            while tasks.try_join_next().is_some() {}
                            // Leave additional connections in the bounded kernel backlog rather than
                            // aborting ordinary package-manager fanout at the fourth request.
                            if tasks.len() >= 4 {
                                let _ = tasks.join_next().await;
                                continue;
                            }
                            let Ok((stream, _)) = listener.accept().await else {
                                break;
                            };
                            if served >= 256 {
                                drop(stream);
                                continue;
                            }
                            served += 1;
                            let origins = origins.clone();
                            let budget = budget.clone();
                            tasks.spawn(async move {
                                let scope = origins.clone();
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(25),
                                    registry::serve(stream, &origins, |url, head| async move {
                                        registry::get(&url, head, &scope, &budget).await
                                    }),
                                )
                                .await;
                            });
                        }
                    };
                    // No DNS or HTTP task survives shutdown or the command deadline.
                    let mut handler = Box::pin(handler);
                    let mut stop = Box::pin(tokio::time::timeout(timeout, rx));
                    std::future::poll_fn(|cx| {
                        use std::future::Future;
                        if stop.as_mut().poll(cx).is_ready() || handler.as_mut().poll(cx).is_ready()
                        {
                            std::task::Poll::Ready(())
                        } else {
                            std::task::Poll::Pending
                        }
                    })
                    .await;
                });
                runtime.shutdown_background();
            })?;
        Ok(broker)
    }
    pub(crate) fn configure(&self, b: &mut Command, pass: &mut Vec<RawFd>) {
        let fd = self.exe.as_raw_fd();
        pass.push(fd);
        b.args([
            "--dir",
            "/run",
            "--dir",
            "/run/harmony-registry",
            "--ro-bind",
        ])
        .arg(self.dir.join("socket"))
        .arg(bridge::SOCKET);
        b.arg("--ro-bind")
            .arg(format!("/proc/self/fd/{fd}"))
            .arg("/run/harmony-registry/bridge");
        let registry = registry::local(self.index);
        for k in [
            "HARMONY_REGISTRY_URL",
            "npm_config_registry",
            "NPM_CONFIG_REGISTRY",
            "BUN_CONFIG_REGISTRY",
        ] {
            b.args(["--setenv", k, &registry]);
        }
        b.args([
            "--setenv",
            "npm_config_maxsockets",
            "4",
            "--setenv",
            "npm_config_audit",
            "false",
            "--setenv",
            "npm_config_fund",
            "false",
            "--setenv",
            "npm_config_ignore_scripts",
            "true",
        ]);
    }
}
