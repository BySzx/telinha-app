use tauri::{UserAttentionType, WebviewWindow};

#[cfg(windows)]
mod win {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect, IsIconic, IsWindowVisible};

    fn rect(hwnd: HWND) -> Option<RECT> {
        let mut r = RECT::default();
        unsafe { GetWindowRect(hwnd, &mut r) }.ok().map(|_| r)
    }

    fn area(r: &RECT) -> i64 {
        i64::from((r.right - r.left).max(0)) * i64::from((r.bottom - r.top).max(0))
    }

    fn overlap(a: &RECT, b: &RECT) -> i64 {
        let r = RECT { left: a.left.max(b.left), top: a.top.max(b.top), right: a.right.min(b.right), bottom: a.bottom.min(b.bottom) };
        area(&r)
    }

    pub fn watching(ours: HWND) -> bool {
        unsafe {
            if IsIconic(ours).as_bool() || !IsWindowVisible(ours).as_bool() {
                return false;
            }
            let fg = GetForegroundWindow();
            if fg.is_invalid() || fg == ours {
                return true;
            }
            let monitor = MonitorFromWindow(ours, MONITOR_DEFAULTTONEAREST);
            if MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST) != monitor {
                return true;
            }
            let (Some(our_rect), Some(fg_rect)) = (rect(ours), rect(fg)) else {
                return true;
            };
            let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(monitor, &mut info).as_bool() && overlap(&fg_rect, &info.rcMonitor) >= area(&info.rcMonitor) {
                return false;
            }
            overlap(&fg_rect, &our_rect) * 2 < area(&our_rect)
        }
    }
}

#[tauri::command]
pub fn watch_state(window: WebviewWindow) -> bool {
    #[cfg(windows)]
    {
        match window.hwnd() {
            Ok(hwnd) => win::watching(windows::Win32::Foundation::HWND(hwnd.0 as _)),
            Err(_) => true,
        }
    }
    #[cfg(not(windows))]
    {
        !window.is_minimized().unwrap_or(false)
    }
}

#[tauri::command]
pub fn nudge(window: WebviewWindow) {
    if !window.is_focused().unwrap_or(false) {
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    }
    if window.is_minimized().unwrap_or(true) || window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let Ok(origin) = window.outer_position() else { return };
    std::thread::spawn(move || {
        for (i, dx) in [-10, 10, -8, 8, -6, 6, -3, 3, 0].into_iter().enumerate() {
            let dy = if i % 2 == 0 { 3 } else { -3 };
            let _ = window.set_position(tauri::PhysicalPosition::new(origin.x + dx, origin.y + if dx == 0 { 0 } else { dy }));
            std::thread::sleep(std::time::Duration::from_millis(35));
        }
    });
}
