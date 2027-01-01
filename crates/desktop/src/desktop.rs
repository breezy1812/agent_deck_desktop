//! Carries out the model's decisions. One thread owns the model, tray and notifications.
//! It is not the main thread, because Tauri windows cannot be built from an event handler.

use crate::{
    browser::Browser,
    icon, login,
    model::{Action, Effect, Model, Notice, Target, Tray},
    source::Source,
    toast::Toaster,
};
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        mpsc::{self, Receiver, Sender},
        OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIcon,
    AppHandle, Manager, Url, WebviewWindow, Wry,
};

pub const WINDOW: &str = "preview";
const SESSION_ITEM: &str = "session:";

/// Arguments for the next process, set when this one should be replaced.
pub static RESTART: OnceLock<Vec<String>> = OnceLock::new();

pub enum Message {
    Do(Action),
    Reload,
    Restart,
    ToggleLogin,
    /// Open a file of %LOCALAPPDATA%\AgentDeckPreview.
    Edit(&'static str),
    /// The mock page finished loading. Only the smoke test cares.
    PageReady,
    SwitchFinished(Box<SwitchResult>),
    /// Reported instead of opening the default browser. Smoke test only.
    External(String),
    /// A new window is about to show a page. Smoke test only.
    PopupShown,
    Quit(i32),
}

/// Translate a tray menu id.
pub fn menu_message(id: &str) -> Option<Message> {
    Some(match id {
        "open" => Message::Do(Action::Open(None)),
        "pause" => Message::Do(Action::TogglePause),
        "test" => Message::Do(Action::TestNotice),
        "reload" => Message::Reload,
        "restart" => Message::Restart,
        "login" => Message::ToggleLogin,
        "settings" => Message::Edit("settings.json"),
        "log" => Message::Edit("preview.log"),
        "quit" => Message::Quit(0),
        _ => Message::Do(Action::Open(Some(id.strip_prefix(SESSION_ITEM)?.into()))),
    })
}

pub struct Desktop {
    pub app: AppHandle,
    pub sender: Sender<Message>,
    pub ports: Vec<u16>,
    pub token: Option<String>,
    /// Absent in the smoke test, which must not disturb the user.
    pub tray: Option<TrayIcon>,
    pub smoke: Option<Smoke>,
    /// Shown once the notifications are ready.
    pub warnings: Vec<String>,
}

/// Progress of the hidden test run.
#[derive(Default)]
pub struct Smoke {
    pub wsl: bool,
    pub ready: bool,
    pub links: Vec<String>,
    pub popups: usize,
}

/// Every way a page opens a link. Only the chat page belongs to the preview.
const SMOKE_LINKS: &str = "
    if (localStorage.getItem('adk.pvWidth') === '527') {
        localStorage.setItem('unlisted','ignore')
        localStorage.setItem('adk.pvWidth','528')
    }
    const w = window.open(); w.opener = null; w.location.href = 'https://example.com/blank-first'
    window.open('https://example.com/direct', '_blank', 'noopener')
    window.open('/__adk/chat', 'adk-chat')
    const a = document.createElement('a'); a.href = 'https://example.com/plain-link'
    document.body.append(a); a.click(); a.remove()
    location.href = 'https://example.com/scripted'";

/// Empties the page, and expects the loading message, the offer to reload, and the page again.
const SMOKE_LOADING: &str = "(async () => {
    const until = async test => { while (!test()) await new Promise(r => setTimeout(r, 50)) }
    const cover = () => document.querySelector('[data-preview-loading]')
    const button = () => cover()?.querySelector('button')
    await until(() => !cover())
    const page = [...document.body.childNodes]
    document.body.replaceChildren();
    LOADING
    await until(() => button()?.hidden === true && cover().textContent.includes('載入中'))
    await until(() => button().hidden === false)
    document.body.append(...page)
    await until(() => !cover())
    localStorage.setItem('adk.splitRatio', 'loading')
})()";

struct Switch {
    ticket: u64,
    window: WebviewWindow,
    target: Target,
    before: Url,
}

pub struct SwitchResult {
    request: Switch,
    confirmed: bool,
}

struct Switches {
    ticket: u64,
    queue: Sender<Switch>,
}

impl Switches {
    fn new(sender: Sender<Message>, token: Option<String>) -> Self {
        let (queue, jobs) = mpsc::channel::<Switch>();
        std::thread::spawn(move || {
            // One worker serializes commands. A newer click replaces queued work.
            let mut next = None;
            while let Some(mut job) = next.take().or_else(|| jobs.recv().ok()) {
                if let Some(last) = jobs.try_iter().last() {
                    job = last;
                }
                let listening = token
                    .as_deref()
                    .zip(job.target.session.as_deref())
                    .is_some_and(|(key, id)| ask_page(&job.target.url, key, id).unwrap_or(0) > 0);
                let mut confirmed = false;
                if listening {
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < deadline {
                        match jobs.recv_timeout(Duration::from_millis(80)) {
                            Ok(newer) => {
                                next = Some(newer);
                                break;
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => return,
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                        }
                        if let Ok(current) = job.window.url() {
                            if at_session(&current, &job.target.url) {
                                confirmed = true;
                                break;
                            }
                        }
                    }
                }
                if next.is_none()
                    && sender
                        .send(Message::SwitchFinished(Box::new(SwitchResult {
                            request: job,
                            confirmed,
                        })))
                        .is_err()
                {
                    return;
                }
            }
        });
        Self { ticket: 0, queue }
    }
}

fn at_session(current: &Url, target: &Url) -> bool {
    current.origin() == target.origin() && current.path() == target.path()
}

fn resume_url(current: &Url, target: &Url) -> Url {
    let mut url = target.clone();
    // Only carry the session path across origins, never query parameters or fragments.
    if current.path().starts_with("/s/") {
        url.set_path(current.path());
    }
    url
}

impl Desktop {
    /// Runs until Quit, then stops the source before leaving the application.
    pub fn run(mut self, mut model: Model, source: Source, messages: Receiver<Message>) {
        let mut switches = Switches::new(self.sender.clone(), self.token.take());
        let mut toaster = None;
        if self.smoke.is_none() {
            match Toaster::new() {
                Ok(new) => {
                    if !new.enabled() {
                        eprintln!("Windows notifications are turned off for this app");
                    }
                    toaster = Some(new);
                }
                Err(error) => eprintln!("Notifications are unavailable: {error}"),
            }
        }
        for body in std::mem::take(&mut self.warnings) {
            let notice = Notice {
                title: "Agent Deck 需要你看一下".into(),
                body,
                session: None,
            };
            self.notify(&mut toaster, notice);
        }
        let mut drawn = None;
        let mut code = 0;
        self.draw(&model, &mut drawn);
        for message in messages {
            let action = match message {
                Message::Do(action) => action,
                Message::SwitchFinished(result) => {
                    let SwitchResult { request, confirmed } = *result;
                    if request.ticket != switches.ticket {
                        continue;
                    }
                    model.handle(Action::Settled, Instant::now());
                    if self.smoke.is_some() {
                        if confirmed {
                            println!("Watcher, notification click and session switch work");
                            self.check_ports(request);
                        } else {
                            eprintln!("No in-page switch confirmation");
                            let _ = self.sender.send(Message::Quit(1));
                        }
                    } else if !confirmed {
                        // Never replace a different session chosen during the wait.
                        if request.window.url().is_ok_and(|url| {
                            at_session(&url, &request.before)
                                && !at_session(&url, &request.target.url)
                        }) {
                            crate::settings::log("session switch fallback");
                            if request.window.navigate(request.target.url).is_err() {
                                crate::settings::log("session navigation failed");
                            }
                        }
                    }
                    continue;
                }
                Message::PageReady => {
                    self.page_ready();
                    continue;
                }
                Message::External(url) => {
                    self.link_seen(Some(url));
                    continue;
                }
                Message::PopupShown => {
                    self.link_seen(None);
                    continue;
                }
                Message::Quit(status) => {
                    code = status;
                    break;
                }
                Message::Restart => {
                    let window = self.app.get_webview_window(WINDOW);
                    let shown = window.is_some_and(|w| w.is_visible().unwrap_or(false));
                    let _ = RESTART.set(next_arguments(std::env::args().skip(1), shown));
                    break;
                }
                Message::Reload => {
                    if let Some(window) = self.app.get_webview_window(WINDOW) {
                        let _ = window.reload();
                    }
                    continue;
                }
                Message::ToggleLogin => {
                    let on = login::enabled() == Some(false);
                    if login::set(on).is_err() {
                        crate::settings::log("login shortcut failed");
                        let notice = Notice {
                            title: "無法變更自動啟動".into(),
                            body: "沒有成功寫入「啟動」資料夾。".into(),
                            session: None,
                        };
                        self.notify(&mut toaster, notice);
                    }
                    drawn = None;
                    self.draw(&model, &mut drawn);
                    continue;
                }
                Message::Edit(name) => {
                    let opened = crate::settings::user_file(name).is_some_and(|path| {
                        std::process::Command::new("notepad.exe")
                            .arg(path)
                            .spawn()
                            .is_ok()
                    });
                    if !opened {
                        crate::settings::log("could not open a file");
                    }
                    continue;
                }
            };
            if matches!(&action, Action::Update(adk_watcher::Update::Down(_))) {
                crate::settings::log("watcher disconnected");
            }
            for effect in model.handle(action, Instant::now()) {
                match effect {
                    Effect::Notify(notice) => self.notify(&mut toaster, notice),
                    Effect::CancelSwitch => switches.ticket += 1,
                    Effect::Recover(target) => {
                        if let Some(window) = self.app.get_webview_window(WINDOW) {
                            if let Ok(current) = window.url() {
                                if current.origin() != target.url.origin()
                                    && window.navigate(resume_url(&current, &target.url)).is_err()
                                {
                                    crate::settings::log("web recovery failed");
                                }
                            }
                        }
                    }
                    Effect::Show(target) => {
                        let asked = self.show(&target, &mut switches).unwrap_or_else(|_| {
                            crate::settings::log("could not open window");
                            eprintln!("Could not open the window");
                            false
                        });
                        if !asked {
                            model.handle(Action::Settled, Instant::now());
                        }
                    }
                }
            }
            self.draw(&model, &mut drawn);
        }
        source.stop();
        drop(toaster);
        self.app.exit(code);
    }

    fn notify(&self, toaster: &mut Option<Toaster>, notice: Notice) {
        if let Some(smoke) = &self.smoke {
            // Stand in for the user: click the first notification about the other session.
            if smoke.wsl && smoke.ready && notice.session.as_deref() == Some("build") {
                let _ = self.sender.send(Message::Do(Action::Open(notice.session)));
            }
            return;
        }
        let Some(toaster) = toaster else { return };
        let sender = self.sender.clone();
        let session = notice.session.clone();
        let clicked = move || {
            let _ = sender.send(Message::Do(Action::Open(session.clone())));
        };
        if let Err(error) = toaster.show(&notice, clicked) {
            eprintln!("Could not show a notification: {error}");
        }
    }

    /// True if the open page was asked to switch and SwitchFinished will follow.
    fn show(&self, target: &Target, switches: &mut Switches) -> tauri::Result<bool> {
        let Some(window) = self.app.get_webview_window(WINDOW) else {
            return self.build_window(&target.url).map(|()| false);
        };
        let mut asked = false;
        let current = window.url()?;
        if current.origin() != target.url.origin() {
            switches.ticket += 1;
            window.navigate(if target.session.is_some() {
                target.url.clone()
            } else {
                resume_url(&current, &target.url)
            })?;
        } else if target.session.is_some() {
            switches.ticket += 1;
            asked = target.proxy
                && switches
                    .queue
                    .send(Switch {
                        ticket: switches.ticket,
                        window: window.clone(),
                        target: target.clone(),
                        before: current,
                    })
                    .is_ok();
            if !asked {
                window.navigate(target.url.clone())?;
            }
        }
        if self.smoke.is_none() {
            window.unminimize()?;
            window.show()?;
            window.set_focus()?;
        }
        Ok(asked)
    }

    fn build_window(&self, url: &Url) -> tauri::Result<()> {
        let browser = Browser {
            app: self.app.clone(),
            ports: self.ports.clone(),
            sender: self.sender.clone(),
            smoke: self.smoke.is_some(),
        };
        let window = browser.window(WINDOW, url)?;
        window.on_window_event({
            let window = window.clone();
            move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if window.hide().is_ok() {
                        api.prevent_close();
                    }
                }
            }
        });
        Ok(())
    }

    fn draw(&self, model: &Model, drawn: &mut Option<Tray>) {
        let Some(icon) = &self.tray else { return };
        let tray = model.tray();
        if drawn.as_ref() == Some(&tray) {
            return;
        }
        let result = menu(&self.app, &tray).and_then(|menu| {
            icon.set_menu(Some(menu))?;
            if drawn.as_ref().map(|old| old.badge) != Some(tray.badge) {
                let size = icon::SIZE as u32;
                icon.set_icon(Some(Image::new_owned(icon::draw(tray.badge), size, size)))?;
            }
            icon.set_tooltip(Some(&tray.tooltip))
        });
        match result {
            Ok(()) => *drawn = Some(tray),
            Err(error) => eprintln!("Could not update the tray: {error}"),
        }
    }

    fn page_ready(&mut self) {
        if let Some(smoke) = &mut self.smoke {
            smoke.ready = true;
            if !smoke.wsl {
                println!("Loaded mock sessions and desktop assets");
                if let Some(window) = self.app.get_webview_window(WINDOW) {
                    let _ = window.eval(SMOKE_LINKS);
                }
            }
        }
    }

    /// Last part of the WSL smoke test: changed preferences follow the window to the direct port
    /// and back, as they must when the proxy fails and returns.
    fn check_ports(&self, request: Switch) {
        let sender = self.sender.clone();
        let (window, home) = (request.window, request.target.url);
        let other = self
            .ports
            .iter()
            .copied()
            .find(|port| Some(*port) != home.port());
        std::thread::spawn(move || {
            // Report what the page sees through another preference, then change it.
            let step = |url: &Url, seen: &str, next: &str| {
                let port = url.port().unwrap_or_default();
                let script = format!(
                    "if (location.port === '{port}' && localStorage.getItem('adk.splitRatio') !== '{port}:{seen}') {{
                        localStorage.setItem('adk.splitRatio', '{port}:' + localStorage.getItem('adk.pvWidth'))
                        localStorage.setItem('adk.pvWidth', '{next}')
                    }}"
                );
                let expected = format!("{port}:{seen}");
                let deadline = Instant::now() + Duration::from_secs(8);
                while Instant::now() < deadline {
                    let _ = window.eval(&script);
                    std::thread::sleep(Duration::from_millis(250));
                    if crate::settings::saved("adk.splitRatio", &expected) {
                        return crate::settings::saved("adk.pvWidth", next);
                    }
                }
                false
            };
            let mut direct = home.clone();
            let passed = direct.set_port(other).is_ok()
                && other.is_some()
                && step(&home, "527", "528")
                && window.navigate(direct.clone()).is_ok()
                && step(&direct, "528", "529")
                && window.navigate(home.clone()).is_ok()
                && step(&home, "529", "530");
            if passed {
                println!("Preferences follow the window between ports");
            } else {
                eprintln!("Preferences were lost between ports");
            }
            let _ = sender.send(Message::Quit(i32::from(!passed)));
        });
    }

    /// Finish the fixture smoke test once all links went where they should.
    fn link_seen(&mut self, external: Option<String>) {
        let Some(smoke) = &mut self.smoke else { return };
        match external {
            Some(url) => smoke.links.push(url),
            None => smoke.popups += 1,
        }
        smoke.links.sort();
        let expected = ["blank-first", "direct", "plain-link", "scripted"]
            .map(|name| format!("https://example.com/{name}"));
        if smoke.links == expected && smoke.popups == 1 {
            // Wait a little: opening a link twice is a failure too.
            let sender = self.sender.clone();
            let window = self.app.get_webview_window(WINDOW);
            let loading = crate::settings::loading_script(&self.ports, 2500, true);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                if !crate::settings::smoke_saved() {
                    eprintln!("WebView2 settings restore/write test failed");
                    let _ = sender.send(Message::Quit(1));
                    return;
                }
                println!("WebView2 preferences restored and saved");
                println!("External links leave the preview, own pages open in a window");
                if let Some(window) = window {
                    let _ = window.eval(SMOKE_LOADING.replace("LOADING", &loading));
                }
                let deadline = Instant::now() + Duration::from_secs(8);
                while !crate::settings::saved("adk.splitRatio", "loading") {
                    if Instant::now() > deadline {
                        eprintln!("The loading message did not follow the page");
                        let _ = sender.send(Message::Quit(1));
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                println!("Loading message appears, offers to reload and disappears");
                let _ = sender.send(Message::Quit(0));
            });
        } else if smoke.links.len() > expected.len() || smoke.popups > 1 {
            eprintln!("Unexpected links: {:?}, {}", smoke.links, smoke.popups);
            let _ = self.sender.send(Message::Quit(1));
        }
    }
}

fn menu(app: &AppHandle, tray: &Tray) -> tauri::Result<Menu<Wry>> {
    let item = |id: &str, text: &str, enabled| {
        // A single & would underline the next letter.
        MenuItem::with_id(app, id, text.replace('&', "&&"), enabled, None::<&str>)
    };
    let menu = Menu::new(app)?;
    menu.append(&item("status", &tray.status, false)?)?;
    if let Some(web) = &tray.web {
        menu.append(&item("web", web, false)?)?;
    }
    menu.append(&item("open", "開啟 Agent Deck", true)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    for (index, (session, label)) in tray.waiting.iter().enumerate() {
        let id = match session {
            Some(session) => format!("{SESSION_ITEM}{session}"),
            None => format!("untitled:{index}"),
        };
        let text = format!("等待回覆 · {label}");
        menu.append(&item(&id, &text, session.is_some())?)?;
    }
    if tray.more > 0 {
        menu.append(&item("more", &format!("…還有 {} 個", tray.more), false)?)?;
    }
    if !tray.waiting.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&CheckMenuItem::with_id(
        app,
        "pause",
        "暫停通知",
        true,
        tray.paused,
        None::<&str>,
    )?)?;
    let more = Submenu::new(app, "設定與排解", true)?;
    if let Some(on) = login::enabled() {
        let text = "登入時自動啟動";
        more.append(&CheckMenuItem::with_id(
            app,
            "login",
            text,
            true,
            on,
            None::<&str>,
        )?)?;
    }
    more.append(&item("settings", "編輯設定（重新啟動後生效）", true)?)?;
    more.append(&item("log", "開啟記錄檔", true)?)?;
    more.append(&item("test", "測試通知", true)?)?;
    more.append(&PredefinedMenuItem::separator(app)?)?;
    more.append(&item("reload", "重新整理視窗", true)?)?;
    more.append(&item("restart", "重新啟動並重新連線", true)?)?;
    menu.append(&more)?;
    menu.append(&item("quit", "結束 Agent Deck", true)?)?;
    Ok(menu)
}

/// A restart keeps the mode, but does not import the old settings again over edited ones.
fn next_arguments(current: impl Iterator<Item = String>, shown: bool) -> Vec<String> {
    let mut next: Vec<_> = current
        .filter(|arg| !matches!(arg.as_str(), "--background" | "--migrate-settings"))
        .collect();
    if !shown {
        next.push("--background".into());
    }
    next
}

/// Ask pages open in the proxy to show a session. Returns how many are listening.
fn ask_page(url: &Url, token: &str, session: &str) -> io::Result<u64> {
    let address = SocketAddr::from(([127, 0, 0, 1], url.port().unwrap_or_default()));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(1))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    let body = serde_json::json!({ "id": session }).to_string();
    write!(
        stream,
        "POST /__adk/open HTTP/1.1\r\nHost: {address}\r\nX-ADK-Token: {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut bytes = Vec::new();
    let mut buf = [0; 4096];
    while bytes.len() < 65536 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(remaining))?;
        let count = stream.read(&mut buf)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&buf[..count]);
    }
    Ok(clients(&String::from_utf8_lossy(&bytes)))
}

fn clients(response: &str) -> u64 {
    let Some((head, body)) = response.split_once("\r\n\r\n") else {
        return 0;
    };
    if head.split(' ').nth(1) != Some("200") {
        return 0;
    }
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| value["clients"].as_u64())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn recovery_only_preserves_the_session_path() {
        let old = Url::parse("http://127.0.0.1:50002/s/a%2Fb?token=old#x").unwrap();
        let new = Url::parse("http://127.0.0.1:50001/?token=new").unwrap();
        let resume = resume_url(&old, &new);
        assert_eq!(resume.as_str(), "http://127.0.0.1:50001/s/a%2Fb?token=new");
        assert!(!at_session(&old, &resume));
        assert!(at_session(&resume, &resume));
    }

    #[test]
    fn a_restart_keeps_the_mode_and_whether_the_window_was_open() {
        let next =
            |args: &str, shown| next_arguments(args.split(' ').map(str::to_owned), shown).join(" ");
        assert_eq!(next("--background --live", true), "--live");
        assert_eq!(next("--live", false), "--live --background");
        let args = "--wsl --profile test --migrate-settings";
        assert_eq!(next(args, true), "--wsl --profile test");
    }

    #[test]
    fn menu_ids_cannot_be_confused_with_sessions() {
        let opened = |id| match menu_message(id) {
            Some(Message::Do(Action::Open(session))) => session,
            _ => panic!("{id} does not open"),
        };
        assert_eq!(opened("open"), None);
        assert_eq!(opened("session:quit").as_deref(), Some("quit"));
        assert!(matches!(menu_message("quit"), Some(Message::Quit(0))));
        assert!(menu_message("untitled:0").is_none() && menu_message("status").is_none());
    }

    #[test]
    fn asks_the_proxy_with_the_token() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.ends_with(b"}") {
                let n = stream.read(&mut chunk).unwrap();
                request.extend_from_slice(&chunk[..n]);
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"clients\":2}")
                .unwrap();
            String::from_utf8(request).unwrap()
        });
        assert_eq!(ask_page(&url, "secret", "a\"b").unwrap(), 2);
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /__adk/open HTTP/1.1\r\n"));
        assert!(request.contains("X-ADK-Token: secret\r\n"));
        assert!(request.ends_with(r#"{"id":"a\"b"}"#));
        assert_eq!(clients("HTTP/1.1 401 x\r\n\r\n{\"clients\":2}"), 0);
        assert_eq!(clients("garbage"), 0);
    }
}
