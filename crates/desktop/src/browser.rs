//! Rules for what the WebView may load, open and read, applied to every window.

use crate::desktop::Message;
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc::Sender,
    },
    thread,
    time::Duration,
};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs3, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    },
    PermissionRequestedEventHandler,
};
use windows::{
    core::{w, Interface, Result, HSTRING, PWSTR},
    Win32::{
        System::Com::CoTaskMemFree,
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Link {
    /// The preview's own web UI.
    Own,
    /// Pages often open a blank window first and set its address afterwards.
    Blank,
    /// Belongs in the default browser.
    External,
    /// Files, scripts and other applications' schemes.
    Blocked,
}

fn classify(url: &Url, ports: &[u16]) -> Link {
    match url.scheme() {
        "http"
            if url.host_str() == Some("127.0.0.1")
                && url.port().is_some_and(|port| ports.contains(&port)) =>
        {
            Link::Own
        }
        "http" | "https" => Link::External,
        "about" if url.path() == "blank" => Link::Blank,
        _ => Link::Blocked,
    }
}

/// Shared by all windows of the preview.
#[derive(Clone)]
pub struct Browser {
    pub app: AppHandle,
    pub ports: Vec<u16>,
    pub sender: Sender<Message>,
    /// The test run stays invisible and reports links instead of opening them.
    pub smoke: bool,
}

impl Browser {
    /// The main window. Navigating away from the web UI is never possible.
    pub fn window(&self, label: &str, url: &Url) -> tauri::Result<WebviewWindow> {
        let browser = self.clone();
        let builder =
            WebviewWindowBuilder::new(&self.app, label, WebviewUrl::External(url.clone()))
                .title("Agent Deck Preview")
                .inner_size(1200.0, 800.0)
                .visible(!self.smoke)
                .on_navigation(move |target| match classify(target, &browser.ports) {
                    Link::Own => true,
                    Link::External => {
                        browser.open_external(target);
                        false
                    }
                    Link::Blank | Link::Blocked => false,
                })
                .on_document_title_changed({
                    let sender = self.sender.clone();
                    move |_, title| {
                        if title == "Agent Deck Preview · Ready" {
                            let _ = sender.send(Message::PageReady);
                        }
                    }
                });
        let builder = crate::settings::prepare(builder, &self.ports);
        let window = self.build(builder)?;
        crate::settings::attach(&window, self.ports.clone())?;
        Ok(window)
    }

    fn build(
        &self,
        builder: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>,
    ) -> tauri::Result<WebviewWindow> {
        let browser = self.clone();
        let window = builder
            .incognito(self.smoke)
            .initialization_script(include_str!("page.js"))
            .on_new_window(move |url, features| browser.new_window(&url, features))
            .build()?;
        manage_clipboard(&window, self.ports.clone())?;
        Ok(window)
    }

    fn new_window(&self, url: &Url, features: NewWindowFeatures) -> NewWindowResponse<tauri::Wry> {
        match classify(url, &self.ports) {
            Link::External => {
                self.open_external(url);
                NewWindowResponse::Deny
            }
            Link::Blocked => NewWindowResponse::Deny,
            Link::Own | Link::Blank => match self.popup(features) {
                Ok(window) => NewWindowResponse::Create { window },
                Err(error) => {
                    eprintln!("Could not open a new window: {error}");
                    NewWindowResponse::Deny
                }
            },
        }
    }

    /// Hidden until it is about to load a page of our own. Closed if it was only a stepping
    /// stone to another site, or if no address follows.
    fn popup(&self, features: NewWindowFeatures) -> tauri::Result<WebviewWindow> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let label = format!("popup-{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let blank = Url::parse("about:blank").expect("valid URL");
        let browser = self.clone();
        let own_label = label.clone();
        let builder = WebviewWindowBuilder::new(&self.app, &label, WebviewUrl::External(blank))
            .title("Agent Deck Preview")
            .inner_size(1100.0, 800.0)
            .window_features(features)
            .visible(false)
            .on_navigation(move |target| {
                let link = classify(target, &browser.ports);
                match link {
                    Link::Blank => return true,
                    Link::Own => browser.settle(&own_label, true),
                    Link::External => {
                        browser.open_external(target);
                        browser.settle(&own_label, false);
                    }
                    Link::Blocked => browser.settle(&own_label, false),
                }
                link == Link::Own
            })
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            });
        let window = self.build(builder)?;
        let unused = window.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(10));
            if unused.url().is_ok_and(|url| url.scheme() == "about") {
                let _ = unused.close();
            }
        });
        Ok(window)
    }

    /// Show a popup for good, or close it unless it already shows a page. On another thread,
    /// because a WebView must not be closed from inside its own event.
    fn settle(&self, label: &str, keep: bool) {
        let Some(window) = self.app.get_webview_window(label) else {
            return;
        };
        let browser = self.clone();
        thread::spawn(move || {
            if keep {
                if browser.smoke {
                    let _ = browser.sender.send(Message::PopupShown);
                } else {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            } else if window.url().is_ok_and(|url| url.scheme() == "about") {
                let _ = window.close();
            }
        });
    }

    fn open_external(&self, url: &Url) {
        if self.smoke {
            let _ = self.sender.send(Message::External(url.to_string()));
            return;
        }
        let target = HSTRING::from(url.as_str());
        // May wait for the browser to start.
        thread::spawn(move || {
            // SAFETY: both strings are NUL-terminated and outlive the call. `classify` only
            // lets http and https through, so this cannot start a program or open a file.
            let result =
                unsafe { ShellExecuteW(None, w!("open"), &target, None, None, SW_SHOWNORMAL) };
            if result.0 as usize <= 32 {
                eprintln!("Could not open the default browser ({})", result.0 as usize);
            }
        });
    }
}

/// Tauri offers this only for all origins at once.
fn manage_clipboard(window: &WebviewWindow, ports: Vec<u16>) -> tauri::Result<()> {
    window.with_webview(move |webview| {
        // SAFETY: runs on the thread that owns the WebView.
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| allow_clipboard(&core, ports))
        };
        if let Err(error) = result {
            eprintln!("Clipboard permission is not managed: {error}");
        }
    })
}

/// Let our own pages read the clipboard without asking. Tauri's switch would allow every
/// origin. Anything else keeps WebView2's default, which is to ask.
///
/// # Safety
/// Must run on the thread that owns the WebView.
unsafe fn allow_clipboard(core: &ICoreWebView2, ports: Vec<u16>) -> Result<()> {
    let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
        let mut uri = PWSTR::null();
        args.PermissionKind(&mut kind)?;
        if kind != COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
            return Ok(());
        }
        args.Uri(&mut uri)?;
        let source = take(uri);
        if is_own(&source, &ports) {
            // A later app may reuse this random port. Never persist our grant.
            if let Ok(v3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                v3.SetSavesInProfile(false)?;
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
        }
        Ok(())
    }));
    core.add_PermissionRequested(&handler, &mut Default::default())
}

/// Copy a string returned by WebView2 and free it.
///
/// # Safety
/// `text` must be null or a string that WebView2 allocated for the caller.
unsafe fn take(text: PWSTR) -> String {
    if text.is_null() {
        return String::new();
    }
    let copy = text.to_string().unwrap_or_default();
    CoTaskMemFree(Some(text.0 as *const _));
    copy
}

fn is_own(origin: &str, ports: &[u16]) -> bool {
    Url::parse(origin).is_ok_and(|url| {
        classify(&url, ports) == Link::Own
            && (url.path() == "/" || url.path().starts_with("/s/") || url.path().starts_with("/g/"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PORTS: [u16; 2] = [50001, 50002];

    fn kind(url: &str) -> Link {
        classify(&Url::parse(url).unwrap(), &PORTS)
    }

    #[test]
    fn only_the_configured_ports_are_our_own() {
        for url in ["http://127.0.0.1:50001/s/a", "http://127.0.0.1:50002/"] {
            assert_eq!(kind(url), Link::Own, "{url}");
        }
        for url in [
            "http://127.0.0.1:8440/",
            "http://127.0.0.1/",
            "https://127.0.0.1:50001/",
            "http://localhost:50001/",
            "http://127.0.0.1:50001@example.com/",
            "http://127.0.0.1.example.com:50001/",
            "https://example.com/?u=http://127.0.0.1:50001/",
        ] {
            assert_eq!(kind(url), Link::External, "{url}");
        }
    }

    #[test]
    fn nothing_but_web_links_leaves_the_preview() {
        for url in [
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "data:text/html,x",
            "ms-settings:privacy",
            "vscode://file/x",
            "search-ms:query=x",
            "about:srcdoc",
            "blob:http://127.0.0.1:50001/x",
        ] {
            assert_eq!(kind(url), Link::Blocked, "{url}");
        }
        assert_eq!(kind("about:blank"), Link::Blank);
        assert_eq!(kind("HTTPS://Example.com/a b"), Link::External);
    }

    #[test]
    fn clipboard_is_only_for_our_own_origin() {
        assert!(is_own("http://127.0.0.1:50001/", &PORTS));
        for origin in [
            "https://example.com/",
            "http://127.0.0.1:8440/",
            "http://127.0.0.1:50001/__adk/fs/raw/test",
            "null",
            "",
            "about:blank",
        ] {
            assert!(!is_own(origin, &PORTS), "{origin}");
        }
    }
}
