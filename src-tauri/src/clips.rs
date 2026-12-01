use std::{fs, path::PathBuf, time::UNIX_EPOCH};

use serde::Serialize;
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager,
};

#[derive(Serialize)]
pub struct Clip {
    name: String,
    path: String,
    thumb: Option<String>,
    size: u64,
    created: u64,
}

fn clips_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().video_dir().map_err(|e| e.to_string())?.join("Telinha");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 80 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn header<'a>(request: &'a Request<'_>, key: &str) -> &'a str {
    request.headers().get(key).and_then(|v| v.to_str().ok()).unwrap_or_default()
}

#[tauri::command]
pub fn save_clip(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let name = header(&request, "x-clip-name");
    let ext = header(&request, "x-clip-ext");
    if !valid_name(name) || !matches!(ext, "mp4" | "jpg") {
        return Err("nome de clipe inválido".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("clipe sem dados".into());
    };
    let path = clips_dir(&app)?.join(format!("{name}.{ext}"));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn list_clips(app: AppHandle) -> Result<Vec<Clip>, String> {
    let dir = clips_dir(&app)?;
    let mut clips: Vec<Clip> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()?.to_str()? != "mp4" {
                return None;
            }
            let name = path.file_stem()?.to_str()?.to_string();
            let meta = entry.metadata().ok()?;
            let created = meta
                .created()
                .or_else(|_| meta.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as u64);
            let thumb = dir.join(format!("{name}.jpg"));
            Some(Clip {
                thumb: thumb.exists().then(|| thumb.to_string_lossy().into_owned()),
                path: path.to_string_lossy().into_owned(),
                size: meta.len(),
                created,
                name,
            })
        })
        .collect();
    clips.sort_by(|a, b| b.created.cmp(&a.created));
    Ok(clips)
}

#[tauri::command]
pub fn delete_clip(app: AppHandle, name: String) -> Result<(), String> {
    if !valid_name(&name) {
        return Err("nome de clipe inválido".into());
    }
    let dir = clips_dir(&app)?;
    fs::remove_file(dir.join(format!("{name}.mp4"))).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(dir.join(format!("{name}.jpg")));
    Ok(())
}

#[tauri::command]
pub fn open_clips_folder(app: AppHandle) -> Result<(), String> {
    let dir = clips_dir(&app)?;
    #[cfg(windows)]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";
    std::process::Command::new(program).arg(dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}
