//! Runs the real wsl.exe and wsl/desktop.sh against a fake agent-deck. Every test has its
//! own WSL directory and ports, so these can run next to each other and next to the
//! installed desktop. Run with: Preview.cmd --test-wsl
#![cfg(windows)]

use adk_core::{Event, Notification, NotificationKind, Tracker};
use adk_watcher::{Config, Down, Timing, Update, Watcher, Web};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::mpsc::Receiver,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const WAIT: Duration = Duration::from_secs(30);

fn bash(script: &str) -> String {
    let mut child = Command::new("wsl.exe")
        .args(["-e", "bash", "--noprofile", "--norc", "-s"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(script.as_bytes()).unwrap();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "bash failed: {script}");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// A WSL directory with a fake agent-deck. Removes its processes and files at the end.
struct Sandbox {
    root: String,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sandbox = Self {
            root: format!(".cache/adk-watcher-test/{name}-{nanos}"),
        };
        let fake = include_str!("fake-agent-deck.py").replace("\r\n", "\n");
        bash(&format!(
            "set -e\nmkdir -p ~/{0}/fake\ncd ~/{0}/fake\n\
             cat > agent-deck <<'__FAKE__'\n{fake}\n__FAKE__\nchmod +x agent-deck\n",
            sandbox.root
        ));
        sandbox.mode("ok");
        sandbox.sessions("[]");
        sandbox
    }

    /// Replace a control file in one step, so the fake never reads a partial one.
    fn put(&self, file: &str, text: &str) {
        bash(&format!(
            "cd ~/{}/fake && printf %s '{text}' > {file}.new && mv {file}.new {file}",
            self.root
        ));
    }

    fn mode(&self, mode: &str) {
        self.put("mode", mode);
    }

    fn sessions(&self, json: &str) {
        self.put("sessions.json", json);
    }

    fn pid(&self, name: &str) -> String {
        bash(&format!("cat ~/{}/run/{name}.pid", self.root))
    }

    /// Command lines of everything started from this directory.
    fn processes(&self) -> String {
        bash(&format!("pgrep -af '{}' || true", self.root))
    }

    fn assert_cleaned_up(&self) {
        let deadline = Instant::now() + WAIT;
        while !self.processes().is_empty() {
            assert!(Instant::now() < deadline, "left: {}", self.processes());
            thread::sleep(Duration::from_millis(200));
        }
        assert_eq!(
            bash(&format!("ls ~/{}/run/ | grep pid || true", self.root)),
            ""
        );
    }

    fn start(&self, web: Option<Web>, stall: Duration) -> Client {
        self.start_command("fake/agent-deck", web, stall)
    }

    fn start_command(&self, command: &str, web: Option<Web>, stall: Duration) -> Client {
        let config = Config {
            // Blank settings must behave like missing ones.
            distro: Some(String::new()),
            root: self.root.clone(),
            agent_deck: format!("~/{}/{command}", self.root),
            profile: Some(String::new()),
            poll_secs: 1,
            web,
            version: "test".into(),
        };
        let timing = Timing {
            retry_min: Duration::from_millis(100),
            retry_max: Duration::from_secs(1),
            stall,
        };
        let (watcher, updates) = Watcher::start(&config, timing).unwrap();
        Client {
            _watcher: watcher,
            updates,
            tracker: Tracker::default(),
        }
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // Only matters after a failed test. The directory name is unique to this run.
        bash(&format!(
            "pkill -9 -f '{0}'; rm -rf ~/'{0}'; rmdir ~/.cache/adk-watcher-test 2>/dev/null; true",
            self.root
        ));
    }
}

struct Client {
    _watcher: Watcher,
    updates: Receiver<Update>,
    tracker: Tracker,
}

impl Client {
    /// Track updates until one matches. Returns it with the notifications on the way.
    fn until(
        &mut self,
        what: &str,
        found: impl Fn(&Update) -> bool,
    ) -> (Update, Vec<Notification>) {
        let deadline = Instant::now() + WAIT;
        let mut notifications = Vec::new();
        let mut seen = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let Ok(update) = self.updates.recv_timeout(left) else {
                panic!("no {what} after {seen:#?}");
            };
            notifications.extend(update.clone().apply_to(&mut self.tracker, Instant::now()));
            if found(&update) {
                return (update, notifications);
            }
            seen.push(update);
        }
    }

    fn snapshot(&mut self, status: &str) -> Vec<Notification> {
        let matches = |u: &Update| {
            matches!(u, Update::Event(Event::Snapshot(rows))
                if rows.first().is_some_and(|s| s.status == status))
        };
        self.until(status, matches).1
    }

    fn web_ready(&mut self) -> Event {
        let ready =
            |u: &Update| matches!(u, Update::Event(Event::WebReady { .. } | Event::WebFail(_)));
        match self.until("web", ready).0 {
            Update::Event(event) => event,
            other => unreachable!("{other:?}"),
        }
    }
}

const RUNNING: &str = r#"[{"id":"s-1","title":"修正","tool":"claude","status":"running"}]"#;
const WAITING: &str = r#"[{"id":"s-1","title":"修正","tool":"claude","status":"waiting"}]"#;

#[test]
#[ignore = "needs WSL"]
fn reports_transitions_and_errors_then_cleans_up() {
    let sandbox = Sandbox::new("status");
    sandbox.sessions(RUNNING);
    let mut client = sandbox.start(None, WAIT);
    assert_eq!(client.snapshot("running"), []);
    assert!(client.tracker.connected());

    sandbox.sessions(WAITING);
    let notifications = client.snapshot("waiting");
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].kind, NotificationKind::BecameWaiting);
    let session = &notifications[0].sessions[0];
    assert_eq!(
        (&*session.id, &*session.title, &*session.tool),
        ("s-1", "修正", "claude")
    );

    sandbox.mode("fail");
    client.until("error", |u| matches!(u, Update::Event(Event::Error(_))));
    assert!(!client.tracker.connected());
    let error = client.tracker.last_error().unwrap();
    assert!(
        error.contains("rc=1") && error.contains("fake failure"),
        "{error}"
    );

    sandbox.mode("ok");
    client.snapshot("waiting");
    assert!(client.tracker.connected());

    drop(client);
    sandbox.assert_cleaned_up();
}

#[test]
#[ignore = "needs WSL"]
fn reconnects_after_a_crash_and_replaces_leftover_web_processes() {
    let sandbox = Sandbox::new("web");
    sandbox.sessions(RUNNING);
    let ports = bash(
        "python3 -c 'import socket\na, b = socket.socket(), socket.socket()\n\
         a.bind((\"127.0.0.1\", 0)); b.bind((\"127.0.0.1\", 0))\n\
         print(a.getsockname()[1], b.getsockname()[1])'",
    );
    let (port, agent_deck_port) = ports.split_once(' ').unwrap();
    let web = Web {
        port: port.parse().unwrap(),
        agent_deck_port: agent_deck_port.parse().unwrap(),
        token: "0123456789abcdef".repeat(2),
    };
    let ready = Event::WebReady {
        port: web.port,
        mode: "proxy".into(),
    };
    let mut client = sandbox.start(Some(web), WAIT);
    assert_eq!(client.web_ready(), ready);
    client.snapshot("running");
    let old = [sandbox.pid("web"), sandbox.pid("proxy")];

    // SIGKILL skips the cleanup trap, so the web processes stay behind.
    bash(&format!("kill -9 {}", sandbox.pid("desktop")));
    client.until("exit", |u| matches!(u, Update::Down(Down::Exited { .. })));
    assert!(!client.tracker.connected());

    // The session starts waiting while disconnected.
    sandbox.sessions(WAITING);
    assert_eq!(client.web_ready(), ready);
    for pid in old {
        assert_eq!(
            bash(&format!("kill -0 {pid} 2>/dev/null && echo alive || true")),
            ""
        );
    }
    // The reconnect may still have read the old list once.
    let notifications = client.snapshot("waiting");
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].kind, NotificationKind::BecameWaiting);

    drop(client);
    sandbox.assert_cleaned_up();
}

#[test]
#[ignore = "needs WSL"]
fn restarts_a_silent_watcher() {
    let sandbox = Sandbox::new("stall");
    sandbox.sessions(RUNNING);
    // Longer than the 5 seconds a new desktop.sh waits for a stuck predecessor.
    let mut client = sandbox.start(None, Duration::from_secs(8));
    client.snapshot("running");
    sandbox.mode("hang");
    client.until("stall", |u| matches!(u, Update::Down(Down::Stalled(_))));
    assert!(!client.tracker.connected());

    sandbox.mode("ok");
    client.snapshot("running");
    assert!(client.tracker.connected());

    drop(client);
    sandbox.assert_cleaned_up();
}

#[test]
#[ignore = "needs WSL"]
fn explains_a_missing_agent_deck() {
    let sandbox = Sandbox::new("missing");
    let mut client = sandbox.start_command("no-such-command", None, WAIT);
    let (update, _) = client.until("exit", |u| matches!(u, Update::Down(_)));
    assert!(
        matches!(update, Update::Down(Down::Exited { code: Some(3), .. })),
        "{update:?}"
    );
    let error = client.tracker.last_error().unwrap();
    assert!(
        error.starts_with("WSL 內找不到 agent-deck（") && error.contains("no-such-command"),
        "{error}"
    );

    drop(client);
    sandbox.assert_cleaned_up();
}
