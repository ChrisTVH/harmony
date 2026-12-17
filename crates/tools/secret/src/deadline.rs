use std::{
    fs::File,
    io::{self, Read, Write},
    os::fd::AsRawFd,
    time::Instant,
};

pub(super) struct DeadlineFile {
    file: File,
    ends: Instant,
}

impl DeadlineFile {
    pub(super) fn new(file: File, ends: Instant) -> io::Result<Self> {
        let fd = file.as_raw_fd();
        // SAFETY: fd is owned and open. F_GETFL/F_SETFL only read and set its status flags.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { file, ends })
    }

    pub(super) fn set_deadline(&mut self, ends: Instant) {
        self.ends = ends;
    }

    fn ready(&self, events: libc::c_short) -> io::Result<()> {
        loop {
            let now = Instant::now();
            if now >= self.ends {
                return Err(io::ErrorKind::TimedOut.into());
            }
            let millis = (self.ends - now).as_millis().saturating_add(1);
            let timeout = libc::c_int::try_from(millis).unwrap_or(libc::c_int::MAX);
            let mut entry = libc::pollfd {
                fd: self.file.as_raw_fd(),
                events,
                revents: 0,
            };
            // SAFETY: entry points to one initialized pollfd for the duration of the call.
            match unsafe { libc::poll(&mut entry, 1, timeout) } {
                0 => continue,
                -1 => {
                    let error = io::Error::last_os_error();
                    if error.kind() != io::ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
                _ if Instant::now() >= self.ends => return Err(io::ErrorKind::TimedOut.into()),
                _ => return Ok(()),
            }
        }
    }
}

impl Read for DeadlineFile {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            self.ready(libc::POLLIN)?;
            match self.file.read(bytes) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                result => return result,
            }
        }
    }
}

impl Write for DeadlineFile {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        loop {
            self.ready(libc::POLLOUT)?;
            match self.file.write(bytes) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                result => return result,
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        os::{fd::OwnedFd, unix::net::UnixStream},
        time::Duration,
    };

    #[test]
    fn private_idle_input_has_a_native_deadline() {
        let (input, _other_end) = UnixStream::pair().unwrap();
        let file = File::from(OwnedFd::from(input));
        let mut input =
            DeadlineFile::new(file, Instant::now() + Duration::from_millis(25)).unwrap();
        assert_eq!(
            input.read_exact(&mut [0]).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
    }
}
