//! Preferences independent of the loopback port. Web messages may change only the
//! allowlisted UI values, never native configuration, paths or process arguments.
use adk_core::Tracker;
use adk_watcher::Config;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{mpsc, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Manager, Url, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
use windows::core::PWSTR;

struct Settings {
    root: PathBuf,
    config: Value,
}

static CURRENT: OnceLock<Settings> = OnceLock::new();
const KEYS: &[&str] = &[
    "adk.appearance",
    "adk.split",
    "adk.splitRatio",
    "adk.sideTab",
    "adk.remoteMode",
    "adk.pvGrid",
    "adk.pvWidth",
    "adk.seenVersion",
    "theme",
];

fn read(path: &Path) -> io::Result<Value> {
    let file = File::open(path)?;
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "settings file too large",
        ));
    }
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))?;
    if !value.is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected a settings object",
        ));
    }
    Ok(value)
}

fn save(path: &Path, value: &Value) -> io::Result<()> {
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temp, serde_json::to_vec(value)?)?;
    fs::rename(temp, path)
}

fn migrate_settings(old: &Value) -> Value {
    let mut cfg = json!({});
    for key in ["Distro", "AgentDeckCommand"] {
        if let Some(text) = old[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        {
            cfg[key] = json!(text);
        }
    }
    for (key, min, max) in [
        ("WindowWidth", 400, 16384),
        ("WindowHeight", 300, 16384),
        ("PollSeconds", 1, 3600),
        ("CooldownSeconds", 0, 86400),
    ] {
        if let Some(v) = old[key].as_u64() {
            cfg[key] = json!(v.clamp(min, max));
        }
    }
    if let Some(values) = old["IgnoreFrom"].as_array() {
        cfg["IgnoreFrom"] = json!(values.iter().filter_map(Value::as_str).collect::<Vec<_>>());
    }
    cfg
}

pub fn init(smoke: bool, migrate: bool) -> io::Result<()> {
    if smoke {
        // Test the real WebView2 bridge without touching personal preferences.
        let root = std::env::temp_dir().join(format!(
            "adk-preview-smoke-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir(&root)?;
        save(
            &root.join("preferences.json"),
            &json!({"adk.pvWidth":"527"}),
        )?;
        CURRENT
            .set(Settings {
                root,
                config: json!({}),
            })
            .map_err(|_| io::Error::other("settings already initialized"))?;
        return Ok(());
    }
    let local = PathBuf::from(
        std::env::var_os("LOCALAPPDATA").ok_or_else(|| io::Error::other("missing LOCALAPPDATA"))?,
    );
    let root = local.join("AgentDeckPreview");
    fs::create_dir_all(&root)?;
    let path = root.join("settings.json");
    let config = if migrate {
        let copied = migrate_settings(&read(&local.join("AgentDeckDesktop/config.json"))?);
        save(&path, &copied)?;
        copied
    } else if path.exists() {
        migrate_settings(&read(&path)?)
    } else {
        json!({})
    };
    CURRENT
        .set(Settings { root, config })
        .map_err(|_| io::Error::other("settings already initialized"))?;
    log("preview started");
    Ok(())
}

pub fn smoke_saved() -> bool {
    CURRENT
        .get()
        .and_then(|s| read(&s.root.join("preferences.json")).ok())
        .is_some_and(|p| p["adk.pvWidth"] == "528" && p.get("unlisted").is_none())
}

pub fn finish_smoke() {
    if let Some(s) = CURRENT.get() {
        if s.root.parent() == Some(std::env::temp_dir().as_path())
            && s.root
                .file_name()
                .is_some_and(|v| v.to_string_lossy().starts_with("adk-preview-smoke-"))
        {
            for file in ["window.json", "preferences.json", "preview.log"] {
                let _ = fs::remove_file(s.root.join(file));
            }
            let _ = fs::remove_dir(&s.root);
        }
    }
}

pub fn configure(config: &mut Config) {
    let Some(s) = CURRENT.get() else { return };
    config.distro = s.config["Distro"].as_str().map(str::to_owned);
    if let Some(command) = s.config["AgentDeckCommand"].as_str() {
        config.agent_deck = command.to_owned();
    }
    if let Some(seconds) = s.config["PollSeconds"].as_u64() {
        config.poll_secs = seconds as u32;
    }
}

pub fn tracker() -> Tracker {
    let Some(s) = CURRENT.get() else {
        return Tracker::default();
    };
    let ignore = s.config["IgnoreFrom"]
        .as_array()
        .map(|rows| rows.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| vec!["starting"]);
    Tracker::new(
        Duration::from_secs(s.config["CooldownSeconds"].as_u64().unwrap_or(5)),
        &ignore,
    )
}

// No third-party text, session data, URLs, or command line arguments.
pub fn log(label: &'static str) {
    let Some(s) = CURRENT.get() else { return };
    let path = s.root.join("preview.log");
    if path.metadata().is_ok_and(|m| m.len() > 1_048_576) {
        let _ = fs::rename(&path, path.with_extension("log.1"));
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let _ = writeln!(file, "{now} {label}");
    }
}

fn allowed(url: &str, ports: &[u16]) -> bool {
    Url::parse(url).is_ok_and(|u| {
        u.scheme() == "http"
            && u.host_str() == Some("127.0.0.1")
            && u.port().is_some_and(|port| ports.contains(&port))
            && (u.path() == "/" || u.path().starts_with("/s/") || u.path().starts_with("/g/"))
    })
}

fn preferences(value: &Value) -> Option<Value> {
    let prefs = value.as_object()?;
    if !prefs
        .iter()
        .all(|(key, v)| KEYS.contains(&key.as_str()) && v.as_str().is_some_and(|v| v.len() <= 8192))
        || value.to_string().len() > 32768
    {
        return None;
    }
    Some(value.clone())
}

pub fn prepare<'a>(
    builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
    ports: &[u16],
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let Some(s) = CURRENT.get() else {
        return builder;
    };
    let saved = read(&s.root.join("preferences.json"))
        .ok()
        .and_then(|v| preferences(&v))
        .unwrap_or_else(|| json!({}));
    let script = format!(
        "{}({}, {}, {});",
        include_str!("settings.js").trim(),
        json!(ports),
        json!(KEYS),
        saved
    );
    builder
        .inner_size(
            s.config["WindowWidth"].as_f64().unwrap_or(1200.),
            s.config["WindowHeight"].as_f64().unwrap_or(800.),
        )
        .initialization_script(script)
}

pub fn attach(window: &WebviewWindow, ports: Vec<u16>) -> tauri::Result<()> {
    let Some(s) = CURRENT.get() else {
        return Ok(());
    };
    let state = s.root.join("window.json");
    if let Ok(value) = read(&state) {
        if let Ok([x, y, w, h]) = serde_json::from_value::<[i32; 4]>(value["rect"].clone()) {
            for monitor in window.available_monitors().unwrap_or_default() {
                let area = monitor.work_area();
                let (left, top) = (area.position.x, area.position.y);
                let (width, height) = (area.size.width as i32, area.size.height as i32);
                if (left..left + width).contains(&x) && (top..top + height).contains(&y) {
                    let w = w.max(400).min(width);
                    let h = h.max(300).min(height);
                    let _ = window.set_position(tauri::PhysicalPosition::new(
                        x.min(left + width - w),
                        y.min(top + height - h),
                    ));
                    let _ = window.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
                    break;
                }
            }
        }
        if value["maximized"] == true {
            let _ = window.maximize();
        }
    }
    let (tx, rx) = mpsc::sync_channel(1);
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. }
        ) {
            let _ = tx.try_send(());
        }
    });
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            while rx.recv_timeout(Duration::from_millis(180)).is_ok() {}
            let Some(window) = app.get_webview_window(&label) else {
                break;
            };
            if window.is_minimized().unwrap_or(true) {
                continue;
            }
            let maximized = window.is_maximized().unwrap_or_default();
            let mut value = json!({"maximized":maximized});
            if maximized {
                if let Ok(old) = read(&state) {
                    value["rect"] = old["rect"].clone();
                }
            } else if let (Ok(p), Ok(size)) = (window.outer_position(), window.inner_size()) {
                value["rect"] = json!([p.x, p.y, size.width, size.height]);
            } else {
                continue;
            }
            if save(&state, &value).is_err() {
                log("window state write failed");
            }
        }
    });
    window.with_webview(move |webview| {
        // SAFETY: WebView2 callbacks use their owning thread. take_pwstr consumes
        // each successful COM allocation exactly once.
        unsafe {
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Source(&mut uri)?;
                if !allowed(&take_pwstr(uri), &ports) {
                    return Ok(());
                }
                let mut text = PWSTR::null();
                args.WebMessageAsJson(&mut text)?;
                let message = take_pwstr(text);
                if message.len() > 33000 {
                    return Ok(());
                }
                let Ok(payload) = serde_json::from_str::<Value>(&message) else {
                    return Ok(());
                };
                let Some(prefs) = preferences(&payload["previewPreferences"]) else {
                    return Ok(());
                };
                if save(&s.root.join("preferences.json"), &prefs).is_err() {
                    log("preferences write failed");
                }
                Ok(())
            }));
            if webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.add_WebMessageReceived(&handler, &mut 0))
                .is_err()
            {
                log("preferences bridge failed");
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_does_not_copy_the_active_profile_or_credentials() {
        let cfg = migrate_settings(
            &json!({"Distro":" Ubuntu ","Profile":"live","Port":8440,"Token":"secret","PollSeconds":0,"CooldownSeconds":4,"IgnoreFrom":["idle"],"WindowWidth":1440}),
        );
        assert_eq!(
            cfg,
            json!({"Distro":"Ubuntu","PollSeconds":1,"CooldownSeconds":4,"IgnoreFrom":["idle"],"WindowWidth":1440})
        );
    }

    #[test]
    fn only_our_main_pages_can_submit_presentation_settings() {
        assert!(allowed("http://127.0.0.1:55001/s/one", &[55001]));
        for url in [
            "http://127.0.0.1:8440/",
            "https://example.com/",
            "http://127.0.0.1:55001/__adk/fs/raw/foo",
        ] {
            assert!(!allowed(url, &[55001]));
        }
        assert!(preferences(&json!({"adk.splitRatio":"0.42","adk.sideTab":"pend"})).is_some());
        assert!(preferences(&json!({"AgentDeckCommand":"other"})).is_none());
        assert!(preferences(&json!({"adk.appearance":"x".repeat(8200)})).is_none());
    }

    #[test]
    fn preferences_survive_new_ports_and_rewrites() {
        let file = std::env::temp_dir().join(format!("adk-prefs-test-{}.json", std::process::id()));
        save(&file, &json!({"adk.split":"0"})).unwrap();
        let expected = json!({"adk.split":"1","adk.pvGrid":"1"});
        save(&file, &expected).unwrap();
        assert_eq!(read(&file).unwrap(), expected);
        fs::remove_file(file).unwrap();
    }
}
