mod audio;
mod clips;
mod watch;

use tauri::Emitter;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const HOTKEYS: [(Code, &str); 3] = [(Code::KeyH, "panic"), (Code::KeyC, "clip"), (Code::KeyR, "replay")];

fn hotkey(code: Code) -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), code)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if let Some((_, name)) = HOTKEYS.iter().find(|(code, _)| *shortcut == hotkey(*code)) {
                        let _ = app.emit("hotkey", *name);
                    }
                })
                .build(),
        )
        .setup(|app| {
            for (code, name) in HOTKEYS {
                if let Err(err) = app.global_shortcut().register(hotkey(code)) {
                    eprintln!("atalho {name} indisponível: {err}");
                }
            }
            Ok(())
        })
        .manage(audio::AudioState::default())
        .invoke_handler(tauri::generate_handler![
            audio::list_audio_apps,
            audio::start_audio,
            audio::stop_audio,
            watch::watch_state,
            watch::nudge,
            clips::save_clip,
            clips::list_clips,
            clips::delete_clip,
            clips::open_clips_folder
        ])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Telinha");
}
