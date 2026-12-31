//! Runs wsl/desktop.sh through wsl.exe and keeps it alive: reconnects with backoff and
//! restarts a watcher that stops talking. Decisions about sessions stay in adk-core.

mod bundle;
mod supervisor;

pub use bundle::{Config, Web};
pub use supervisor::Timing;

use adk_core::{Event, Notification, Tracker};
use std::{
    fmt, io,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Update {
    Event(Event),
    /// A record that could not be decoded. The watcher is still running.
    Invalid(String),
    Stderr(String),
    /// The process is gone, and any earlier WebReady is void. A restart follows by itself.
    Down(Down),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Down {
    StartFailed(String),
    /// `detail` is the last free-form message, which often explains the exit.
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
            } => f.write_str(reason),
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

impl Update {
    /// Feed this update to the tracker.
    pub fn apply_to(self, tracker: &mut Tracker, now: Instant) -> Option<Notification> {
        match self {
            Update::Event(event) => return tracker.apply(event, now),
            Update::Down(down) => tracker.disconnect(down.to_string()),
            Update::Invalid(_) | Update::Stderr(_) => {}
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
        let distro = config.distro.clone();
        Ok(Self::run(config.script(), timing, move || {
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

// Reserve the name across distributions as the default distro may also be named explicitly.
// Keep the empty file in place: removing a locked inode would allow a second owner.
fn lock_root(root: &str) -> io::Result<std::fs::File> {
    let path = std::env::temp_dir().join(format!("adk-{}.lock", root.replace('/', "_")));
    let file = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    file.try_lock().map_err(io::Error::from)?;
    Ok(file)
}

fn spawn_wsl(distro: Option<&str>) -> io::Result<Child> {
    let mut command = Command::new("wsl.exe");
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
        assert_eq!(tracker.last_error(), Some("NOTFOUND agent-deck"));
        exited(None).apply_to(&mut tracker, now);
        assert!(tracker.last_error().unwrap().contains("bye"));
        Update::Down(Down::Stalled(Duration::ZERO)).apply_to(&mut tracker, now);
        assert_eq!(
            tracker.last_error(),
            Some("agent-deck 沒有回應，重新連線中…")
        );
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

    #[test]
    fn exclusive_root_until_owner_exits() {
        let root = format!(".cache/adk-watcher-test/lock-{}", std::process::id());
        let owner = lock_root(&root).unwrap();
        assert!(lock_root(&root).is_err());
        drop(owner);
        assert!(lock_root(&root).is_ok());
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
