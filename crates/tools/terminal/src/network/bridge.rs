//! Private in-namespace HTTP adapter. The sole peer is the per-command Unix socket.
use std::{
    ffi::OsString,
    io,
    net::TcpListener,
    os::unix::net::UnixStream,
    process::Command,
    sync::Arc,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
};

pub const ADDRESS: &str = "127.0.0.1:31872";
pub(super) const SOCKET: &str = "/run/harmony-registry/socket";

pub fn run(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let _ = args.next();
    let _ = args.next();
    let shell = args
        .next()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    if shell != "/bin/sh" && shell != "/bin/bash" {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    use std::os::unix::fs::FileTypeExt;
    if !std::fs::symlink_metadata(SOCKET)?.file_type().is_socket() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // Bind before starting the command so its first package request cannot race startup.
    let listener = TcpListener::bind(ADDRESS)?;
    let workers = Arc::new(AtomicUsize::new(0));
    thread::Builder::new().spawn(move || {
        for incoming in listener.incoming() {
            let Ok(mut client) = incoming else { break };
            if workers.fetch_add(1, Ordering::SeqCst) >= 8 {
                workers.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let count = workers.clone();
            if thread::Builder::new()
                .spawn(move || {
                    let _ = (|| -> io::Result<()> {
                        let mut peer = UnixStream::connect(SOCKET)?;
                        client.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
                        // Only a small HTTP request head is accepted; never relay opaque tunnels or request bodies.
                        use std::io::{Read, Write};
                        let mut head = Vec::new();
                        let mut buf = [0u8; 1024];
                        while head.len() < 8192 && !head.windows(4).any(|s| s == b"\r\n\r\n") {
                            let n = client.read(&mut buf)?;
                            if n == 0 {
                                return Ok(());
                            }
                            head.extend_from_slice(&buf[..n]);
                        }
                        peer.write_all(&head)?;
                        peer.shutdown(std::net::Shutdown::Write)?;
                        io::copy(&mut peer, &mut client)?;
                        Ok(())
                    })();
                    count.fetch_sub(1, Ordering::SeqCst);
                })
                .is_err()
            {
                workers.fetch_sub(1, Ordering::SeqCst);
            }
        }
    })?;
    let status = Command::new(shell).args(args).status()?;
    std::process::exit(status.code().unwrap_or(1))
}
