#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod fixture;

use adk_core::{parse_line, Tracker};
use fixture::Fixture;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("preview") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let smoke = std::env::args().any(|arg| arg == "--smoke");
    let mut builder = tauri::Builder::default();
    if !smoke {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)));
    }
    let app = builder
        .setup(move |app| {
            let (fixture, url) = Fixture::start()?;
            app.manage(std::sync::Mutex::new(Some(fixture)));
            let origin = url.origin();
            let mut tracker = Tracker::default();
            let snapshot = concat!("OK ", include_str!("../../../preview/sessions.json"));
            tracker.apply(parse_line(snapshot)?, std::time::Instant::now());
            let window =
                WebviewWindowBuilder::new(app, "preview", WebviewUrl::External(url.clone()))
                    .title("Agent Deck Preview · 模擬資料")
                    .inner_size(1200.0, 800.0)
                    .visible(!smoke)
                    .incognito(smoke)
                    .on_navigation(move |target| target.origin() == origin)
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_document_title_changed(move |window, title| {
                        if smoke && title == "Agent Deck Preview · Ready" {
                            println!("Loaded mock sessions and desktop assets");
                            window.app_handle().exit(0);
                        }
                    })
                    .build()?;
            if smoke {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(20));
                    eprintln!("WebView2 smoke test timed out");
                    handle.exit(1);
                });
                return Ok(());
            }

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
            let open = MenuItem::with_id(app, "open", "開啟預覽", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "結束預覽", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open])?;
            for session in tracker.waiting() {
                menu.append(&MenuItem::with_id(
                    app,
                    format!("session-{}", session.id),
                    format!("等待回覆 · {}", session.title),
                    true,
                    None::<&str>,
                )?)?;
            }
            menu.append(&quit)?;
            TrayIconBuilder::new()
                .icon(
                    app.default_window_icon()
                        .ok_or("Missing preview icon")?
                        .clone(),
                )
                .tooltip(format!(
                    "Agent Deck Preview · {} / {} 等待回覆",
                    tracker.waiting().len(),
                    tracker.total()
                ))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "quit" => app.exit(0),
                    "open" => show(app),
                    id => {
                        if let Some(session) = tracker
                            .waiting()
                            .iter()
                            .find(|s| id == format!("session-{}", s.id))
                        {
                            let mut target = url.clone();
                            target.set_path(&format!("/s/{}", session.id));
                            if let Some(window) = app.get_webview_window("preview") {
                                let _ = window.navigate(target);
                            }
                            show(app);
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())?;
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(child) = handle.try_state::<std::sync::Mutex<Option<Fixture>>>() {
                drop(child.lock().unwrap().take());
            }
        }
    });
    Ok(())
}
