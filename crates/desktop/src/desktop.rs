//! Carries out the model's decisions. One thread owns the model, tray and notifications.
//! It is not the main thread, because Tauri windows cannot be built from an event handler.

use crate::{
    browser::Browser,
    model::{Action, Effect, Model, Notice, Target, Tray},
    source::Source,
    toast::Toaster,
};
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::mpsc::{Receiver, Sender},
    time::{Duration, Instant},
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIcon,
    AppHandle, Manager, Url, WebviewWindow, Wry,
};

pub const WINDOW: &str = "preview";
const SESSION_ITEM: &str = "session:";

pub enum Message {
    Do(Action),
    /// The mock page finished loading. Only the smoke test cares.
    PageReady,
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
    const w = window.open(); w.opener = null; w.location.href = 'https://example.com/blank-first'
    window.open('https://example.com/direct', '_blank', 'noopener')
    window.open('/__adk/chat', 'adk-chat')
    const a = document.createElement('a'); a.href = 'https://example.com/plain-link'
    document.body.append(a); a.click(); a.remove()
    location.href = 'https://example.com/scripted'";

impl Desktop {
    /// Runs until Quit, then stops the source before leaving the application.
    pub fn run(mut self, mut model: Model, source: Source, messages: Receiver<Message>) {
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
        let mut drawn = None;
        let mut code = 0;
        self.draw(&model, &mut drawn);
        for message in messages {
            let action = match message {
                Message::Do(action) => action,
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
            };
            for effect in model.handle(action, Instant::now()) {
                match effect {
                    Effect::Notify(notice) => self.notify(&mut toaster, notice),
                    Effect::Show(target) => {
                        if let Err(error) = self.show(&target) {
                            eprintln!("Could not open the window: {error}");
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

    fn show(&self, target: &Target) -> tauri::Result<()> {
        let Some(window) = self.app.get_webview_window(WINDOW) else {
            return self.build_window(&target.url);
        };
        if let Some(session) = &target.session {
            // Prefer switching inside the page: a reload would lose unsent input.
            let switched = target.proxy
                && self
                    .token
                    .as_deref()
                    .is_some_and(|token| ask_page(&target.url, token, session).unwrap_or(0) > 0);
            if let (Some(_), true) = (&self.smoke, switched) {
                self.expect_path(window.clone(), target.url.path().to_owned());
            }
            if !switched {
                window.navigate(target.url.clone())?;
            }
        }
        if self.smoke.is_none() {
            window.unminimize()?;
            window.show()?;
            window.set_focus()?;
        }
        Ok(())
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
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                println!("External links leave the preview, own pages open in a window");
                let _ = sender.send(Message::Quit(0));
            });
        } else if smoke.links.len() > expected.len() || smoke.popups > 1 {
            eprintln!("Unexpected links: {:?}, {}", smoke.links, smoke.popups);
            let _ = self.sender.send(Message::Quit(1));
        }
    }

    /// Finish the smoke test once the page has switched without being reloaded.
    fn expect_path(&self, window: WebviewWindow, path: String) {
        let sender = self.sender.clone();
        std::thread::spawn(move || {
            for _ in 0..100 {
                if window.url().is_ok_and(|url| url.path() == path) {
                    println!("Watcher, notification click and session switch work");
                    let _ = sender.send(Message::Quit(0));
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            eprintln!("The page did not switch to {path}");
            let _ = sender.send(Message::Quit(1));
        });
    }
}

fn menu(app: &AppHandle, tray: &Tray) -> tauri::Result<Menu<Wry>> {
    let item = |id: &str, text: &str, enabled| {
        // A single & would underline the next letter.
        MenuItem::with_id(app, id, text.replace('&', "&&"), enabled, None::<&str>)
    };
    let menu = Menu::new(app)?;
    menu.append(&item("status", &tray.status, false)?)?;
    menu.append(&item("open", "開啟預覽", true)?)?;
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
    menu.append(&item("test", "測試通知", true)?)?;
    menu.append(&item("quit", "結束預覽", true)?)?;
    Ok(menu)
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
    let mut response = String::new();
    stream.take(64 * 1024).read_to_string(&mut response)?;
    Ok(clients(&response))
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
