use std::{
    io::{self, BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
use tauri::Url;

pub struct Fixture(Child);

impl Fixture {
    pub fn start() -> io::Result<(Self, Url)> {
        let mut command = Command::new("python");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut fixture = Self(
            command
                .args([
                    "-I",
                    "-B",
                    concat!(env!("CARGO_MANIFEST_DIR"), "/../../preview/server.py"),
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?,
        );
        let out = fixture.0.stdout.take().unwrap();
        let (send, recv) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            let result = BufReader::new(out).read_line(&mut line).map(|_| line);
            let _ = send.send(result);
        });
        let line = recv
            .recv_timeout(Duration::from_secs(8))
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Preview startup timed out"))??;
        let url = origin(line.trim())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid preview URL"))?;
        Ok((fixture, url))
    }
}

fn origin(value: &str) -> Option<Url> {
    let port: u16 = value
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix('/')?
        .parse()
        .ok()?;
    if port == 0 || matches!(port, 8440 | 8441) {
        return None;
    }
    Url::parse(&format!("http://127.0.0.1:{port}/")).ok()
}

impl Drop for Fixture {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        for _ in 0..30 {
            if let Ok(Some(_)) = self.0.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuse_live_or_untrusted_origins() {
        for value in [
            "http://127.0.0.1:8440/",
            "http://127.0.0.1:8441/",
            "http://localhost:50000/",
            "http://127.0.0.1:0/",
            "http://127.0.0.1:54321/x",
            "http://127.0.0.1:50000@host/",
        ] {
            assert!(origin(value).is_none());
        }
        assert_eq!(
            origin("http://127.0.0.1:51234/").unwrap().port(),
            Some(51234)
        );
    }
}

#[cfg(test)]
mod lifecycle {
    use super::*;
    use std::net::{SocketAddr, TcpStream};

    #[test]
    fn fixture_releases_its_listener_on_drop() {
        let (server, url) = Fixture::start().unwrap();
        let addr = SocketAddr::from(([127, 0, 0, 1], url.port().unwrap()));
        let connected = || TcpStream::connect_timeout(&addr, Duration::from_millis(500)).is_ok();
        assert!(connected());
        drop(server);
        assert!(!connected());
    }
}
