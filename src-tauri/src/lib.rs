use tauri::{
    menu::{Menu, MenuItem, MenuItemKind},
    AppHandle, Manager, Runtime,
};

const QUIT: &str = "quit-after-saving";

/// The standard menu, except that Quit (Cmd+Q) closes the window instead of
/// ending the app at once. The page saves pending edits when its window closes,
/// and closing the only window quits the app.
fn menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    if cfg!(target_os = "macos") {
        if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
            // Quit is the last item of the app's own menu.
            if let Some(last) = app_menu.items()?.len().checked_sub(1) {
                app_menu.remove_at(last)?;
            }
            let title = format!("Quit {}", app.package_info().name);
            app_menu.append(&MenuItem::with_id(
                app,
                QUIT,
                title,
                true,
                Some("CmdOrCtrl+Q"),
            )?)?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .menu(menu)
        .on_menu_event(|app, event| {
            if event.id().0 == QUIT {
                match app.get_webview_window("main") {
                    Some(window) => {
                        let _ = window.close();
                    }
                    None => app.exit(0),
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running TimeMaster");
}
