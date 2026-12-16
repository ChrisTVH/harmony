//! Private framed session, credential lifetime, and deadlines.
use super::{
    binding::{Auth, Binding, CredentialLifetime, Key},
    transport::send,
};
use crate::deadline::DeadlineFile;
use reqwest::{Method, Url, header};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::fd::AsFd,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    target: String,
    body: Value,
}

pub fn run(launch_binding: &str) -> io::Result<()> {
    let zero: libc::c_ulong = 0;
    // SAFETY: this dedicated process disables dumps before accepting any credential.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, zero, zero, zero, zero) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let ends = Instant::now() + Duration::from_secs(600);
    let input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return Ok(());
    };
    let mut output = DeadlineFile::new(output, ends)?;
    output.write_all(b"secret-api-ready\n")?;
    output.flush()?;
    let result = serve(
        launch_binding,
        DeadlineFile::new(input, ends)?,
        output,
        ends,
        |binding, (url, method, header), body, key, remaining| {
            runtime.block_on(async {
                tokio::time::timeout(
                    remaining,
                    send(url, method, header, binding, body, key, false),
                )
                .await
                .ok()?
            })
        },
    );
    runtime.shutdown_background();
    match result {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::UnexpectedEof | io::ErrorKind::TimedOut | io::ErrorKind::BrokenPipe
            ) =>
        {
            Ok(())
        }
        result => result,
    }
}

pub(super) fn serve(
    launch_binding: &str,
    mut input: impl Read,
    mut output: impl Write,
    ends: Instant,
    mut send: impl FnMut(
        &Binding,
        (Url, Method, header::HeaderName),
        Value,
        &[u8],
        Duration,
    ) -> Option<Value>,
) -> io::Result<()> {
    let Some(binding) = (launch_binding.len() <= 4096)
        .then(|| serde_json::from_str::<Binding>(launch_binding).ok())
        .flatten()
    else {
        return Ok(());
    };
    if binding.auth.header().is_none() {
        return Ok(());
    }
    let mut size = [0_u8; 2];
    input.read_exact(&mut size)?;
    let size = usize::from(u16::from_be_bytes(size));
    if !(1..=512).contains(&size) {
        return Ok(());
    }
    let mut key = Key(vec![0; size]);
    input.read_exact(&mut key.0)?;
    let valid = if matches!(binding.auth, Auth::Basic(_)) {
        std::str::from_utf8(&key.0).is_ok_and(|s| !s.chars().any(char::is_control))
    } else {
        key.0.iter().all(|b| (0x21..=0x7e).contains(b))
    };
    if !valid {
        return Ok(());
    }
    loop {
        let mut size = [0_u8; 4];
        match input.read_exact(&mut size) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            other => other?,
        }
        let size = u32::from_be_bytes(size) as usize;
        if !(1..=2048).contains(&size) {
            return Ok(());
        }
        let mut metadata = vec![0; size];
        input.read_exact(&mut metadata)?;
        let request = serde_json::from_slice::<Request>(&metadata)
            .ok()
            .filter(|request| {
                request.target == binding.id
                    && serde_json::to_vec(&request.body).is_ok_and(|body| body.len() <= 768)
            });
        let remaining = ends.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        let reply = request
            .and_then(|request| {
                send(
                    &binding,
                    binding.prepare(&request.body)?,
                    request.body,
                    &key.0,
                    remaining,
                )
            })
            .unwrap_or_else(|| json!({"status":"unavailable"}));
        let close = binding.credential_lifetime == CredentialLifetime::OneShot
            || matches!(
                reply["status"].as_str(),
                Some("response-withheld" | "unavailable")
            )
            || matches!(reply["code"].as_u64(), Some(401 | 403));
        if close {
            drop(key);
            writeln!(output, "{reply}")?;
            return output.flush();
        }
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}
