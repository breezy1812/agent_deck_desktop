//! Where sessions come from: the static fixture, or the watcher with its own web UI.

use crate::fixture::Fixture;
use adk_core::parse_line;
use adk_watcher::{Config, Timing, Update, Watcher, Web};
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::Path,
    sync::mpsc::{self, Receiver},
    time::{Duration, Instant},
};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Options {
    pub smoke: bool,
    pub background: bool,
    pub migrate: bool,
    pub rust_proxy: bool,
    pub wsl: bool,
    /// Daily use: the real agent-deck, with the profile and commands from settings.json.
    pub live: bool,
    /// Use the real agent-deck with this profile instead of the demo command.
    pub profile: Option<String>,
}

impl Options {
    pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Self, String> {
        let mut options = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--background" => options.background = true,
                "--migrate-settings" => options.migrate = true,
                "--rust-proxy" => options.rust_proxy = true,
                "--smoke" => options.smoke = true,
                "--wsl" => options.wsl = true,
                "--live" => {
                    options.live = true;
                    options.wsl = true;
                }
                "--profile" => {
                    let name = args.next().unwrap_or_default().trim().to_owned();
                    if name.is_empty() || name.starts_with('-') {
                        return Err("--profile needs a name".into());
                    }
                    options.profile = Some(name);
                }
                _ => return Err(format!("unknown option: {arg}")),
            }
        }
        if options.profile.is_some() && (!options.wsl || options.smoke) {
            return Err("--profile only works with --wsl, and not with --smoke".into());
        }
        if options.live && (options.smoke || options.profile.is_some()) {
            return Err(
                "--live takes its profile from settings.json, and has no smoke test".into(),
            );
        }
        if options.smoke && (options.background || options.migrate) {
            return Err("smoke tests cannot run in the background or migrate settings".into());
        }
        if options.rust_proxy && !options.wsl {
            return Err("--rust-proxy requires --wsl".into());
        }
        Ok(options)
    }
}

enum Process {
    Fixture(Fixture),
    Watcher(Watcher),
}

pub struct Source {
    process: Process,
    pub updates: Receiver<Update>,
    /// The only local ports the window may visit.
    pub ports: Vec<u16>,
    pub token: Option<String>,
}

impl Source {
    pub fn start(options: &Options) -> io::Result<Self> {
        if options.wsl {
            Self::watcher(options)
        } else {
            Self::fixture()
        }
    }

    fn fixture() -> io::Result<Self> {
        let (fixture, url) = Fixture::start()?;
        let port = url.port().expect("fixture URLs have a port");
        let (sender, updates) = mpsc::channel();
        let snapshot = concat!("OK ", include_str!("../../../preview/sessions.json"));
        for line in [snapshot, &format!("WEB READY {port} direct")] {
            let event =
                parse_line(line).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            let _ = sender.send(Update::Event(event));
        }
        Ok(Self {
            process: Process::Fixture(fixture),
            updates,
            ports: vec![port],
            token: None,
        })
    }

    fn watcher(options: &Options) -> io::Result<Self> {
        let web = web(options.live)?;
        let real = options.live || options.profile.is_some();
        let agent_deck = if real {
            "agent-deck".into()
        } else {
            demo_command()?
        };
        let root = if options.smoke {
            ".cache/adk-watcher/smoke"
        } else {
            ".cache/agent-deck-preview"
        };
        let mut config = Config {
            distro: None,
            root: root.into(),
            agent_deck,
            profile: if options.live {
                crate::settings::profile()
            } else {
                options.profile.clone()
            },
            poll_secs: if real { 3 } else { 1 },
            web: Some(web.clone()),
            version: include_str!("../../../VERSION").trim().into(),
        };
        if real {
            crate::settings::configure(&mut config);
        }
        let binary = if options.rust_proxy {
            let path = asset("adk-backend")
                .or_else(|_| asset("crates/backend/target/release/adk-backend"))?;
            Some(std::fs::read(path)?)
        } else {
            None
        };
        let (watcher, updates) = Watcher::start_with_backend(
            &config,
            Timing::for_poll(config.poll_secs),
            binary.as_deref(),
        )?;
        Ok(Self {
            process: Process::Watcher(watcher),
            updates,
            ports: vec![web.port, web.agent_deck_port],
            token: Some(web.token),
        })
    }

    /// Blocks until the Windows side of the child is gone.
    pub fn stop(self) {
        match self.process {
            Process::Fixture(fixture) => drop(fixture),
            Process::Watcher(watcher) => {
                let _ = watcher.stop().join();
            }
        }
    }
}

/// Page storage belongs to a port, so read marks and the to-do list need the same one every time.
const USUAL_PORTS: [u16; 2] = [8450, 8451];

/// Holds both while choosing, so they differ. Port 0 picks any free one.
fn claim([first, second]: [u16; 2]) -> io::Result<[TcpListener; 2]> {
    Ok([
        TcpListener::bind(("127.0.0.1", first))?,
        TcpListener::bind(("127.0.0.1", second))?,
    ])
}

/// The usual ports stay busy for a moment after a restart or a crash. Any others will do after
/// `patience`.
fn claim_usual(ports: [u16; 2], patience: Duration) -> io::Result<[TcpListener; 2]> {
    let end = Instant::now() + patience;
    loop {
        match claim(ports) {
            Ok(listeners) => return Ok(listeners),
            Err(_) if Instant::now() < end => std::thread::sleep(Duration::from_millis(200)),
            Err(_) => {
                crate::settings::log("usual ports are busy, page state starts empty");
                return claim([0, 0]);
            }
        }
    }
}

/// The PowerShell version uses this port unless it was changed there.
pub fn classic_is_running() -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], 8440));
    TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
}

fn web(live: bool) -> io::Result<Web> {
    let listeners = if live {
        claim_usual(USUAL_PORTS, Duration::from_secs(6))?
    } else {
        claim([0, 0])?
    };
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(Web {
        port: listeners[0].local_addr()?.port(),
        agent_deck_port: listeners[1].local_addr()?.port(),
        token: secret.iter().map(|b| format!("{b:02x}")).collect(),
    })
}

/// preview/demo-agent-deck.py of this worktree, as WSL sees it.
fn demo_command() -> io::Result<String> {
    let path = asset("preview/demo-agent-deck.py")?;
    wsl_path(&path).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::Unsupported,
            "the demo needs a worktree on a local drive",
        )
    })
}

pub fn asset(relative: &str) -> io::Result<std::path::PathBuf> {
    let exe = std::env::current_exe()?;
    let installed = exe.with_file_name(relative);
    if installed.is_file() {
        return Ok(installed);
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    if exe.starts_with(dev.join("target")) && dev.join(relative).is_file() {
        return Ok(dev.join(relative));
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("missing asset {relative}"),
    ))
}

/// WSL announces its web UI as soon as it listens there, but Windows forwards the port a little
/// later. A page opened in between shows a connection error, and the browser retries ever more
/// slowly. False if nothing answered in time.
pub fn wait_until_reachable(port: u16, limit: Duration) -> bool {
    let end = Instant::now() + limit;
    loop {
        if answers(port).unwrap_or(false) {
            return true;
        }
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Any HTTP answer will do. An accepted connection alone may be the forwarder's.
fn answers(port: u16) -> io::Result<bool> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(300))?;
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    // In one piece: a server may answer and hang up after the first packet.
    let request = format!(
        "GET /__adk/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes())?;
    let mut start = [0; 5];
    stream.read_exact(&mut start)?;
    Ok(&start == b"HTTP/")
}

fn wsl_path(path: &Path) -> Option<String> {
    let text = path.to_str()?.replace('\\', "/");
    let (drive, rest) = text.split_once(":/")?;
    let letter = drive.chars().next().filter(char::is_ascii_alphabetic)?;
    (drive.len() == 1).then(|| format!("/mnt/{}/{rest}", letter.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &str) -> Result<Options, String> {
        Options::parse(args.split_whitespace().map(str::to_owned))
    }

    #[test]
    fn waits_for_an_http_answer_not_just_a_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            // Like a forwarder without its target: accept, then hang up.
            for _ in 0..2 {
                drop(listener.accept().unwrap());
            }
            let (mut socket, _) = listener.accept().unwrap();
            let _ = socket.read(&mut [0; 512]);
            socket.write_all(b"HTTP/1.1 404 Not Found\r\n\r\n").unwrap();
        });
        assert!(wait_until_reachable(port, Duration::from_secs(10)));
        server.join().unwrap();
    }

    #[test]
    fn usual_ports_are_reused_unless_they_stay_busy() {
        let ports = claim([0, 0])
            .unwrap()
            .map(|l| l.local_addr().unwrap().port());
        let claimed = |patience| {
            claim_usual(ports, Duration::from_millis(patience))
                .unwrap()
                .map(|l| l.local_addr().unwrap().port())
        };
        assert_eq!(claimed(0), ports);
        let busy = TcpListener::bind(("127.0.0.1", ports[1])).unwrap();
        let others = claimed(0);
        assert!(others != ports && others[0] != others[1]);
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(busy);
        });
        assert_eq!(claimed(5000), ports);
        release.join().unwrap();
    }

    #[test]
    fn stops_waiting_for_a_port_that_never_answers() {
        let port = {
            let unused = TcpListener::bind("127.0.0.1:0").unwrap();
            unused.local_addr().unwrap().port()
        };
        let start = Instant::now();
        assert!(!wait_until_reachable(port, Duration::from_millis(200)));
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn real_agent_deck_needs_an_explicit_profile() {
        assert_eq!(parse(""), Ok(Options::default()));
        let options = parse("--wsl --profile test").unwrap();
        assert_eq!(options.profile.as_deref(), Some("test"));
        assert_eq!(parse("--wsl --smoke").unwrap().profile, None);
        let options = parse("--background --live").unwrap();
        assert!(options.live && options.wsl && options.background);
        for bad in [
            "--profile test",
            "--wsl --profile",
            "--wsl --profile --smoke",
            "--wsl --smoke --profile test",
            "--unknown",
            "--smoke --background",
            "--smoke --migrate-settings",
            "--rust-proxy",
            "--live --smoke",
            "--live --profile test",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn converts_only_local_drive_paths() {
        assert_eq!(
            wsl_path(Path::new(r"C:\a b\x.py")).as_deref(),
            Some("/mnt/c/a b/x.py")
        );
        assert_eq!(wsl_path(Path::new(r"\\server\share\x.py")), None);
        assert_eq!(wsl_path(Path::new(r"\\?\C:\x.py")), None);
    }

    #[test]
    fn web_settings_are_fresh_each_time() {
        let (a, b) = (web(false).unwrap(), web(false).unwrap());
        assert_ne!(a.port, a.agent_deck_port);
        assert_eq!(a.token.len(), 64);
        assert_ne!(a.token, b.token);
    }
}
