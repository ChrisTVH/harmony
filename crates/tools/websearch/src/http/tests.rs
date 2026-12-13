use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::thread;

use super::*;

fn serve(reply: Vec<u8>, pause: Duration, timeout: Duration) -> Result<Vec<u8>, SearchError> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line).unwrap() != 0 && line != b"\r\n" {
            line.clear();
        }
        thread::sleep(pause);
        let _ = stream.write_all(&reply);
    });
    let result = Http::with_https_only(false)
        .unwrap()
        .send(timeout, |client| client.get(endpoint));
    worker.join().unwrap();
    result
}

#[test]
fn classifies_status_without_exposing_body_or_following_redirects() {
    for (status, headers, kind, retry) in [
        (429, "Retry-After: 23\r\n", ErrorKind::RateLimited, Some(23)),
        (429, "Retry-After: -1\r\n", ErrorKind::RateLimited, Some(60)),
        (402, "", ErrorKind::QuotaExhausted, None),
        (432, "", ErrorKind::QuotaExhausted, None),
        (401, "", ErrorKind::AuthenticationFailed, None),
        (
            302,
            "Location: http://127.0.0.1:1/\r\n",
            ErrorKind::TransportError,
            None,
        ),
    ] {
        let reply = format!(
            "HTTP/1.1 {status} Fixture\r\n{headers}Content-Length: 14\r\n\r\nsensitive body"
        );
        let error = serve(reply.into_bytes(), Duration::ZERO, Duration::from_secs(2)).unwrap_err();
        assert_eq!((error.kind, error.retry_after_seconds), (kind, retry));
        assert!(!format!("{error:?}").contains("sensitive"));
    }
    let now = SystemTime::UNIX_EPOCH + Duration::from_secs(784111777);
    assert_eq!(
        retry_seconds("Sun, 06 Nov 1994 08:49:47 GMT", now),
        Some(10)
    );
}

#[test]
fn rejects_oversized_chunked_body_and_times_out() {
    let mut reply = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
        MAX_BODY + 1
    )
    .into_bytes();
    reply.extend(std::iter::repeat_n(b'x', MAX_BODY + 1));
    reply.extend(b"\r\n0\r\n\r\n");
    let error = serve(reply, Duration::ZERO, Duration::from_secs(2)).unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidProviderResponse);
    let error = serve(
        Vec::new(),
        Duration::from_millis(120),
        Duration::from_millis(25),
    )
    .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Timeout);
}
