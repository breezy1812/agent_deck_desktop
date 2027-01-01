#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod desktop;
mod fixture;
mod icon;
mod login;
mod model;
mod settings;
mod source;
mod toast;

use adk_core::Event;
use adk_watcher::Update;
use desktop::{menu_message, Desktop, Message, Smoke};
use model::{Action, Model};
use source::{Options, Source};
use std::{sync::mpsc, time::Duration};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let options = Options::parse(std::env::args().skip(1))?;
    let smoke = options.smoke;
    let (sender, messages) = mpsc::channel();
    let mut builder = tauri::Builder::default();
    if !smoke {
        let sender = sender.clone();
        builder = builder.plugin(tauri_plugin_single_instance::init(move |_, _, _| {
            let _ = sender.send(Message::Do(Action::Open(None)));
        }));
    }
    // Closes when the desktop thread has stopped its child processes.
    let (running, stopped) = mpsc::channel::<()>();
    let quit = sender.clone();
    let app = builder
        .setup(move |app| {
            settings::init(smoke, options.migrate, options.live)?;
            let mut warnings: Vec<String> =
                settings::problem().into_iter().map(Into::into).collect();
            if options.live && source::classic_is_running() {
                warnings.push(
                    "舊版 Agent Deck Desktop 似乎還在執行，通知會出現兩次。請從它的系統匣圖示選「結束」。"
                        .into(),
                );
            }
            let mut source = Source::start(&options)?;
            let updates = std::mem::replace(&mut source.updates, mpsc::channel().1);
            let forward = sender.clone();
            std::thread::spawn(move || {
                for update in updates {
                    // Blocks later updates too, which keeps them in order.
                    if let Update::Event(Event::WebReady { port, .. }) = &update {
                        if !source::wait_until_reachable(*port, Duration::from_secs(10)) {
                            settings::log("web UI does not answer from Windows");
                        }
                    }
                    if forward.send(Message::Do(Action::Update(update))).is_err() {
                        break;
                    }
                }
            });

            let tray = if smoke {
                let sender = sender.clone();
                let limit = Duration::from_secs(if options.wsl { 60 } else { 20 });
                std::thread::spawn(move || {
                    std::thread::sleep(limit);
                    eprintln!("Smoke test timed out");
                    let _ = sender.send(Message::Quit(1));
                });
                None
            } else {
                let icon = app.default_window_icon().ok_or("Missing preview icon")?;
                let (from_menu, from_icon) = (sender.clone(), sender.clone());
                let tray = TrayIconBuilder::new()
                    .icon(icon.clone())
                    .show_menu_on_left_click(false)
                    .on_menu_event(move |_, event| {
                        if let Some(message) = menu_message(event.id.as_ref()) {
                            let _ = from_menu.send(message);
                        }
                    })
                    .on_tray_icon_event(move |_, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let _ = from_icon.send(Message::Do(Action::Open(None)));
                        }
                    })
                    .build(app)?;
                Some(tray)
            };

            let mut model = Model::new(source.ports.clone(), source.token.clone());
            if options.background {
                model.start_hidden();
            }
            let desktop = Desktop {
                app: app.handle().clone(),
                sender,
                ports: source.ports.clone(),
                token: source.token.clone(),
                tray,
                smoke: smoke.then_some(Smoke {
                    wsl: options.wsl,
                    ..Smoke::default()
                }),
                warnings,
            };
            std::thread::spawn(move || {
                let _running = running;
                desktop.run(model, source, messages);
            });
            Ok(())
        })
        .build(tauri::generate_context!())?;
    app.run(move |_, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            // Normally already done. Bounded, because that thread may be waiting for this one.
            let _ = quit.send(Message::Quit(0));
            let _ = stopped.recv_timeout(Duration::from_secs(3));
            if smoke {
                settings::finish_smoke();
            }
            // The single instance lock is already released here.
            if let Some(args) = desktop::RESTART.get() {
                let started = std::env::current_exe()
                    .and_then(|exe| std::process::Command::new(exe).args(args).spawn());
                if started.is_err() {
                    settings::log("restart failed");
                }
            }
        }
    });
    Ok(())
}
