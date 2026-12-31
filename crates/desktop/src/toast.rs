//! Windows notifications that report clicks. Clicks only arrive while this process runs.

use crate::model::Notice;
use std::collections::VecDeque;
use windows::{
    core::{w, Result, HSTRING, PCWSTR},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
    },
    UI::Notifications::{
        NotificationSetting, ToastNotification, ToastNotificationManager, ToastNotifier,
    },
};

const APP_ID: &str = "dev.agentdeck.desktop.preview";
const APP_NAME: &str = "Agent Deck Preview";

pub struct Toaster {
    notifier: ToastNotifier,
    /// Keeps the click handlers of recent notifications alive.
    shown: VecDeque<ToastNotification>,
}

impl Toaster {
    pub fn new() -> Result<Self> {
        register()?;
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))?;
        Ok(Self {
            notifier,
            shown: VecDeque::new(),
        })
    }

    pub fn enabled(&self) -> bool {
        // Unknown until the first notification of a new app.
        self.notifier
            .Setting()
            .map_or(true, |setting| setting == NotificationSetting::Enabled)
    }

    /// `on_click` runs on a system thread.
    pub fn show(&mut self, notice: &Notice, on_click: impl Fn() + Send + 'static) -> Result<()> {
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(content(notice)))?;
        let toast = ToastNotification::CreateToastNotification(&xml)?;
        toast.Activated(&TypedEventHandler::new(move |_, _| {
            on_click();
            Ok(())
        }))?;
        self.notifier.Show(&toast)?;
        self.shown.push_back(toast);
        if self.shown.len() > 20 {
            self.shown.pop_front();
        }
        Ok(())
    }
}

impl Drop for Toaster {
    fn drop(&mut self) {
        // Without this process a click would do nothing, so take them out of the action centre.
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.ClearWithId(&HSTRING::from(APP_ID));
        }
    }
}

/// Windows drops notifications of unpackaged apps without a shortcut or this key.
fn register() -> Result<()> {
    let key = HSTRING::from(format!("Software\\Classes\\AppUserModelId\\{APP_ID}"));
    let name: Vec<u16> = APP_NAME.encode_utf16().chain([0]).collect();
    // SAFETY: the pointers refer to NUL-terminated buffers that outlive the call, and the
    // size is that of `name` in bytes.
    let status = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            PCWSTR(key.as_ptr()),
            w!("DisplayName"),
            REG_SZ.0,
            Some(name.as_ptr().cast()),
            (name.len() * 2) as u32,
        )
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(status.to_hresult().into())
    }
}

fn content(notice: &Notice) -> String {
    format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text>\
         </binding></visual></toast>",
        escape(&notice.title),
        escape(&notice.body)
    )
}

/// Titles come from agent-deck. Control characters are not allowed in XML at all.
fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\n' | '\t' => out.push(c),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostile_titles_stay_text() {
        let title = "</text><b a=\"1\">&amp; \u{1b}[31m\u{0}\u{ffff}";
        let xml = XmlDocument::new().unwrap();
        let notice = Notice {
            title: title.into(),
            body: "一\n二".into(),
            session: None,
        };
        xml.LoadXml(&HSTRING::from(content(&notice))).unwrap();
        let texts = xml.GetElementsByTagName(&HSTRING::from("text")).unwrap();
        assert_eq!(texts.Length().unwrap(), 2);
        let text = |i| texts.Item(i).unwrap().InnerText().unwrap().to_string();
        assert_eq!(text(0), "</text><b a=\"1\">&amp; [31m");
        assert_eq!(text(1), "一\n二");
    }
}
