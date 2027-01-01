//! Pure watcher protocol and notification decisions. No WSL, network or desktop I/O.

use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    /// Empty when the watcher only provided a title. Never use the title as an open command.
    pub id: String,
    pub title: String,
    pub status: String,
    /// Display details. Empty when the watcher did not provide them.
    pub tool: String,
    pub group: String,
    pub path: String,
    /// Timestamp exactly as reported by agent-deck.
    pub waiting_since: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationKind {
    /// Sessions already waiting in the first snapshot.
    Initial,
    /// Sessions that changed to waiting since the previous snapshot.
    BecameWaiting,
}

/// One desktop notification. The UI chooses the wording and the click target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notification {
    pub kind: NotificationKind,
    /// Never empty.
    pub sessions: Vec<Session>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Snapshot(Vec<Session>),
    WebReady { port: u16, mode: String },
    WebDown(String),
    WebFail(String),
    Hello(String),
    Version(String),
    Error(String),
    Log(String),
}

fn collect_sessions(value: &Value, rows: &mut Vec<Session>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_sessions(item, rows);
            }
        }
        Value::Object(obj)
            if obj.contains_key("status")
                && (obj.contains_key("id") || obj.contains_key("title")) =>
        {
            if value["archived"] == true {
                return;
            }
            let id = value["id"].as_str().unwrap_or_default();
            let title = value["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let text = |key: &str| value[key].as_str().unwrap_or_default().to_owned();
            let mut status = text("status").to_lowercase();
            // agent-deck 1.16 calls a session running while background jobs outlive the answer. It
            // goes on by itself when they end, unless only services are left: see bg_mark in
            // adk_proxy.py, which tells the two apart.
            if status == "running" && value["substate"] == "background-service" {
                status = "waiting".into();
            }
            if !title.is_empty() {
                rows.push(Session {
                    id: id.to_owned(),
                    title: title.to_owned(),
                    status,
                    tool: text("tool"),
                    group: text("group"),
                    path: text("path"),
                    waiting_since: value["waiting_since"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                });
            }
        }
        Value::Object(obj) => {
            if let Some(items) = obj.get("sessions") {
                collect_sessions(items, rows);
            }
        }
        _ => {}
    }
}

/// Decode one stdout record from wsl/desktop.sh. Ignore unrelated shell messages as logs.
pub fn parse_line(line: &str) -> Result<Event, String> {
    let clean = line.replace('\0', "");
    let line = clean.trim_end_matches(['\r', '\n']);
    let (kind, payload) = line.split_once(' ').unwrap_or((line, ""));
    Ok(match kind {
        "OK" => {
            let start = payload.find(['[', '{']).ok_or("snapshot missing JSON")?;
            let data: Value = serde_json::from_str(&payload[start..]).map_err(|e| e.to_string())?;
            let mut rows = Vec::new();
            collect_sessions(&data, &mut rows);
            Event::Snapshot(rows)
        }
        "HELLO" => Event::Hello(payload.to_owned()),
        "VERSION" => Event::Version(payload.trim().to_owned()),
        "ERR" => Event::Error(payload.to_owned()),
        "LOG" => Event::Log(payload.to_owned()),
        "WEB" => {
            let (action, detail) = payload.split_once(' ').unwrap_or((payload, ""));
            match action {
                "READY" => {
                    let mut parts = detail.split_whitespace();
                    let port = parts
                        .next()
                        .and_then(|s| s.parse::<u16>().ok())
                        .filter(|&p| p != 0)
                        .ok_or("invalid web port")?;
                    let mode = parts.next().unwrap_or("direct");
                    if !matches!(mode, "proxy" | "direct") || parts.next().is_some() {
                        return Err("invalid web mode".into());
                    }
                    Event::WebReady {
                        port,
                        mode: mode.to_owned(),
                    }
                }
                "FAIL" => Event::WebFail(detail.to_owned()),
                "DOWN" => Event::WebDown(detail.to_owned()),
                _ => Event::Log(line.to_owned()),
            }
        }
        _ => Event::Log(line.to_owned()),
    })
}

#[derive(Debug)]
pub struct Tracker {
    previous: Option<HashMap<String, String>>,
    waiting: Vec<Session>,
    connected: bool,
    last_error: Option<String>,
    last_notified: HashMap<String, Instant>,
    cooldown: Duration,
    ignore_from: Vec<String>,
    pub paused: bool,
}

impl Default for Tracker {
    fn default() -> Self {
        Self::new(Duration::from_secs(5), &["starting"])
    }
}

impl Tracker {
    pub fn new(cooldown: Duration, ignore_from: &[&str]) -> Self {
        Self {
            previous: None,
            waiting: Vec::new(),
            connected: false,
            last_error: None,
            last_notified: HashMap::new(),
            cooldown,
            ignore_from: ignore_from
                .iter()
                .map(|s| s.trim().to_lowercase())
                .collect(),
            paused: false,
        }
    }

    pub fn waiting(&self) -> &[Session] {
        &self.waiting
    }

    pub fn total(&self) -> usize {
        self.previous.as_ref().map_or(0, HashMap::len)
    }

    pub fn connected(&self) -> bool {
        self.connected
    }

    /// Why the watcher is disconnected. Cleared by the next snapshot.
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// Record a lost watcher, such as process exit or a watchdog timeout. Session history
    /// is kept, so a change to waiting during the outage still notifies after reconnecting.
    /// Replaces any earlier error.
    pub fn disconnect(&mut self, reason: impl Into<String>) {
        self.connected = false;
        self.last_error = Some(reason.into());
    }

    /// Apply a record received at `now`. All transitions in one snapshot are grouped
    /// into a single notification, as in the legacy desktop.
    pub fn apply(&mut self, event: Event, now: Instant) -> Option<Notification> {
        let rows = match event {
            Event::Snapshot(rows) => rows,
            Event::Error(reason) => {
                self.disconnect(reason);
                return None;
            }
            _ => return None,
        };
        self.connected = true;
        self.last_error = None;
        self.waiting.clear();
        let cooldown = self.cooldown;
        self.last_notified
            .retain(|_, last| now.saturating_duration_since(*last) < cooldown);

        let mut current = HashMap::new();
        let mut fresh = Vec::new();
        for row in rows {
            let key = if row.id.is_empty() {
                &row.title
            } else {
                &row.id
            }
            .to_lowercase();
            current.insert(key.clone(), row.status.clone());
            let prev = self.previous.as_ref().and_then(|map| map.get(&key));
            // A session marked as read long ago may keep that mark, and then finishes as idle
            // without ever being waiting. That is an answer too.
            let read = row.status == "idle" && prev.is_some_and(|prev| prev == "running");
            if row.status != "waiting" && !read {
                continue;
            }
            if let Some(prev) = prev {
                if prev != "waiting"
                    && !self.ignore_from.contains(prev)
                    && !self.last_notified.contains_key(&key)
                {
                    self.last_notified.insert(key, now);
                    fresh.push(row.clone());
                }
            }
            if !read {
                self.waiting.push(row);
            }
        }
        let initial = self.previous.replace(current).is_none();
        let (kind, sessions) = if initial {
            (NotificationKind::Initial, self.waiting.clone())
        } else {
            (NotificationKind::BecameWaiting, fresh)
        };
        (!self.paused && !sessions.is_empty()).then_some(Notification { kind, sessions })
    }
}

#[cfg(test)]
mod tests {
    use super::NotificationKind::{BecameWaiting, Initial};
    use super::*;

    /// Drives a tracker on a synthetic clock, in milliseconds.
    struct Harness {
        tracker: Tracker,
        start: Instant,
    }

    impl Harness {
        fn new(tracker: Tracker) -> Self {
            Self {
                tracker,
                start: Instant::now(),
            }
        }

        fn line(&mut self, ms: u64, line: &str) -> Option<Notification> {
            let now = self.start + Duration::from_millis(ms);
            self.tracker.apply(parse_line(line).unwrap(), now)
        }

        fn update(&mut self, ms: u64, json: &str) -> Option<Notification> {
            self.line(ms, &format!("OK {json}"))
        }
    }

    fn titles(notification: Option<Notification>, kind: NotificationKind) -> Vec<String> {
        let notification = notification.expect("expected a notification");
        assert_eq!(notification.kind, kind);
        notification.sessions.into_iter().map(|s| s.title).collect()
    }

    #[test]
    fn only_background_jobs_that_end_keep_a_session_busy() {
        let mut h = Harness::new(Tracker::default());
        let row = |status: &str, substate: &str| {
            format!(r#"[{{"id":"a","title":"A","status":"{status}","substate":"{substate}"}}]"#)
        };
        assert!(h.update(0, &row("running", "")).is_none());
        // It waits for another agent, and goes on by itself.
        assert!(h
            .update(5_000, &row("running", "background-work"))
            .is_none());
        assert!(h.tracker.waiting().is_empty());
        let done = h.update(10_000, &row("running", "background-service"));
        assert_eq!(titles(done, BecameWaiting), ["A"]);
        assert_eq!(h.tracker.waiting().len(), 1);
        // The service ends: still the same answer.
        let ended = row("waiting", "idle-at-empty-prompt");
        assert!(h.update(20_000, &ended).is_none());
        assert!(h.update(30_000, &row("running", "")).is_none());
        assert!(h.tracker.waiting().is_empty());
    }

    #[test]
    fn an_answer_that_is_already_marked_as_read_is_reported_once() {
        let mut h = Harness::new(Tracker::default());
        let row = |status: &str| format!(r#"[{{"id":"a","title":"A","status":"{status}"}}]"#);
        assert!(h.update(0, &row("idle")).is_none());
        assert!(h.update(10_000, &row("running")).is_none());
        assert_eq!(titles(h.update(20_000, &row("idle")), BecameWaiting), ["A"]);
        assert!(h.tracker.waiting().is_empty());
        assert!(h.update(30_000, &row("idle")).is_none());
        // Reading a reported answer, or starting a session, is not another one.
        for status in ["waiting", "idle", "starting", "idle", "stopped", "idle"] {
            let reported = h.update(40_000, &row(status)).is_some();
            assert_eq!(reported, status == "waiting", "{status}");
        }
    }

    #[test]
    fn decodes_watcher_messages() {
        assert_eq!(
            parse_line("HE\0LLO /bin/ad\r\n"),
            Ok(Event::Hello("/bin/ad".into()))
        );
        assert_eq!(
            parse_line("VERSION 1.11.0"),
            Ok(Event::Version("1.11.0".into()))
        );
        assert_eq!(
            parse_line("WEB READY 8440 proxy"),
            Ok(Event::WebReady {
                port: 8440,
                mode: "proxy".into()
            })
        );
        assert_eq!(
            parse_line("WEB READY 8441"),
            Ok(Event::WebReady {
                port: 8441,
                mode: "direct".into()
            })
        );
        assert_eq!(
            parse_line("WEB FAIL EXITED msg"),
            Ok(Event::WebFail("EXITED msg".into()))
        );
        assert_eq!(parse_line("WEB DOWN"), Ok(Event::WebDown(String::new())));
        assert_eq!(
            parse_line("LOG PROXY_DOWN"),
            Ok(Event::Log("PROXY_DOWN".into()))
        );
        assert_eq!(parse_line("unrelated"), Ok(Event::Log("unrelated".into())));
    }

    #[test]
    fn rejects_invalid_records() {
        for line in [
            "OK",
            "OK {",
            "OK garbage",
            "WEB READY 0",
            "WEB READY 65536",
            "WEB READY 1 other",
        ] {
            assert!(parse_line(line).is_err(), "{line}");
        }
    }

    #[test]
    fn first_snapshot_is_a_summary_and_archived_sessions_are_hidden() {
        let mut h = Harness::new(Tracker::default());
        let data = r#"prefix {"sessions":[
            {"id":"a","status":"WAITING"},
            {"sessions":[{"title":"中文","status":"waiting"}]},
            {"id":"c","status":"waiting","archived":true},
            {"status":"waiting"},
            {"id":"d","status":"running"}
        ]}"#;
        assert_eq!(titles(h.update(0, data), Initial), ["a", "中文"]);
        assert_eq!(h.tracker.total(), 3);
        assert_eq!(h.tracker.waiting()[0].title, "a");
        assert_eq!(h.tracker.waiting()[1].title, "中文");
        assert_eq!(h.update(3000, data), None);
    }

    #[test]
    fn first_snapshot_without_waiting_sessions_is_silent() {
        let mut h = Harness::new(Tracker::default());
        assert_eq!(h.update(0, r#"{"id":"a","status":"running"}"#), None);
    }

    #[test]
    fn notification_carries_everything_needed_to_display_and_open_a_session() {
        let mut h = Harness::new(Tracker::default());
        h.update(
            0,
            r#"[{"id":"s-1","status":"running"},{"title":"no id","status":"running"}]"#,
        );
        let result = h.update(
            1000,
            r#"[{"id":"s-1","title":"Fix","status":"waiting","tool":"claude","group":"work",
                "path":"/src/app","waiting_since":"2026-12-31T12:00:00Z"},
                {"title":"no id","status":"waiting","tool":null}]"#,
        );
        let expected = Notification {
            kind: BecameWaiting,
            sessions: vec![
                Session {
                    id: "s-1".into(),
                    title: "Fix".into(),
                    status: "waiting".into(),
                    tool: "claude".into(),
                    group: "work".into(),
                    path: "/src/app".into(),
                    waiting_since: Some("2026-12-31T12:00:00Z".into()),
                },
                Session {
                    id: String::new(),
                    title: "no id".into(),
                    status: "waiting".into(),
                    tool: String::new(),
                    group: String::new(),
                    path: String::new(),
                    waiting_since: None,
                },
            ],
        };
        assert_eq!(result, Some(expected));
    }

    #[test]
    fn skips_new_starting_or_reappearing_sessions() {
        let mut h = Harness::new(Tracker::default());
        h.update(0, r#"{"id":"s","status":"starting"}"#);
        let waiting = r#"[{"id":"s","status":"waiting"},{"id":"new","status":"waiting"}]"#;
        assert_eq!(h.update(3000, waiting), None);
        h.update(6000, "[]");
        assert_eq!(h.update(9000, waiting), None);
    }

    #[test]
    fn disconnect_and_web_failure_preserve_history() {
        let mut h = Harness::new(Tracker::default());
        assert!(!h.tracker.connected());
        assert_eq!(h.tracker.last_error(), None);
        h.update(0, r#"{"id":"a","status":"running"}"#);
        h.line(1000, "WEB FAIL PORT_IN_USE");
        assert!(h.tracker.connected());
        assert_eq!(h.tracker.last_error(), None);
        assert_eq!(h.line(2000, "ERR timeout"), None);
        assert!(!h.tracker.connected());
        assert_eq!(h.tracker.last_error(), Some("timeout"));
        let result = h.update(3000, r#"{"id":"A","title":"修正","status":"waiting"}"#);
        assert_eq!(titles(result, BecameWaiting), ["修正"]);
        assert!(h.tracker.connected());
        assert_eq!(h.tracker.last_error(), None);
    }

    #[test]
    fn caller_can_report_a_lost_watcher() {
        let mut h = Harness::new(Tracker::default());
        let waiting = r#"{"id":"a","status":"waiting"}"#;
        h.update(0, waiting);
        h.tracker.disconnect("watcher exited (1)");
        assert!(!h.tracker.connected());
        assert_eq!(h.tracker.last_error(), Some("watcher exited (1)"));
        assert_eq!(h.tracker.waiting().len(), 1);
        h.tracker.disconnect("watchdog timeout");
        assert_eq!(h.tracker.last_error(), Some("watchdog timeout"));
        // Reconnecting is not a first snapshot: do not repeat the summary.
        assert_eq!(h.update(1000, waiting), None);
        assert!(h.tracker.connected());
        assert_eq!(h.tracker.last_error(), None);
    }

    #[test]
    fn cooldown_is_per_session() {
        let mut h = Harness::new(Tracker::default());
        let active = r#"[{"id":"x","status":"running"},{"id":"y","status":"idle"}]"#;
        let done = r#"[{"id":"x","status":"waiting"},{"id":"y","status":"waiting"}]"#;
        h.update(0, active);
        let only_x = h.update(1000, r#"{"id":"x","status":"waiting"}"#);
        assert_eq!(titles(only_x, BecameWaiting), ["x"]);
        h.update(2000, active);
        assert_eq!(titles(h.update(3000, done), BecameWaiting), ["y"]);
        h.update(4000, active);
        assert_eq!(titles(h.update(6000, done), BecameWaiting), ["x"]);
        h.update(10000, active);
        assert_eq!(titles(h.update(11000, done), BecameWaiting), ["x", "y"]);
    }

    #[test]
    fn cooldown_has_subsecond_precision() {
        let running = r#"{"id":"x","status":"running"}"#;
        let done = r#"{"id":"x","status":"waiting"}"#;
        // Notified at 900 ms, so the five seconds end at 5900 ms.
        for (at, notifies) in [(5000, false), (5899, false), (5900, true)] {
            let mut h = Harness::new(Tracker::default());
            h.update(0, running);
            assert!(h.update(900, done).is_some());
            h.update(2000, running);
            assert_eq!(h.update(at, done).is_some(), notifies, "{at} ms");
        }
    }

    #[test]
    fn pause_still_consumes_transitions_and_respects_custom_ignore_list() {
        let mut h = Harness::new(Tracker::new(Duration::ZERO, &[" IDLE "]));
        let done = r#"{"title":"task","status":"waiting"}"#;
        let running = r#"{"title":"task","status":"running"}"#;
        h.update(0, r#"{"title":"task","status":"idle"}"#);
        assert_eq!(h.update(1000, done), None);
        h.tracker.paused = true;
        h.update(2000, running);
        assert_eq!(h.update(3000, done), None);
        h.tracker.paused = false;
        assert_eq!(h.update(4000, done), None);
        h.update(5000, running);
        assert_eq!(titles(h.update(6000, done), BecameWaiting), ["task"]);
    }

    #[test]
    fn pause_consumes_the_first_summary() {
        let mut h = Harness::new(Tracker::default());
        h.tracker.paused = true;
        let waiting = r#"{"id":"a","status":"waiting"}"#;
        assert_eq!(h.update(0, waiting), None);
        h.tracker.paused = false;
        assert_eq!(h.update(1000, waiting), None);
    }
}
