//! Pure watcher protocol and notification decisions. No WSL, network or desktop I/O.

use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    /// Empty when the watcher only provided a title. Never use the title as an open command.
    pub id: String,
    pub title: String,
    pub status: String,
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
            if !title.is_empty() {
                rows.push(Session {
                    id: id.to_owned(),
                    title: title.to_owned(),
                    status: value["status"].as_str().unwrap_or_default().to_lowercase(),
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
    last_notified: HashMap<String, u64>,
    cooldown_secs: u64,
    ignore_from: Vec<String>,
    pub paused: bool,
}

impl Default for Tracker {
    fn default() -> Self {
        Self::new(5, &["starting"])
    }
}

impl Tracker {
    pub fn new(cooldown_secs: u64, ignore_from: &[&str]) -> Self {
        Self {
            previous: None,
            waiting: Vec::new(),
            connected: false,
            last_notified: HashMap::new(),
            cooldown_secs,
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

    /// Apply a record at a monotonic timestamp in seconds. The legacy desktop groups
    /// all transitions in one snapshot into a single notification.
    pub fn apply(&mut self, event: Event, now_secs: u64) -> Vec<String> {
        let rows = match event {
            Event::Snapshot(rows) => rows,
            Event::Error(_) => {
                self.connected = false;
                return Vec::new();
            }
            _ => return Vec::new(),
        };
        self.connected = true;
        self.waiting.clear();
        let cooldown = self.cooldown_secs;
        self.last_notified
            .retain(|_, last| now_secs.saturating_sub(*last) < cooldown);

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
            if row.status != "waiting" {
                continue;
            }
            if let Some(prev) = self.previous.as_ref().and_then(|map| map.get(&key)) {
                if prev != "waiting"
                    && !self.ignore_from.contains(prev)
                    && !self.last_notified.contains_key(&key)
                {
                    self.last_notified.insert(key, now_secs);
                    fresh.push(row.title.clone());
                }
            }
            self.waiting.push(row);
        }
        let initial = self.previous.replace(current).is_none();
        if self.paused {
            return Vec::new();
        }
        if initial && !self.waiting.is_empty() {
            return vec![format!(
                "目前有 {} 個 session 等待你回覆",
                self.waiting.len()
            )];
        }
        match fresh.as_slice() {
            [] => Vec::new(),
            [name] => vec![format!("✅ {name} 等待你回覆")],
            names => vec![format!("✅ {} 個 session 等待你回覆", names.len())],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(t: &mut Tracker, now: u64, json: &str) -> Vec<String> {
        t.apply(parse_line(&format!("OK {json}")).unwrap(), now)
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
        let mut t = Tracker::default();
        let data = r#"prefix {"sessions":[
            {"id":"a","status":"WAITING"},
            {"sessions":[{"title":"中文","status":"waiting"}]},
            {"id":"c","status":"waiting","archived":true},
            {"status":"waiting"},
            {"id":"d","status":"running"}
        ]}"#;
        assert_eq!(update(&mut t, 0, data), ["目前有 2 個 session 等待你回覆"]);
        assert_eq!(t.total(), 3);
        assert_eq!(t.waiting()[0].title, "a");
        assert_eq!(t.waiting()[1].title, "中文");
        assert!(update(&mut t, 3, data).is_empty());
    }

    #[test]
    fn skips_new_starting_or_reappearing_sessions() {
        let mut t = Tracker::default();
        update(&mut t, 0, r#"{"id":"s","status":"starting"}"#);
        let waiting = r#"[{"id":"s","status":"waiting"},{"id":"new","status":"waiting"}]"#;
        assert!(update(&mut t, 3, waiting).is_empty());
        update(&mut t, 6, "[]");
        assert!(update(&mut t, 9, waiting).is_empty());
    }

    #[test]
    fn disconnect_and_web_failure_preserve_history() {
        let mut t = Tracker::default();
        update(&mut t, 0, r#"{"id":"a","status":"running"}"#);
        t.apply(parse_line("WEB FAIL PORT_IN_USE").unwrap(), 1);
        assert!(t.connected());
        t.apply(parse_line("ERR timeout").unwrap(), 2);
        assert!(!t.connected());
        let result = update(&mut t, 3, r#"{"id":"A","title":"修正","status":"waiting"}"#);
        assert_eq!(result, ["✅ 修正 等待你回覆"]);
        assert!(t.connected());
    }

    #[test]
    fn per_session_cooldown_expires_at_five_seconds() {
        let mut t = Tracker::default();
        let active = r#"[{"id":"x","status":"running"},{"id":"y","status":"idle"}]"#;
        let done = r#"[{"id":"x","status":"waiting"},{"id":"y","status":"waiting"}]"#;
        update(&mut t, 0, active);
        assert_eq!(
            update(&mut t, 1, r#"{"id":"x","status":"waiting"}"#),
            ["✅ x 等待你回覆"]
        );
        update(&mut t, 2, active);
        assert_eq!(update(&mut t, 3, done), ["✅ y 等待你回覆"]);
        update(&mut t, 4, active);
        assert_eq!(update(&mut t, 6, done), ["✅ x 等待你回覆"]);
        update(&mut t, 10, active);
        assert_eq!(update(&mut t, 11, done), ["✅ 2 個 session 等待你回覆"]);
    }

    #[test]
    fn pause_still_consumes_transitions_and_respects_custom_ignore_list() {
        let mut t = Tracker::new(0, &[" IDLE "]);
        let done = r#"{"title":"task","status":"waiting"}"#;
        let running = r#"{"title":"task","status":"running"}"#;
        update(&mut t, 0, r#"{"title":"task","status":"idle"}"#);
        assert!(update(&mut t, 1, done).is_empty());
        t.paused = true;
        update(&mut t, 2, running);
        assert!(update(&mut t, 3, done).is_empty());
        t.paused = false;
        assert!(update(&mut t, 4, done).is_empty());
        update(&mut t, 5, running);
        assert_eq!(update(&mut t, 6, done), ["✅ task 等待你回覆"]);
    }
}
