//! What the desktop should do, without doing it: no windows, tray, network or threads.

use crate::icon::Badge;
use adk_core::{Event, Notification, NotificationKind, Session, Tracker};
use adk_watcher::Update;
use std::time::Instant;
use tauri::Url;

pub enum Action {
    Update(Update),
    /// Show the window, on this session if given.
    Open(Option<String>),
    /// The last Show needs no more waiting: the page switched, or was loaded directly.
    Settled,
    TogglePause,
    TestNotice,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub body: String,
    /// Opened by a click. None shows the window as it is.
    pub session: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Target {
    /// Full address, including the login token.
    pub url: Url,
    pub session: Option<String>,
    /// The proxy can ask an open page to switch sessions without reloading it.
    pub proxy: bool,
}

impl std::fmt::Debug for Target {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Target")
            .field("origin", &self.url.origin().ascii_serialization())
            .field("proxy", &self.proxy)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Notify(Notice),
    Show(Target),
    /// Reconcile an existing window without stealing focus or opening a hidden one.
    Recover(Target),
    CancelSwitch,
}

/// Tray contents. Compared with the previous one, so an open menu is not replaced for nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tray {
    pub badge: Badge,
    pub tooltip: String,
    pub status: String,
    /// Why the window cannot be opened, if sessions are still being watched.
    pub web: Option<String>,
    /// Session id (None cannot be opened) and label.
    pub waiting: Vec<(Option<String>, String)>,
    pub more: usize,
    pub paused: bool,
}

pub struct Model {
    tracker: Tracker,
    token: Option<String>,
    ports: Vec<u16>,
    /// Port, and whether the proxy is serving it.
    web: Option<(u16, bool)>,
    web_error: Option<String>,
    web_error_shown: bool,
    last_endpoint: Option<(u16, bool)>,
    /// An Open that arrived before the web UI. The outer None means nothing is waiting.
    pending: Option<Option<String>>,
    /// Session that the open page was asked to show and has not confirmed.
    switching: Option<String>,
}

const MENU_ROWS: usize = 15;

impl Model {
    /// `ports` are the only ones the web UI may announce. Opens the window once it is ready.
    pub fn new(ports: Vec<u16>, token: Option<String>) -> Self {
        Self {
            tracker: crate::settings::tracker(),
            token,
            ports,
            web: None,
            web_error: None,
            web_error_shown: false,
            last_endpoint: None,
            pending: Some(None),
            switching: None,
        }
    }

    pub fn start_hidden(&mut self) {
        self.pending = None;
    }

    pub fn handle(&mut self, action: Action, now: Instant) -> Vec<Effect> {
        match action {
            Action::Update(update) => self.update(update, now),
            Action::Open(session) => self.open(session),
            Action::Settled => {
                self.switching = None;
                Vec::new()
            }
            Action::TogglePause => {
                self.tracker.paused = !self.tracker.paused;
                Vec::new()
            }
            Action::TestNotice => vec![notice("✅ 測試通知", "看到這則訊息，代表通知功能正常。")],
        }
    }

    fn update(&mut self, update: Update, now: Instant) -> Vec<Effect> {
        let mut effects = Vec::new();
        let previous = self.web;
        match &update {
            Update::Event(Event::WebReady { port, mode }) if self.ports.contains(port) => {
                let next = (*port, mode == "proxy");
                let recovering = self.last_endpoint.is_some() && previous != Some(next);
                if previous.is_some() && recovering {
                    self.keep_switch();
                }
                self.web = Some(next);
                self.last_endpoint = Some(next);
                self.web_error = None;
                self.web_error_shown = false;
                if let Some(session) = self.pending.take() {
                    effects.extend(self.open(session));
                } else if recovering {
                    effects.push(Effect::Recover(self.target(next, None)));
                }
            }
            Update::Event(Event::WebFail(detail)) => {
                self.web = None;
                let error = web_error(detail);
                if !self.web_error_shown {
                    self.web_error_shown = true;
                    effects.push(notice(
                        "Agent Deck 視窗無法開啟",
                        &format!("{error}\n正在等待重新連線。"),
                    ));
                }
                self.web_error = Some(error);
            }
            Update::Event(Event::WebDown(_)) => {
                self.web = None;
                self.web_error = Some("agent-deck web 停止了，等待自動重啟".into());
            }
            Update::Event(Event::Log(message))
                if previous.is_some_and(|(_, proxy)| proxy)
                    && matches!(
                        message.split_whitespace().next(),
                        Some("PROXY_DOWN" | "PROXY_FAIL")
                    ) =>
            {
                self.web = None;
                self.web_error = Some("桌面代理已停止，等待重新連線".into());
            }
            Update::Down(_) => {
                self.web = None;
                self.web_error = None;
            }
            _ => {}
        }
        if self.web.is_none() {
            self.keep_switch();
        }
        if previous.is_some() && self.web != previous {
            effects.insert(0, Effect::CancelSwitch);
        }
        if let Some(notification) = update.apply_to(&mut self.tracker, now) {
            effects.push(Effect::Notify(describe(&notification)));
        }
        effects
    }

    fn open(&mut self, session: Option<String>) -> Vec<Effect> {
        let Some(endpoint) = self.web else {
            // A tray activation must not erase a more specific notification click.
            if session.is_some() || self.pending.is_none() {
                self.pending = Some(session);
            }
            let reason = self.web_error.as_deref().or(self.tracker.last_error());
            return vec![match reason {
                Some(error) => notice("Agent Deck 視窗還無法開啟", error),
                None => notice("Agent Deck", "Web 介面啟動中，好了會自動開啟視窗…"),
            }];
        };
        // Only the proxy can ask a page to switch. Otherwise the page is simply loaded.
        self.switching = session.clone().filter(|_| endpoint.1);
        vec![Effect::Show(self.target(endpoint, session))]
    }

    /// The page went away before it confirmed a switch. Open that session again on recovery.
    fn keep_switch(&mut self) {
        if let Some(session) = self.switching.take() {
            if !matches!(self.pending, Some(Some(_))) {
                self.pending = Some(Some(session));
            }
        }
    }

    fn target(&self, (port, proxy): (u16, bool), session: Option<String>) -> Target {
        let mut url = Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid base URL");
        if let Some(id) = &session {
            // Encodes the id, so it cannot add path segments or a query.
            url.path_segments_mut()
                .expect("http URLs have a path")
                .clear()
                .extend(["s", id]);
        }
        if let Some(token) = &self.token {
            url.query_pairs_mut().append_pair("token", token);
        }
        Target {
            url,
            session,
            proxy,
        }
    }

    pub fn tray(&self) -> Tray {
        let waiting = self.tracker.waiting();
        let (count, total) = (waiting.len(), self.tracker.total());
        let status = if !self.tracker.connected() {
            self.tracker.last_error().unwrap_or("連線中…").to_owned()
        } else if self.tracker.paused {
            format!("通知已暫停（{count} 個等待回覆）")
        } else if count > 0 {
            format!("{count} / {total} 個 session 等待你回覆")
        } else {
            format!("{total} 個 session，沒有等待中的")
        };
        let badge = if !self.tracker.connected() {
            match self.tracker.last_error() {
                Some(_) => Badge::Error,
                None => Badge::Connecting,
            }
        } else if self.tracker.paused {
            Badge::Paused(count)
        } else if count > 0 {
            Badge::Waiting(count)
        } else {
            Badge::Quiet
        };
        Tray {
            badge,
            // Windows cuts tooltips at 127 UTF-16 units.
            tooltip: limit(&format!("Agent Deck · {status}"), 60),
            status: limit(&status, 60),
            web: self
                .web_error
                .as_ref()
                .filter(|_| self.tracker.connected())
                .map(|error| limit(&format!("視窗：{error}"), 60)),
            waiting: waiting
                .iter()
                .take(MENU_ROWS)
                .map(|s| (session_id(s), label(s)))
                .collect(),
            more: count.saturating_sub(MENU_ROWS),
            paused: self.tracker.paused,
        }
    }
}

fn session_id(session: &Session) -> Option<String> {
    (!session.id.is_empty()).then(|| session.id.clone())
}

fn label(session: &Session) -> String {
    let mut parts = vec![limit(&session.title, 40)];
    parts.extend(
        [&session.tool, &session.group]
            .into_iter()
            .filter(|s| !s.is_empty())
            .map(|s| limit(s, 30)),
    );
    parts.join(" · ")
}

fn notice(title: &str, body: &str) -> Effect {
    Effect::Notify(Notice {
        title: title.into(),
        body: body.into(),
        session: None,
    })
}

fn describe(notification: &Notification) -> Notice {
    let sessions = &notification.sessions;
    let title = match (notification.kind, sessions.as_slice()) {
        (NotificationKind::Initial, all) => format!("目前有 {} 個 session 等待你回覆", all.len()),
        (NotificationKind::BecameWaiting, [one]) => {
            format!("✅ {} 等待你回覆", limit(&one.title, 60))
        }
        (NotificationKind::BecameWaiting, all) => {
            format!("✅ {} 個 session 等待你回覆", all.len())
        }
    };
    let body = match sessions.as_slice() {
        [one] if notification.kind == NotificationKind::BecameWaiting => {
            let about: Vec<_> = [one.tool.as_str(), one.group.as_str()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect();
            [about.join(" · "), one.path.clone()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        }
        all => all
            .iter()
            .map(|s| format!("• {}", s.title))
            .collect::<Vec<_>>()
            .join("\n"),
    };
    Notice {
        title,
        body: limit(&body, 250),
        session: sessions.iter().find_map(session_id),
    }
}

/// Wording for `WEB FAIL <code> <detail>`.
fn web_error(detail: &str) -> String {
    let (code, rest) = detail.split_once(' ').unwrap_or((detail, ""));
    match code {
        "PORT_IN_USE" => format!("連接埠 {rest} 已被占用"),
        "TIMEOUT" => "agent-deck web 啟動逾時".into(),
        "EXITED" => format!("agent-deck web 啟動失敗：{}", limit(rest, 120)),
        _ => limit(detail, 140),
    }
}

fn limit(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.into();
    }
    text.chars().take(max - 1).chain(['…']).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use adk_core::parse_line;
    use adk_watcher::Down;

    const TOKEN: &str = "feedfacefeedfacefeedfacefeedface";

    fn model() -> Model {
        Model::new(vec![50001, 50002], Some(TOKEN.into()))
    }

    fn feed(model: &mut Model, line: &str) -> Vec<Effect> {
        let update = Update::Event(parse_line(line).unwrap());
        model.handle(Action::Update(update), Instant::now())
    }

    fn open(model: &mut Model, id: &str) -> Vec<Effect> {
        model.handle(Action::Open(Some(id.into())), Instant::now())
    }

    fn shown(effects: &[Effect]) -> &Target {
        match effects {
            [Effect::Show(target)] => target,
            other => panic!("expected one window, got {other:?}"),
        }
    }

    fn noticed(effects: &[Effect]) -> &Notice {
        match effects {
            [Effect::Notify(notice)] => notice,
            other => panic!("expected one notice, got {other:?}"),
        }
    }

    #[test]
    fn opens_the_window_once_when_the_web_ui_is_ready() {
        let mut m = model();
        let effects = feed(&mut m, "WEB READY 50001 proxy");
        let target = shown(&effects);
        assert_eq!(
            target.url.as_str(),
            format!("http://127.0.0.1:50001/?token={TOKEN}")
        );
        assert!(target.proxy);
        // A restarted web UI must not pull the window to the front.
        assert_eq!(feed(&mut m, "WEB READY 50001 proxy"), []);
    }

    #[test]
    fn ignores_ports_it_did_not_configure() {
        let mut m = model();
        assert_eq!(feed(&mut m, "WEB READY 8440 proxy"), []);
        assert!(matches!(open(&mut m, "a")[..], [Effect::Notify(_)]));
    }

    #[test]
    fn a_notification_click_leads_to_its_session() {
        let mut m = model();
        feed(&mut m, "WEB READY 50002");
        feed(
            &mut m,
            r#"OK [{"id":"a/b?","title":"修正","status":"running"}]"#,
        );
        let effects = feed(
            &mut m,
            r#"OK [{"id":"a/b?","title":"修正","status":"waiting","tool":"claude","group":"work","path":"/src"}]"#,
        );
        let notice = noticed(&effects);
        assert_eq!(notice.title, "✅ 修正 等待你回覆");
        assert_eq!(notice.body, "claude · work\n/src");
        let session = notice.session.clone();
        let effects = m.handle(Action::Open(session), Instant::now());
        let target = shown(&effects);
        assert_eq!(target.url.path(), "/s/a%2Fb%3F");
        assert_eq!(target.session.as_deref(), Some("a/b?"));
        assert!(!target.proxy);
    }

    #[test]
    fn grouped_notifications_open_the_first_session_with_an_id() {
        let mut m = model();
        let effects = feed(
            &mut m,
            r#"OK [{"title":"no id","status":"waiting"},{"id":"b","status":"waiting"}]"#,
        );
        let notice = noticed(&effects);
        assert_eq!(notice.title, "目前有 2 個 session 等待你回覆");
        assert_eq!(notice.body, "• no id\n• b");
        assert_eq!(notice.session.as_deref(), Some("b"));
    }

    #[test]
    fn a_click_while_disconnected_is_kept_until_the_web_ui_returns() {
        let mut m = model();
        feed(&mut m, "WEB READY 50001 proxy");
        let down = Update::Down(Down::Stalled(Default::default()));
        m.handle(Action::Update(down), Instant::now());
        let effects = open(&mut m, "x");
        assert!(noticed(&effects).body.contains("重新連線"));
        let effects = feed(&mut m, "WEB READY 50001 proxy");
        assert_eq!(shown(&effects).session.as_deref(), Some("x"));
    }

    #[test]
    fn web_failure_is_reported_once_per_outage_and_keeps_pending() {
        let mut m = model();
        let effects = feed(&mut m, "WEB FAIL PORT_IN_USE 50002");
        assert!(noticed(&effects).body.starts_with("連接埠 50002 已被占用"));
        assert_eq!(feed(&mut m, "WEB FAIL PORT_IN_USE 50002"), []);
        let effects = open(&mut m, "x");
        assert_eq!(noticed(&effects).body, "連接埠 50002 已被占用");
        assert_eq!(feed(&mut m, "WEB FAIL TIMEOUT"), []);
        m.handle(Action::Open(None), Instant::now());
        assert_eq!(
            shown(&feed(&mut m, "WEB READY 50001 proxy"))
                .session
                .as_deref(),
            Some("x")
        );
        assert!(matches!(
            feed(&mut m, "WEB FAIL TIMEOUT").as_slice(),
            [Effect::CancelSwitch, Effect::Notify(_)]
        ));
    }

    #[test]
    fn tray_follows_the_sessions() {
        let mut m = model();
        assert_eq!(m.tray().status, "連線中…");
        assert_eq!(m.tray().badge, Badge::Connecting);
        let rows: Vec<_> = (0..17)
            .map(|i| {
                format!(r#"{{"id":"s{i}","title":"t{i}","tool":"claude","status":"waiting"}}"#)
            })
            .collect();
        feed(&mut m, &format!("OK [{}]", rows.join(",")));
        let tray = m.tray();
        assert_eq!(tray.waiting.len(), 15);
        assert_eq!(tray.waiting[0], (Some("s0".into()), "t0 · claude".into()));
        assert_eq!((tray.more, tray.paused), (2, false));
        assert!(tray.tooltip.contains("17 / 17"));
        assert_eq!(tray.badge, Badge::Waiting(17));
        m.handle(Action::TogglePause, Instant::now());
        assert!(m.tray().paused && m.tray().status.contains("暫停"));
        assert_eq!(m.tray().badge, Badge::Paused(17));
        feed(&mut m, r#"OK [{"title":"only title","status":"waiting"}]"#);
        assert_eq!(m.tray().waiting, [(None, "only title".into())]);
        m.handle(Action::TogglePause, Instant::now());
        feed(&mut m, "OK []");
        assert_eq!((m.tray().badge, m.tray().web), (Badge::Quiet, None));
        feed(&mut m, "WEB FAIL TIMEOUT");
        assert!(m.tray().web.unwrap().contains("逾時"));
        feed(&mut m, "ERR boom");
        assert!(m.tray().status.contains("boom"));
        assert_eq!((m.tray().badge, m.tray().web), (Badge::Error, None));
    }

    #[test]
    fn paused_updates_do_not_notify() {
        let mut m = model();
        m.handle(Action::TogglePause, Instant::now());
        assert_eq!(feed(&mut m, r#"OK [{"id":"a","status":"waiting"}]"#), []);
    }

    #[test]
    fn long_text_is_cut_at_characters() {
        assert_eq!(limit("一二三", 3), "一二三");
        assert_eq!(limit("一二三四", 3), "一二…");
        let mut m = model();
        feed(&mut m, &format!("ERR {}", "🙂".repeat(200)));
        assert!(m.tray().tooltip.encode_utf16().count() <= 127);
    }

    #[test]
    fn proxy_loss_and_mode_changes_are_reconciled() {
        let mut m = model();
        feed(&mut m, "WEB READY 50001 proxy");
        assert_eq!(feed(&mut m, "LOG PROXY_DOWN exit"), [Effect::CancelSwitch]);
        assert!(noticed(&open(&mut m, "build")).body.contains("代理"));
        feed(&mut m, "WEB FAIL TIMEOUT");
        let effects = feed(&mut m, "WEB READY 50002 direct");
        assert_eq!(shown(&effects).url.path(), "/s/build");
        assert!(!format!("{effects:?}").contains(TOKEN));
        assert!(matches!(feed(&mut m,"WEB READY 50001 proxy").as_slice(),
            [Effect::CancelSwitch, Effect::Recover(target)] if target.proxy));
    }

    #[test]
    fn a_switch_interrupted_by_an_outage_is_repeated() {
        for outage in ["LOG PROXY_DOWN exit", "WEB DOWN exit"] {
            let mut m = model();
            feed(&mut m, "WEB READY 50001 proxy");
            open(&mut m, "build");
            assert_eq!(feed(&mut m, outage), [Effect::CancelSwitch]);
            let effects = feed(&mut m, "WEB READY 50001 proxy");
            assert_eq!(shown(&effects).session.as_deref(), Some("build"));
        }
        // The endpoint may also change without a report that the old one went away.
        let mut m = model();
        feed(&mut m, "WEB READY 50001 proxy");
        open(&mut m, "build");
        assert!(matches!(feed(&mut m, "WEB READY 50002 direct").as_slice(),
            [Effect::CancelSwitch, Effect::Show(t)] if t.session.as_deref() == Some("build")));
    }

    #[test]
    fn a_finished_switch_is_not_repeated_after_an_outage() {
        let mut m = model();
        feed(&mut m, "WEB READY 50001 proxy");
        open(&mut m, "build");
        m.handle(Action::Settled, Instant::now());
        feed(&mut m, "LOG PROXY_DOWN exit");
        assert!(matches!(
            feed(&mut m, "WEB READY 50001 proxy").as_slice(),
            [Effect::Recover(_)]
        ));
        // A click during the outage is newer than the interrupted switch.
        open(&mut m, "build");
        feed(&mut m, "LOG PROXY_DOWN exit");
        open(&mut m, "review");
        let effects = feed(&mut m, "WEB READY 50001 proxy");
        assert_eq!(shown(&effects).session.as_deref(), Some("review"));
    }

    #[test]
    fn background_has_no_initial_show() {
        let mut m = model();
        m.start_hidden();
        assert!(feed(&mut m, "WEB READY 50001 proxy").is_empty());
        assert_eq!(shown(&open(&mut m, "x")).url.path(), "/s/x");
    }
}
