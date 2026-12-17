mod exec;
use crate::deadline::DeadlineFile;

use std::{
    ffi::{c_char, c_int, c_long, c_uint, c_void},
    hint::black_box,
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    os::fd::{AsFd, AsRawFd},
    ptr::NonNull,
    sync::Mutex,
    time::{Duration, Instant},
};

const APPROVAL_LIMIT: Duration = Duration::from_secs(600);
const SESSION_LIMIT: Duration = Duration::from_secs(30 * 60);
const TIMEOUT: Duration = Duration::from_secs(4);
const MAX_PASSWORD_BYTES: usize = 512;
const SHA256_HOST_KEY: c_int = 3;
static LIBSSH_RUNTIME: Mutex<()> = Mutex::new(());

unsafe extern "C" {
    fn dlopen(name: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(library: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlclose(library: *mut c_void) -> c_int;
}

struct Library(NonNull<c_void>);
impl Drop for Library {
    fn drop(&mut self) {
        // SAFETY: this handle was obtained from dlopen and has not been closed.
        unsafe { dlclose(self.0.as_ptr()) };
    }
}

type Alloc = unsafe extern "C" fn(usize, *mut *mut c_void) -> *mut c_void;
type Free = unsafe extern "C" fn(*mut c_void, *mut *mut c_void);
type Realloc = unsafe extern "C" fn(*mut c_void, usize, *mut *mut c_void) -> *mut c_void;
type PasswordChange =
    unsafe extern "C" fn(*mut c_void, *mut *mut c_char, *mut c_int, *mut *mut c_void);

type Init = unsafe extern "C" fn(c_int) -> c_int;
type Exit = unsafe extern "C" fn();
type NewSession =
    unsafe extern "C" fn(Option<Alloc>, Option<Free>, Option<Realloc>, *mut c_void) -> *mut c_void;
type FreeSession = unsafe extern "C" fn(*mut c_void) -> c_int;
type Handshake = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type Timeout = unsafe extern "C" fn(*mut c_void, c_long);
type HostKey = unsafe extern "C" fn(*mut c_void, c_int) -> *const u8;
type Password = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    c_uint,
    *const c_char,
    c_uint,
    Option<PasswordChange>,
) -> c_int;

struct Api {
    _library: Library,
    init: Init,
    exit: Exit,
    new_session: NewSession,
    free_session: FreeSession,
    handshake: Handshake,
    timeout: Timeout,
    host_key: HostKey,
    password: Password,
}

impl Api {
    fn load() -> Option<Self> {
        // SAFETY: resolve the documented GNU/Linux libssh2 ABI, immediately and locally.
        let library = Library(NonNull::new(unsafe {
            dlopen(c"libssh2.so.1".as_ptr(), 2)
        })?);
        macro_rules! symbol {
            ($name:literal, $signature:ty) => {{
                let symbol = NonNull::new(unsafe { dlsym(library.0.as_ptr(), $name.as_ptr()) })?;
                // SAFETY: each name below is paired with its matching libssh2 signature.
                unsafe { std::mem::transmute::<*mut c_void, $signature>(symbol.as_ptr()) }
            }};
        }
        Some(Self {
            init: symbol!(c"libssh2_init", Init),
            exit: symbol!(c"libssh2_exit", Exit),
            new_session: symbol!(c"libssh2_session_init_ex", NewSession),
            free_session: symbol!(c"libssh2_session_free", FreeSession),
            handshake: symbol!(c"libssh2_session_handshake", Handshake),
            timeout: symbol!(c"libssh2_session_set_timeout", Timeout),
            host_key: symbol!(c"libssh2_hostkey_hash", HostKey),
            password: symbol!(c"libssh2_userauth_password_ex", Password),
            _library: library,
        })
    }
}

struct Session<'a> {
    api: &'a Api,
    session: NonNull<c_void>,
}
impl Drop for Session<'_> {
    fn drop(&mut self) {
        // SAFETY: the live session belongs to this object and the library is still loaded.
        unsafe { (self.api.free_session)(self.session.as_ptr()) };
    }
}

struct Runtime<'a>(&'a Api);
impl Drop for Runtime<'_> {
    fn drop(&mut self) {
        // SAFETY: there is one libssh2 runtime per private, single-request CLI process.
        unsafe { (self.0.exit)() };
    }
}

struct Target<'a> {
    address: SocketAddr,
    user: &'a str,
    host_key: Option<[u8; 32]>,
}

fn parse<'a>(endpoint: &str, user: &'a str, pin: &str) -> Option<Target<'a>> {
    let address: SocketAddr = endpoint.parse().ok()?;
    if address.port() == 0
        || address.ip().is_unspecified()
        || address.ip().is_multicast()
        || address.ip().to_string() == "255.255.255.255"
        || !(1..=64).contains(&user.len())
        || !user
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
    {
        return None;
    }
    let host_key = if pin == "discover" {
        None
    } else {
        if pin.len() != 64 || !pin.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let mut host_key = [0; 32];
        for (index, byte) in host_key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&pin[index * 2..index * 2 + 2], 16).ok()?;
        }
        Some(host_key)
    };
    Some(Target {
        address,
        user,
        host_key,
    })
}

enum Outcome {
    Verified,
    Rejected,
    Unavailable,
    HostMismatch,
    ConnectFailed,
    HandshakeFailed,
}
impl Outcome {
    fn response(self) -> &'static [u8] {
        match self {
            Self::Verified => b"verified\n",
            Self::Rejected => b"rejected\n",
            Self::Unavailable => b"unavailable\n",
            Self::HostMismatch => b"host-mismatch\n",
            Self::ConnectFailed => b"connect-failed\n",
            Self::HandshakeFailed => b"handshake-failed\n",
        }
    }
}

fn use_after_pin(
    matches: bool,
    input: impl Read,
    mut out: impl Write,
    authenticate: impl FnOnce(&[u8]) -> bool,
) -> io::Result<Outcome> {
    if !matches {
        return Ok(Outcome::HostMismatch);
    }
    out.write_all(b"ready\n")?;
    out.flush()?;
    let mut bytes = [0; MAX_PASSWORD_BYTES + 1];
    let mut input = input.take(bytes.len() as u64);
    let mut length = 0;
    let result = (|| {
        while length < bytes.len() {
            match input.read(&mut bytes[length..]) {
                Ok(0) => break,
                Ok(size) => length += size,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        let password = &bytes[..length];
        Ok(length > 0
            && length <= MAX_PASSWORD_BYTES
            && std::str::from_utf8(password).is_ok_and(|s| !s.chars().any(char::is_control))
            && authenticate(password))
    })();
    bytes.fill(0);
    black_box(&mut bytes);
    Ok(if result? {
        Outcome::Verified
    } else {
        Outcome::Rejected
    })
}

fn request_host_approval(
    fingerprint: &[u8; 32],
    mut input: impl Read,
    mut output: impl Write,
) -> io::Result<bool> {
    let encoded: String = fingerprint
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    writeln!(output, "host-key:{encoded}")?;
    output.flush()?;
    let mut response = [0; 65];
    input.read_exact(&mut response)?;
    Ok(response[64] == b'\n' && &response[..64] == encoded.as_bytes())
}

#[derive(Clone, Copy)]
pub enum SessionAccess {
    Fixed,
    List,
    Exec,
    ListAndExec,
}

impl SessionAccess {
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "fixed" => Self::Fixed,
            "list" => Self::List,
            "exec" => Self::Exec,
            "list-exec" => Self::ListAndExec,
            _ => return None,
        })
    }

    fn allows_extra(self, operation: u8) -> bool {
        match operation {
            254 => self.can_execute(),
            255 => self.can_list(),
            _ => false,
        }
    }

    fn can_list(self) -> bool {
        matches!(self, Self::List | Self::ListAndExec)
    }

    fn can_execute(self) -> bool {
        matches!(self, Self::Exec | Self::ListAndExec)
    }
}

fn authenticate(
    target: Target,
    out: impl Write,
    commands: Option<(&[String], SessionAccess)>,
) -> io::Result<Outcome> {
    crate::protect_credentials()?;
    // Avoid StdinLock read-ahead: only the exact frame enters the password buffer.
    let stdin = std::fs::File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut input = DeadlineFile::new(stdin, Instant::now() + APPROVAL_LIMIT)?;
    let Ok(_exclusive) = LIBSSH_RUNTIME.lock() else {
        return Ok(Outcome::Unavailable);
    };
    let Some(api) = Api::load() else {
        return Ok(Outcome::Unavailable);
    };
    let execution = match commands {
        None => None,
        Some(_) => match exec::Exec::load(&api._library) {
            Some(execution) => Some(execution),
            None => return Ok(Outcome::Unavailable),
        },
    };
    // SAFETY: this private process initializes the library once before any session call.
    if unsafe { (api.init)(0) } != 0 {
        return Ok(Outcome::Unavailable);
    }
    let _runtime = Runtime(&api);
    let Ok(socket) = TcpStream::connect_timeout(&target.address, TIMEOUT) else {
        return Ok(Outcome::ConnectFailed);
    };
    if socket.set_read_timeout(Some(TIMEOUT)).is_err()
        || socket.set_write_timeout(Some(TIMEOUT)).is_err()
    {
        return Ok(Outcome::Unavailable);
    }
    // SAFETY: null callbacks select the allocator supplied by libssh2.
    let Some(raw) =
        NonNull::new(unsafe { (api.new_session)(None, None, None, std::ptr::null_mut()) })
    else {
        return Ok(Outcome::Unavailable);
    };
    let _session = Session {
        api: &api,
        session: raw,
    };
    // SAFETY: raw and the connected socket stay live until the private process finishes.
    let fingerprint: [u8; 32] = unsafe {
        (api.timeout)(raw.as_ptr(), 4000);
        if (api.handshake)(raw.as_ptr(), socket.as_raw_fd()) != 0 {
            return Ok(Outcome::HandshakeFailed);
        }
        let fingerprint = (api.host_key)(raw.as_ptr(), SHA256_HOST_KEY);
        if fingerprint.is_null() {
            return Ok(Outcome::HandshakeFailed);
        }
        let mut digest = [0; 32];
        digest.copy_from_slice(std::slice::from_raw_parts(fingerprint, 32));
        digest
    };
    let mut out = out;
    let matches = if let Some(expected) = target.host_key {
        fingerprint == expected
    } else {
        request_host_approval(&fingerprint, &mut input, &mut out)?
    };
    let verify = |password: &[u8]| {
        // SAFETY: explicit lengths and live input slices for this synchronous call.
        unsafe {
            (api.password)(
                raw.as_ptr(),
                target.user.as_ptr().cast(),
                target.user.len() as c_uint,
                password.as_ptr().cast(),
                password.len() as c_uint,
                None,
            ) == 0
        }
    };
    if let (Some(execution), Some((commands, access))) = (execution, commands) {
        if !matches {
            return Ok(Outcome::HostMismatch);
        }
        out.write_all(b"ready\n")?;
        out.flush()?;
        if !authenticate_frame(&mut input, verify)? {
            return Ok(Outcome::Rejected);
        }
        out.write_all(b"session-ready\n")?;
        out.flush()?;
        input.set_deadline(Instant::now() + SESSION_LIMIT);
        execution.serve(raw, commands, access, input, out)?;
        Ok(Outcome::Verified)
    } else {
        use_after_pin(matches, input, out, verify)
    }
}

fn authenticate_frame(
    mut input: impl Read,
    verify: impl FnOnce(&[u8]) -> bool,
) -> io::Result<bool> {
    let mut header = [0; 2];
    input.read_exact(&mut header)?;
    let len = usize::from(u16::from_be_bytes(header));
    if !(1..=MAX_PASSWORD_BYTES).contains(&len) {
        return Ok(false);
    }
    let mut buffer = [0; MAX_PASSWORD_BYTES];
    let result = input.read_exact(&mut buffer[..len]).map(|()| {
        std::str::from_utf8(&buffer[..len]).is_ok_and(|s| !s.chars().any(char::is_control))
            && verify(&buffer[..len])
    });
    buffer.fill(0);
    black_box(&mut buffer);
    result
}

pub fn command_session(
    endpoint: &str,
    user: &str,
    pin: &str,
    commands: &[String],
    access: SessionAccess,
    mut out: impl Write,
) -> io::Result<()> {
    let Some(target) = parse(endpoint, user, pin).filter(|_| {
        ((access.can_list() || access.can_execute()) && commands.is_empty())
            || exec::valid_commands(commands)
    }) else {
        return out.write_all(b"unavailable\n");
    };
    let outcome = authenticate(target, &mut out, Some((commands, access)))?;
    if !matches!(outcome, Outcome::Verified) {
        out.write_all(outcome.response())?;
    }
    out.flush()
}

/// Authentication only: no command, session channel, forwarding or retry.
pub fn check(endpoint: &str, user: &str, pin: &str, mut out: impl Write) -> io::Result<()> {
    let Some(target) = parse(endpoint, user, pin) else {
        return out.write_all(b"unavailable\n");
    };
    let result = authenticate(target, &mut out, None)?;
    out.write_all(result.response())?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn session_modes_keep_listing_and_command_grants_separate() {
        for (mode, list, execute) in [
            ("fixed", false, false),
            ("list", true, false),
            ("exec", false, true),
            ("list-exec", true, true),
        ] {
            let access = SessionAccess::parse(mode).unwrap();
            assert_eq!(access.allows_extra(255), list);
            assert_eq!(access.allows_extra(254), execute);
            assert!(!access.allows_extra(0));
        }
        assert!(SessionAccess::parse("workspace").is_none());
    }

    #[test]
    fn requires_literal_endpoint_and_full_pin() {
        let pin = "ab".repeat(32);
        assert!(parse("127.0.0.1:2222", "tester", &pin).is_some());
        assert!(parse("[::1]:2222", "tester", &pin).is_some());
        assert!(parse("test.invalid:22", "tester", &pin).is_none());
        assert!(parse("0.0.0.0:22", "tester", &pin).is_none());
        assert!(parse("127.0.0.1:0", "tester", &pin).is_none());
        assert!(parse("127.0.0.1:22", "other@host", &pin).is_none());
        assert!(parse("127.0.0.1:22", "tester", &pin[..60]).is_none());
    }

    #[test]
    fn mismatched_pin_never_reads_or_authenticates() {
        struct Never;
        impl Read for Never {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                panic!("read before pin")
            }
        }
        let mut out = Vec::new();
        let status = use_after_pin(false, Never, &mut out, |_| panic!("auth before pin")).unwrap();
        assert!(matches!(status, Outcome::HostMismatch));
        assert!(out.is_empty());
    }

    #[test]
    fn discovery_binds_approval_and_credential_to_the_same_stream() {
        let pin = "ab".repeat(32);
        let input = format!("{pin}\nfictional");
        let mut input = input.as_bytes();
        let mut output = Vec::new();
        assert!(request_host_approval(&[0xab; 32], &mut input, &mut output).unwrap());
        assert_eq!(input, b"fictional");
        assert_eq!(output, format!("host-key:{pin}\n").as_bytes());
        let mismatch = format!("{}\nnever-read", "cd".repeat(32));
        let mut input = mismatch.as_bytes();
        assert!(!request_host_approval(&[0xab; 32], &mut input, io::sink()).unwrap());
        assert_eq!(input, b"never-read");
    }

    #[test]
    fn session_password_frame_leaves_operation_bytes_for_the_command_reader() {
        let mut input = b"\0\x03abc\x01\x02".as_slice();
        assert!(authenticate_frame(&mut input, |value| value == b"abc").unwrap());
        assert_eq!(input, b"\x01\x02");
        assert!(
            !authenticate_frame(b"\xff\xffpassword".as_slice(), |_| panic!("oversized")).unwrap()
        );
    }

    #[test]
    fn private_input_timeout_is_not_a_rejected_credential() {
        struct Expired;
        impl Read for Expired {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::TimedOut.into())
            }
        }
        let partial = b"\x00\x03a".as_slice().chain(Expired);
        assert_eq!(
            authenticate_frame(partial, |_| panic!("unexpected verification"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
        assert!(
            matches!(use_after_pin(true, Expired, io::sink(), |_| panic!("unexpected verification")),
            Err(error) if error.kind() == io::ErrorKind::TimedOut)
        );
        assert_eq!(
            request_host_approval(&[0; 32], Expired, io::sink())
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn one_exact_password_submission_and_no_echo() {
        let count = Cell::new(0);
        let mut out = Vec::new();
        let status = use_after_pin(true, " fixture ñ ".as_bytes(), &mut out, |password| {
            count.set(count.get() + 1);
            password == " fixture ñ ".as_bytes()
        })
        .unwrap();
        assert!(matches!(status, Outcome::Verified));
        assert_eq!(count.get(), 1);
        assert_eq!(out, b"ready\n");
        for invalid in [b"".as_slice(), b"with\nnewline", &[b'a'; 513]] {
            let status =
                use_after_pin(true, invalid, io::sink(), |_| panic!("invalid password")).unwrap();
            assert!(matches!(status, Outcome::Rejected));
        }
    }
}
