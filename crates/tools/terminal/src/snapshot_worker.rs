//! A bounded snapshot task must never stop process monitoring.

use std::{
    io,
    sync::mpsc::{RecvTimeoutError, sync_channel},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct SnapshotWorker {
    worker: Option<JoinHandle<()>>,
}

impl SnapshotWorker {
    pub(super) fn run<T: Send + 'static>(
        &mut self,
        timeout: Duration,
        interval: Duration,
        task: impl FnOnce() -> io::Result<T> + Send + 'static,
        mut keep_alive: impl FnMut(),
    ) -> io::Result<T> {
        if self
            .worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let (send, receive) = sync_channel(1);
        let deadline = Instant::now() + timeout;
        self.worker = Some(
            thread::Builder::new()
                .name("harmony-terminal-snapshot".into())
                .spawn(move || {
                    let _ = send.send(task());
                })?,
        );
        loop {
            keep_alive();
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match receive.recv_timeout(interval.min(remaining)) {
                Ok(result) => {
                    // The task and its I/O are already complete; only the sender exits.
                    if let Some(worker) = self.worker.take() {
                        let _ = worker.join();
                    }
                    return result;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::other("Snapshot worker stopped."));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalled_work_has_a_deadline_and_does_not_stop_monitoring_or_spawn_replacements() {
        let mut worker = SnapshotWorker::default();
        let (release, blocked) = sync_channel(1);
        let mut ticks = 0;
        let timeout = Duration::from_millis(40);
        let tick = Duration::from_millis(2);
        let error = worker
            .run(
                timeout,
                tick,
                move || {
                    let _ = blocked.recv();
                    Ok(())
                },
                || ticks += 1,
            )
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(ticks >= 2);
        assert_eq!(
            worker
                .run(timeout, tick, || Ok(()), || {})
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        release.send(()).unwrap();
        worker.worker.take().unwrap().join().unwrap();
        assert_eq!(worker.run(timeout, tick, || Ok(42), || {}).unwrap(), 42);
    }
}
