use super::{Library, NonNull};
use serde_json::json;
use std::{
    ffi::{c_char, c_int, c_uint, c_void},
    io::{self, Read, Write},
};

type Open = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    c_uint,
    c_uint,
    c_uint,
    *const c_char,
    c_uint,
) -> *mut c_void;
type Start =
    unsafe extern "C" fn(*mut c_void, *const c_char, c_uint, *const c_char, c_uint) -> c_int;
type ReadChannel = unsafe extern "C" fn(*mut c_void, c_int, *mut c_char, usize) -> isize;
type Control = unsafe extern "C" fn(*mut c_void) -> c_int;
type Extended = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;

const MAX_OUTPUT: usize = 16 * 1024;
const MAX_COMMANDS: usize = 8;
const EXTENDED_MERGE: c_int = 2;

pub(super) struct Exec {
    open: Open,
    start: Start,
    read: ReadChannel,
    extended: Extended,
    send_eof: Control,
    close: Control,
    wait_closed: Control,
    status: Control,
    free: Control,
}

struct Channel<'a>(&'a Exec, NonNull<c_void>);
impl Drop for Channel<'_> {
    fn drop(&mut self) {
        // SAFETY: this owns the live channel; its SSH session outlives it.
        unsafe { (self.0.free)(self.1.as_ptr()) };
    }
}

impl Exec {
    pub(super) fn load(library: &Library) -> Option<Self> {
        macro_rules! symbol {
            ($name:literal, $kind:ty) => {{
                // SAFETY: the handle is live and the following names use the matching libssh2 ABI.
                let pointer =
                    NonNull::new(unsafe { super::dlsym(library.0.as_ptr(), $name.as_ptr()) })?;
                unsafe { std::mem::transmute::<*mut c_void, $kind>(pointer.as_ptr()) }
            }};
        }
        Some(Self {
            open: symbol!(c"libssh2_channel_open_ex", Open),
            start: symbol!(c"libssh2_channel_process_startup", Start),
            read: symbol!(c"libssh2_channel_read_ex", ReadChannel),
            extended: symbol!(c"libssh2_channel_handle_extended_data2", Extended),
            send_eof: symbol!(c"libssh2_channel_send_eof", Control),
            close: symbol!(c"libssh2_channel_close", Control),
            wait_closed: symbol!(c"libssh2_channel_wait_closed", Control),
            status: symbol!(c"libssh2_channel_get_exit_status", Control),
            free: symbol!(c"libssh2_channel_free", Control),
        })
    }

    fn command(&self, session: NonNull<c_void>, command: &str) -> Option<(i32, String)> {
        // SAFETY: the authenticated session is live. All pointers refer to static names
        // or a bounded immutable command for the duration of the corresponding call.
        unsafe {
            let ptr = NonNull::new((self.open)(
                session.as_ptr(),
                c"session".as_ptr(),
                7,
                2 * 1024 * 1024,
                32768,
                std::ptr::null(),
                0,
            ))?;
            let _channel = Channel(self, ptr);
            let raw = ptr.as_ptr();
            if (self.extended)(raw, EXTENDED_MERGE) != 0
                || (self.start)(
                    raw,
                    c"exec".as_ptr(),
                    4,
                    command.as_ptr().cast(),
                    command.len() as c_uint,
                ) != 0
                || (self.send_eof)(raw) != 0
            {
                return None;
            }
            let mut output = Vec::new();
            let mut chunk = [0_u8; 2048];
            loop {
                let n = (self.read)(raw, 0, chunk.as_mut_ptr().cast(), chunk.len());
                if n == 0 {
                    break;
                }
                let n = usize::try_from(n).ok()?;
                if n > chunk.len() || output.len() + n > MAX_OUTPUT {
                    return None;
                }
                output.extend_from_slice(&chunk[..n]);
            }
            if (self.close)(raw) != 0 || (self.wait_closed)(raw) != 0 {
                return None;
            }
            Some(((self.status)(raw), safe_output(&output)))
        }
    }

    pub(super) fn serve(
        &self,
        session: NonNull<c_void>,
        commands: &[String],
        workspace: bool,
        mut input: impl Read,
        mut output: impl Write,
    ) -> io::Result<()> {
        loop {
            let mut index = [0_u8];
            if let Err(error) = input.read_exact(&mut index) {
                if error.kind() == io::ErrorKind::UnexpectedEof {
                    return Ok(());
                }
                return Err(error);
            }
            let listing;
            let command = if workspace && matches!(index[0], 254 | 255) {
                let mut length = [0_u8; 2];
                input.read_exact(&mut length)?;
                let length = usize::from(u16::from_be_bytes(length));
                let max_length = if index[0] == 254 { 120 } else { 512 };
                if !(1..=max_length).contains(&length) {
                    return Ok(());
                }
                let mut path = vec![0; length];
                input.read_exact(&mut path)?;
                let Some(value) = std::str::from_utf8(&path).ok().and_then(|text| {
                    if index[0] == 255 {
                        directory_command(text)
                    } else if text.trim() == text && !text.chars().any(char::is_control) {
                        Some(text.to_owned())
                    } else {
                        None
                    }
                }) else {
                    return Ok(());
                };
                listing = value;
                &listing
            } else {
                let Some(command) = commands.get(usize::from(index[0])) else {
                    return Ok(());
                };
                command
            };
            if let Some((code, text)) = self.command(session, command) {
                writeln!(
                    output,
                    "{}",
                    json!({"status":"exited","code":code,"output":text})
                )?;
                output.flush()?;
            } else {
                output.write_all(b"{\"status\":\"unknown\"}\n")?;
                output.flush()?;
                return Ok(());
            }
        }
    }
}

fn directory_command(path: &str) -> Option<String> {
    if path != "."
        && path.split('/').any(|part| {
            part.is_empty() || part == "." || part == ".." || part.chars().any(char::is_control)
        })
    {
        return None;
    }
    let path = path.replace(char::from(39), "'\"'\"'");
    Some(format!(
        "find './{path}' -mindepth 1 -maxdepth 1 -type d -printf '%f\\n'"
    ))
}

fn safe_output(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).chars().filter(|&ch| {
        matches!(ch, '\n' | '\t') || (!ch.is_control() &&
            !matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    }).collect()
}

pub(super) fn valid_commands(commands: &[String]) -> bool {
    (1..=MAX_COMMANDS).contains(&commands.len())
        && commands.iter().enumerate().all(|(i, command)| {
            (1..=256).contains(&command.len())
                && !command.trim().is_empty()
                && !command.chars().any(char::is_control)
                && !commands[..i].contains(command)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn output_can_neither_emit_escape_sequences_nor_bidi_controls() {
        assert_eq!(safe_output(b"ok\x1b[31m\x07\x00\n"), "ok[31m\n");
        assert_eq!(safe_output("abc\u{202e}d".as_bytes()), "abcd");
    }

    #[test]
    fn command_catalogue_is_bounded_and_unambiguous() {
        assert!(valid_commands(&["id -un".into()]));
        assert!(!valid_commands(&["id -un".into(), "id -un".into()]));
        assert!(!valid_commands(&["id\nuname".into()]));
        assert!(!valid_commands(&[]));
    }
}
