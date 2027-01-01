//! The shortcut that starts the installed application at login. Install.ps1 creates the same one.

use std::path::{Path, PathBuf};
use windows::{
    core::{Error, Interface, Result, HSTRING},
    Win32::{
        Foundation::E_FAIL,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FOLDERID_Startup, IShellLinkW, SHGetKnownFolderPath, ShellLink, KF_FLAG_DEFAULT,
        },
    },
};

const FLAGS: &str = "--background --live";

fn shortcut() -> Option<PathBuf> {
    // SAFETY: the returned string is copied before it is freed exactly once.
    let folder = unsafe {
        let text = SHGetKnownFolderPath(&FOLDERID_Startup, KF_FLAG_DEFAULT, None).ok()?;
        let folder = text.to_string();
        CoTaskMemFree(Some(text.0.cast()));
        folder.ok()?
    };
    Some(Path::new(&folder).join("Agent Deck (Rust).lnk"))
}

/// Whether the application starts at login. None unless the installer put this copy in place,
/// because the folder of a portable copy may disappear.
pub fn enabled() -> Option<bool> {
    let exe = std::env::current_exe().ok()?;
    exe.with_file_name(".ready").is_file().then_some(())?;
    Some(shortcut()?.exists())
}

pub fn set(on: bool) -> std::io::Result<()> {
    let path = shortcut().ok_or(std::io::ErrorKind::NotFound)?;
    if !on {
        return std::fs::remove_file(path);
    }
    let exe = std::env::current_exe()?;
    // A thread of its own, because COM keeps the threading model of the caller's.
    std::thread::spawn(move || write(&path, &exe))
        .join()
        .unwrap_or_else(|_| Err(Error::from(E_FAIL)))
        .map_err(std::io::Error::other)
}

fn write(path: &Path, exe: &Path) -> Result<()> {
    // SAFETY: COM is initialised on this thread until after the last interface is released.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&HSTRING::from(exe))?;
            link.SetArguments(&HSTRING::from(FLAGS))?;
            if let Some(folder) = exe.parent() {
                link.SetWorkingDirectory(&HSTRING::from(folder))?;
            }
            link.cast::<IPersistFile>()?
                .Save(&HSTRING::from(path), true)
        })();
        CoUninitialize();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_a_shortcut_that_starts_hidden() {
        let path = std::env::temp_dir().join(format!("adk-login-{}.lnk", std::process::id()));
        let exe = std::env::current_exe().unwrap();
        let (to, target) = (path.clone(), exe.clone());
        std::thread::spawn(move || write(&to, &target).unwrap())
            .join()
            .unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        let has = |text: &str| {
            let wide: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            bytes.windows(wide.len()).any(|part| part == wide)
        };
        assert!(has(FLAGS) && has(&exe.parent().unwrap().to_string_lossy()));
        // Test binaries are not installed.
        assert_eq!(enabled(), None);
    }
}
