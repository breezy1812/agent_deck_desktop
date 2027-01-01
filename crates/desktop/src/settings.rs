//! Preferences independent of the loopback port. Web messages may change only the
//! allowlisted UI values, never native configuration, paths or process arguments.
use adk_core::Tracker;
use adk_watcher::Config;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    rc::Rc,
    sync::{mpsc, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{
    window::Color, AppHandle, Manager, Theme, Url, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};
use webview2_com::{
    take_pwstr, AddScriptToExecuteOnDocumentCreatedCompletedHandler,
    Microsoft::Web::WebView2::Win32::ICoreWebView2, WebMessageReceivedEventHandler,
};
use windows::core::{HSTRING, PWSTR};

struct Settings {
    root: PathBuf,
    config: Value,
    /// Something in the settings was ignored. Shown to the user once.
    problem: Option<&'static str>,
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
    "adk.railOnce",
    "agentdeck.rail",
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
    fs::write(&temp, serde_json::to_vec_pretty(value)?)?;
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

/// The same, plus the profile, which only daily use may take from a file.
fn live_settings(old: &Value) -> Value {
    let mut cfg = json!({
        "Distro": "",
        "AgentDeckCommand": "agent-deck",
        "Profile": "",
        "PollSeconds": 3,
        "CooldownSeconds": 5,
        "IgnoreFrom": ["starting"],
        "WindowWidth": 1200,
        "WindowHeight": 800,
    });
    for (key, value) in migrate_settings(old).as_object().into_iter().flatten() {
        cfg[key] = value.clone();
    }
    if let Some(name) = old["Profile"].as_str().map(str::trim) {
        if !name.chars().any(char::is_control) {
            cfg["Profile"] = json!(name);
        }
    }
    cfg
}

pub fn init(smoke: bool, migrate: bool, live: bool) -> io::Result<()> {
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
                problem: None,
            })
            .map_err(|_| io::Error::other("settings already initialized"))?;
        return Ok(());
    }
    let local = PathBuf::from(
        std::env::var_os("LOCALAPPDATA").ok_or_else(|| io::Error::other("missing LOCALAPPDATA"))?,
    );
    let root = local.join("AgentDeckPreview");
    fs::create_dir_all(&root)?;
    let classic = local.join("AgentDeckDesktop/config.json");
    let path = root.join("settings.json");
    let (config, problem) = if live {
        load_live(&path, &classic, migrate)
    } else {
        load(&path, migrate.then_some(&classic))
    };
    CURRENT
        .set(Settings {
            root,
            config,
            problem,
        })
        .map_err(|_| io::Error::other("settings already initialized"))?;
    log("preview started");
    if problem.is_some() {
        log("settings problem");
    }
    Ok(())
}

pub fn problem() -> Option<&'static str> {
    CURRENT.get()?.problem
}

/// A broken file must not keep the preview from starting: a release build has no console, so
/// nobody would see why. The file is left as it is for the user to repair.
fn load(path: &Path, classic: Option<&Path>) -> (Value, Option<&'static str>) {
    let mut problem = None;
    if let Some(classic) = classic {
        match read(classic) {
            Ok(old) => {
                let copied = migrate_settings(&old);
                let problem = save(path, &copied)
                    .is_err()
                    .then_some("匯入的舊版設定無法存檔，只在這次執行中有效。");
                return (copied, problem);
            }
            Err(_) => problem = Some("找不到或無法讀取舊版設定，沒有匯入。"),
        }
    }
    match read(path) {
        Ok(value) => (migrate_settings(&value), problem),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (json!({}), problem),
        Err(_) => (
            json!({}),
            Some("settings.json 無法讀取或格式錯誤，這次使用預設值。"),
        ),
    }
}

/// Settings for daily use. The first start takes over those of the PowerShell version, so that
/// switching needs no setup, and writes every option to the file for the user to edit.
fn load_live(path: &Path, classic: &Path, migrate: bool) -> (Value, Option<&'static str>) {
    let current = match read(path) {
        Ok(value) if !migrate => Some(value),
        Err(error) if error.kind() != io::ErrorKind::NotFound && !migrate => {
            return (
                live_settings(&json!({})),
                Some("settings.json 無法讀取或格式錯誤，這次使用預設值。"),
            )
        }
        _ => None,
    };
    if let Some(value) = &current {
        if value["Profile"].is_string() {
            return (live_settings(value), None);
        }
    }
    let mut problem = None;
    let old = read(classic).unwrap_or_else(|error| {
        if migrate || error.kind() != io::ErrorKind::NotFound {
            problem = Some("找不到或無法讀取舊版設定，沒有匯入。");
        }
        json!({})
    });
    let config = match current {
        // Written before there was daily use: only the profile is missing.
        Some(mut value) => {
            value["Profile"] = old["Profile"].clone();
            live_settings(&value)
        }
        None => live_settings(&old),
    };
    if save(path, &config).is_err() {
        problem = Some("設定無法存檔，只在這次執行中有效。");
    }
    (config, problem)
}

/// Path of a file for the user to open, created if it is missing.
pub fn user_file(name: &str) -> Option<PathBuf> {
    let s = CURRENT.get()?;
    let path = s.root.join(name);
    if !path.exists() {
        if name == "settings.json" {
            save(&path, &live_settings(&s.config)).ok()?;
        } else {
            log("log opened");
        }
    }
    Some(path)
}

pub fn profile() -> Option<String> {
    let name = CURRENT.get()?.config["Profile"].as_str()?;
    (!name.is_empty()).then(|| name.to_owned())
}

/// Colour of the title bar. None follows Windows.
fn title_theme(prefs: &Value) -> Option<Theme> {
    let look: Value = prefs["adk.appearance"]
        .as_str()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_default();
    match look["theme"].as_str() {
        Some("system") => None,
        Some("light") => Some(Theme::Light),
        _ => Some(Theme::Dark),
    }
}

/// Smoke test only: whether the saved preferences contain this value.
pub fn saved(key: &str, value: &str) -> bool {
    CURRENT
        .get()
        .and_then(|s| read(&s.root.join("preferences.json")).ok())
        .is_some_and(|p| p[key] == value)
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

/// `port` is where the preferences were saved, 0 when they come from disk.
fn restore_script(ports: &[u16], serial: u64, port: u16, prefs: &Value, install: bool) -> String {
    format!(
        "{}({}, {}, {}, {install});",
        include_str!("settings.js").trim(),
        json!(ports),
        json!(KEYS),
        json!({"serial": serial, "port": port, "prefs": prefs}),
    )
}

/// Shown until the page has content. `limit` is when it offers to reload, in milliseconds.
pub fn loading_script(ports: &[u16], limit: u32, dark: bool) -> String {
    format!(
        "{}({}, {limit}, {dark});",
        include_str!("loading.js").trim(),
        json!(ports)
    )
}

/// Gives later pages the newest preferences. The window moves to another port, with separate
/// storage, when the proxy fails or returns.
#[derive(Default)]
struct Latest {
    saved: Option<(u16, Value)>,
    serial: u64,
    /// Script id to remove once its successor is in place.
    script: Rc<RefCell<Option<HSTRING>>>,
}

impl Latest {
    /// # Safety
    /// Must run on the thread that owns the WebView.
    unsafe fn update(
        &mut self,
        core: &ICoreWebView2,
        ports: &[u16],
        port: u16,
        prefs: Value,
    ) -> windows::core::Result<()> {
        let next = Some((port, prefs));
        if self.saved == next {
            return Ok(());
        }
        self.saved = next;
        self.serial += 1;
        let Some((port, prefs)) = &self.saved else {
            return Ok(());
        };
        // The script from `prepare` is number 1.
        let script = HSTRING::from(restore_script(ports, self.serial + 1, *port, prefs, false));
        let (owner, current) = (core.clone(), self.script.clone());
        let installed = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(
            move |result, id| {
                result?;
                if let Some(old) = current.replace(Some(HSTRING::from(id))) {
                    owner.RemoveScriptToExecuteOnDocumentCreated(&old)?;
                }
                Ok(())
            },
        ));
        core.AddScriptToExecuteOnDocumentCreated(&script, &installed)
    }
}

/// Position and size that are reachable on the current monitors, each [x, y, width, height].
fn place([x, y, w, h]: [i32; 4], areas: &[[i32; 4]]) -> Option<[i32; 4]> {
    // Windows counts an invisible resize border, so a snapped window starts left of its monitor.
    const BORDER: i32 = 16;
    let overlap = |from: i32, len: i32, start: i32, size: i32| -> i64 {
        let end = (i64::from(from) + i64::from(len)).min(i64::from(start) + i64::from(size));
        (end - i64::from(from.max(start))).max(0)
    };
    let (shared, [left, top, width, height]) = areas
        .iter()
        .map(|a| (overlap(x, w, a[0], a[2]) * overlap(y, h, a[1], a[3]), *a))
        .max_by_key(|(shared, _)| *shared)?;
    if shared == 0 {
        return None;
    }
    let (w, h) = (w.max(400).min(width), h.max(300).min(height));
    Some([
        x.min(left + width - w).max(left - BORDER),
        y.min(top + height - h).max(top),
        w,
        h,
    ])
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
    let script = restore_script(ports, 1, 0, &saved, true);
    // The web UI is dark unless this says otherwise. Without a colour the window starts white.
    let dark = saved["theme"] != "light";
    let background = if dark {
        Color(26, 27, 38, 255)
    } else {
        Color(255, 255, 255, 255)
    };
    builder
        .inner_size(
            s.config["WindowWidth"].as_f64().unwrap_or(1200.),
            s.config["WindowHeight"].as_f64().unwrap_or(800.),
        )
        .background_color(background)
        .theme(title_theme(&saved))
        .initialization_script(script)
        .initialization_script(loading_script(ports, 10_000, dark))
}

pub fn attach(window: &WebviewWindow, ports: Vec<u16>) -> tauri::Result<()> {
    let Some(s) = CURRENT.get() else {
        return Ok(());
    };
    let state = s.root.join("window.json");
    if let Ok(value) = read(&state) {
        if let Ok([x, y, w, h]) = serde_json::from_value::<[i32; 4]>(value["rect"].clone()) {
            let areas: Vec<_> = window
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .map(|monitor| {
                    let area = monitor.work_area();
                    let (width, height) = (area.size.width as i32, area.size.height as i32);
                    [area.position.x, area.position.y, width, height]
                })
                .collect();
            if let Some([x, y, w, h]) = place([x, y, w, h], &areas) {
                let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                let _ = window.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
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
    let owner = window.clone();
    window.with_webview(move |webview| {
        // SAFETY: WebView2 callbacks use their owning thread. take_pwstr consumes
        // each successful COM allocation exactly once.
        unsafe {
            let mut latest = Latest::default();
            let mut titled =
                title_theme(&read(&s.root.join("preferences.json")).unwrap_or_else(|_| json!({})));
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |core, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Source(&mut uri)?;
                let source = take_pwstr(uri);
                if !allowed(&source, &ports) {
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
                let theme = title_theme(&prefs);
                if titled != theme {
                    titled = theme;
                    let _ = owner.set_theme(theme);
                }
                let port = Url::parse(&source).ok().and_then(|url| url.port());
                if let (Some(core), Some(port)) = (core, port) {
                    if latest.update(&core, &ports, port, prefs).is_err() {
                        log("preferences refresh failed");
                    }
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
    fn broken_settings_fall_back_to_defaults_with_a_message() {
        let dir = std::env::temp_dir().join(format!("adk-settings-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let (path, classic) = (dir.join("settings.json"), dir.join("config.json"));
        assert_eq!(load(&path, None), (json!({}), None));
        // Nothing to import: say so, and keep using the current settings.
        fs::write(&path, r#"{"PollSeconds":3}"#).unwrap();
        let (config, problem) = load(&path, Some(&classic));
        assert!(config == json!({"PollSeconds":3}) && problem.unwrap().contains("匯入"));
        let broken = r#"{"PollSeconds":3,}"#;
        fs::write(&path, broken).unwrap();
        let (config, problem) = load(&path, None);
        assert!(config == json!({}) && problem.unwrap().contains("settings.json"));
        assert_eq!(fs::read_to_string(&path).unwrap(), broken);
        // A successful import replaces the broken file.
        fs::write(&classic, r#"{"PollSeconds":9,"Token":"secret"}"#).unwrap();
        let expected = json!({"PollSeconds":9});
        assert_eq!(load(&path, Some(&classic)), (expected.clone(), None));
        assert_eq!(load(&path, None), (expected, None));
        for file in [path, classic] {
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn daily_use_takes_over_the_old_settings_once() {
        let dir = std::env::temp_dir().join(format!("adk-live-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let (path, classic) = (dir.join("settings.json"), dir.join("config.json"));
        // A new user: every option is written with its default.
        let (config, problem) = load_live(&path, &classic, false);
        assert_eq!((config["Profile"].as_str(), problem), (Some(""), None));
        assert_eq!(read(&path).unwrap(), config);
        // Settings imported before daily use existed only lack the profile.
        fs::write(&path, r#"{"PollSeconds":7}"#).unwrap();
        let old = r#"{"Profile":" work ","PollSeconds":9,"Token":"secret","Port":8440}"#;
        fs::write(&classic, old).unwrap();
        let (config, _) = load_live(&path, &classic, false);
        assert!(config["Profile"] == "work" && config["PollSeconds"] == 7);
        assert!(config.get("Token").is_none() && config.get("Port").is_none());
        // Later changes here win over the old file, also an emptied profile.
        fs::write(&path, r#"{"Profile":""}"#).unwrap();
        assert_eq!(load_live(&path, &classic, false).0["Profile"], "");
        assert_eq!(load_live(&path, &classic, true).0["Profile"], "work");
        let broken = r#"{"Profile":"x",}"#;
        fs::write(&path, broken).unwrap();
        let (config, problem) = load_live(&path, &classic, false);
        assert!(config["Profile"] == "" && problem.is_some());
        assert_eq!(fs::read_to_string(&path).unwrap(), broken);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_title_bar_follows_the_page() {
        let look = |text: &str| title_theme(&json!({ "adk.appearance": text }));
        assert_eq!(title_theme(&json!({})), Some(Theme::Dark));
        assert_eq!(look("{"), Some(Theme::Dark));
        assert_eq!(look(r#"{"theme":"light"}"#), Some(Theme::Light));
        assert_eq!(look(r#"{"theme":"system"}"#), None);
    }

    #[test]
    fn windows_return_to_the_monitor_that_showed_them() {
        let main = [0, 0, 1920, 1040];
        let left = [-1920, 0, 1920, 1040];
        // Snapped to the left half, with the invisible border outside the monitor.
        let snapped = [-7, 0, 960, 1008];
        assert_eq!(place(snapped, &[main]), Some(snapped));
        assert_eq!(place(snapped, &[left, main]), Some(snapped));
        assert_eq!(
            place([-1500, 50, 800, 600], &[main, left]),
            Some([-1500, 50, 800, 600])
        );
        // Partly outside, larger than the monitor, and on a monitor that is gone.
        assert_eq!(
            place([1800, 900, 800, 600], &[main]),
            Some([1120, 440, 800, 600])
        );
        assert_eq!(
            place([-300, -40, 4000, 3000], &[main]),
            Some([-16, 0, 1920, 1040])
        );
        assert_eq!(place([-1500, 50, 800, 600], &[main]), None);
        assert_eq!(place([i32::MAX, 0, i32::MAX, 1], &[main]), None);
        assert_eq!(place(snapped, &[]), None);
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
