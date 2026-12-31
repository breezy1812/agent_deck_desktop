//! Runs wsl/desktop.sh through wsl.exe and keeps it alive: reconnects with backoff and
//! restarts a watcher that stops talking. Decisions about sessions stay in adk-core.

mod bundle;
mod supervisor;

pub use bundle::{Config, Web};
pub use supervisor::Timing;

use adk_core::{Event, Notification, Tracker};
use std::{
    fmt, io,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Update {
    Event(Event),
    /// A record that could not be decoded. The watcher is still running.
    /// `line` holds at most its first 300 characters.
    Invalid {
        error: String,
        line: String,
    },
    Stderr(String),
    /// The process is gone, and any earlier WebReady is void. A restart follows by itself.
    Down(Down),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Down {
    StartFailed(String),
    /// `detail` joins the last few free-form messages since a snapshot. They often
    /// explain the exit.
    Exited {
        code: Option<i32>,
        detail: String,
        /// An ERR since the last successful snapshot of this process only.
        reported: Option<String>,
    },
    Stalled(Duration),
}

impl fmt::Display for Down {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Down::StartFailed(error) => write!(f, "無法啟動 wsl.exe：{error}"),
            Down::Exited {
                reported: Some(reason),
                ..
            } => f.write_str(&describe_error(reason)),
            Down::Exited { code, detail, .. } => {
                let code = code.map_or("?".into(), |c| c.to_string());
                write!(f, "WSL 端程序結束（代碼 {code}），稍後自動重連")?;
                if !detail.is_empty() {
                    write!(f, "：{detail}")?;
                }
                Ok(())
            }
            Down::Stalled(_) => f.write_str("agent-deck 沒有回應，重新連線中…"),
        }
    }
}

/// Wording for the text of an ERR record.
fn describe_error(reason: &str) -> String {
    match reason.strip_prefix("NOTFOUND") {
        Some(command) => format!(
            "WSL 內找不到 agent-deck（{}），請在設定檔指定完整路徑",
            command.trim()
        ),
        None => format!("agent-deck 錯誤：{reason}"),
    }
}

impl Update {
    /// Feed this update to the tracker.
    pub fn apply_to(self, tracker: &mut Tracker, now: Instant) -> Option<Notification> {
        match self {
            Update::Event(Event::Error(reason)) => tracker.disconnect(describe_error(&reason)),
            Update::Event(event) => return tracker.apply(event, now),
            Update::Down(down) => tracker.disconnect(down.to_string()),
            Update::Invalid { .. } | Update::Stderr(_) => {}
        }
        None
    }
}

/// Dropping requests asynchronous shutdown. Use stop().join() to wait for wsl.exe.
/// The processes inside WSL clean up on their next write, normally within one poll interval.
pub struct Watcher {
    inbox: Sender<supervisor::Message>,
    thread: Option<JoinHandle<()>>,
}

impl Watcher {
    pub fn start(config: &Config, timing: Timing) -> io::Result<(Self, Receiver<Update>)> {
        Self::start_with_backend(config, timing, None)
    }

    /// A packaged Linux frontend is optional. Never pick one from a previous deployment.
    pub fn start_with_backend(
        config: &Config,
        timing: Timing,
        backend: Option<&[u8]>,
    ) -> io::Result<(Self, Receiver<Update>)> {
        if backend.is_some_and(|bin| !bin.starts_with(b"\x7fELF") || bin.len() > 32 * 1024 * 1024) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid Linux frontend",
            ));
        }
        config
            .validate()
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        if timing.retry_min.is_zero()
            || timing.retry_max < timing.retry_min
            || timing.stall.is_zero()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid watcher timing",
            ));
        }
        // Hold the lease across restarts. Two desktop processes sharing a root
        // would otherwise repeatedly kill each other's WSL workers.
        let lease = lock_root(&config.root)?;
        let distro = bundle::given(&config.distro).map(str::to_owned);
        Ok(Self::run(config.script(backend), timing, move || {
            let _keep_alive = &lease;
            spawn_wsl(distro.as_deref())
        }))
    }

    /// Request shutdown without blocking the UI. Join the returned handle on a
    /// worker thread before exiting the application or reusing this root.
    pub fn stop(mut self) -> JoinHandle<()> {
        let _ = self.inbox.send(supervisor::Message::Stop);
        self.thread.take().unwrap()
    }

    fn run(
        script: String,
        timing: Timing,
        spawn: impl FnMut() -> io::Result<Child> + Send + 'static,
    ) -> (Self, Receiver<Update>) {
        let (inbox, messages) = mpsc::channel();
        let (updates, receiver) = mpsc::channel();
        let sender = inbox.clone();
        let thread = thread::spawn(move || {
            supervisor::run(script.into(), timing, spawn, sender, messages, updates)
        });
        let watcher = Self {
            inbox,
            thread: Some(thread),
        };
        (watcher, receiver)
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        if self.thread.is_some() {
            let _ = self.inbox.send(supervisor::Message::Stop);
        }
    }
}

/// Reserve the name across distributions, as the default distro may also be named explicitly.
/// Windows refuses a second open and deletes the file with the last handle, even after a crash.
#[cfg(windows)]
fn lock_root(root: &str) -> io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(lock_path(root))
        .map_err(|error| match error.raw_os_error() {
            Some(ERROR_SHARING_VIOLATION) => io::Error::new(
                io::ErrorKind::WouldBlock,
                "another watcher is using this WSL directory",
            ),
            _ => error,
        })
}

#[cfg(not(windows))]
fn lock_root(_: &str) -> io::Result<std::fs::File> {
    Err(io::ErrorKind::Unsupported.into())
}

fn lock_path(root: &str) -> PathBuf {
    std::env::temp_dir().join(format!("adk-{}.lock", root.replace('/', "_")))
}

/// Full path, so that a wsl.exe next to the application or on PATH is never picked up.
fn wsl_exe() -> PathBuf {
    let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(windows).join("System32").join("wsl.exe")
}

fn spawn_wsl(distro: Option<&str>) -> io::Result<Child> {
    let mut command = Command::new(wsl_exe());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    if let Some(distro) = distro {
        command.args(["-d", distro]);
    }
    command
        .args(["-e", "bash", "--noprofile", "--norc", "-s"])
        .env("WSL_UTF8", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exited(reason: Option<&str>) -> Update {
        Update::Down(Down::Exited {
            code: Some(3),
            detail: "bye".into(),
            reported: reason.map(str::to_string),
        })
    }

    #[test]
    fn exit_keeps_a_more_specific_error() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        exited(None).apply_to(&mut tracker, now);
        assert_eq!(
            tracker.last_error(),
            Some("WSL 端程序結束（代碼 3），稍後自動重連：bye")
        );
        Update::Event(Event::Snapshot(Vec::new())).apply_to(&mut tracker, now);
        assert!(tracker.connected());
        Update::Event(Event::Error("NOTFOUND agent-deck".into())).apply_to(&mut tracker, now);
        exited(Some("NOTFOUND agent-deck")).apply_to(&mut tracker, now);
        assert_eq!(
            tracker.last_error(),
            Some("WSL 內找不到 agent-deck（agent-deck），請在設定檔指定完整路徑")
        );
        exited(None).apply_to(&mut tracker, now);
        assert!(tracker.last_error().unwrap().contains("bye"));
        Update::Down(Down::Stalled(Duration::ZERO)).apply_to(&mut tracker, now);
        assert_eq!(
            tracker.last_error(),
            Some("agent-deck 沒有回應，重新連線中…")
        );
    }

    #[test]
    fn list_errors_are_labelled() {
        let mut tracker = Tracker::default();
        Update::Event(Event::Error("[rc=1] boom".into())).apply_to(&mut tracker, Instant::now());
        assert_eq!(tracker.last_error(), Some("agent-deck 錯誤：[rc=1] boom"));
    }

    #[test]
    fn retries_a_failed_start_and_stops_during_backoff() {
        let timing = Timing {
            retry_min: Duration::from_millis(10),
            retry_max: Duration::from_secs(60),
            stall: Duration::from_secs(60),
        };
        let (watcher, updates) = Watcher::run(String::new(), timing, || {
            Err(io::Error::new(io::ErrorKind::NotFound, "no wsl"))
        });
        for _ in 0..3 {
            assert_eq!(
                updates.recv_timeout(Duration::from_secs(5)),
                Ok(Update::Down(Down::StartFailed("no wsl".into())))
            );
        }
        let started = Instant::now();
        watcher.stop().join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        while updates.try_recv().is_ok() {}
        assert_eq!(updates.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    }

    #[cfg(windows)]
    #[test]
    fn uses_the_system_wsl() {
        let path = wsl_exe();
        assert!(path.is_absolute() && path.ends_with(r"System32\wsl.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn exclusive_root_until_owner_exits() {
        let root = format!(".cache/adk-watcher-test/lock-{}", std::process::id());
        let owner = lock_root(&root).unwrap();
        assert!(lock_path(&root).exists());
        let error = lock_root(&root).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        drop(owner);
        assert!(!lock_path(&root).exists());
        drop(lock_root(&root).unwrap());
        assert!(!lock_path(&root).exists());
    }

    #[cfg(windows)]
    fn mock(script: &'static str) -> (Watcher, Receiver<Update>) {
        Watcher::run(String::new(), Timing::for_poll(1), move || {
            Command::new("python")
                .args(["-I", "-B", "-c", script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        })
    }

    #[cfg(windows)]
    #[test]
    fn stderr_after_stdout_eof_is_kept_and_snapshot_clears_old_error() {
        let (watcher, updates) = mock(
            r#"
import os, time
os.write(1,b"ERR recovered\nOK []\n")
os.close(1)
time.sleep(0.1)
os.write(2,b"final error")
raise SystemExit(7)
"#,
        );
        let mut tracker = Tracker::default();
        loop {
            let update = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            let exited = matches!(update, Update::Down(_));
            update.apply_to(&mut tracker, Instant::now());
            if exited {
                break;
            }
        }
        assert_eq!(
            tracker.last_error(),
            Some("WSL 端程序結束（代碼 7），稍後自動重連：final error")
        );
        watcher.stop().join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn bad_records_keep_their_text_and_old_messages_are_dropped() {
        let (watcher, updates) = mock(
            r#"
import os
os.write(1,b"LOG stale\nOK []\nOK broken\nline one\nline two\n")
"#,
        );
        let mut updates = std::iter::from_fn(|| updates.recv_timeout(Duration::from_secs(5)).ok());
        assert!(updates.any(|u| matches!(u, Update::Invalid { line, .. } if line == "OK broken")));
        let down = updates.find_map(|u| match u {
            Update::Down(Down::Exited { detail, .. }) => Some(detail),
            _ => None,
        });
        assert_eq!(down.as_deref(), Some("line one；line two"));
        watcher.stop().join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn stop_interrupts_drain_while_child_is_still_alive() {
        let (watcher, updates) = mock(
            r#"
import os, time
os.close(1)
time.sleep(0.1)
os.write(2,b"draining\n")
time.sleep(10)
"#,
        );
        assert_eq!(
            updates.recv_timeout(Duration::from_secs(5)).unwrap(),
            Update::Stderr("draining".into())
        );
        let started = Instant::now();
        watcher.stop().join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
