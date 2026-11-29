//! Updates. The helper runs the same installer people paste into a terminal, which downloads the newest
//! release, checks it against the published checksums and replaces the helper, its tools and the extension
//! folder for Chrome, Edge and Brave.
//!
//! Two ways in: one-click updates from Settings ([`start`]), where the installer runs apart from the helper
//! so it can replace the helper's files and the browser starts the new helper on its next message; and
//! `clipsave-helper --update` in a terminal ([`run_here`]), which shows the installer's own progress.

use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

const RELEASES: &str =
    "https://github.com/sahedulislamrony/ClipSave-Extensions/releases/latest/download";

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateKind {
    /// The helper, its tools and the extension folder, from the newest ClipSave release.
    All,
    /// Only yt-dlp, from yt-dlp's newest release: sites change, and yt-dlp keeps up, between ClipSave releases.
    Ytdlp,
}

/// Never the shared temp folder, where another account could have put a link in place of the log.
fn work_dir() -> Option<PathBuf> {
    dirs::cache_dir().map(|dir| dir.join("ClipSave"))
}

/// The installer writes "ok <what>" or "failed <why>" here when it ends.
fn result_file() -> Option<PathBuf> {
    work_dir().map(|dir| dir.join("update-result.txt"))
}

pub fn log_file() -> Option<PathBuf> {
    work_dir().map(|dir| dir.join("update.log"))
}

/// How the last update ended, for Settings: `{ ok, message, at }`, `at` in seconds since 1970.
pub fn last_result() -> Option<Value> {
    let file = result_file()?;
    let text = fs::read_to_string(&file).ok()?;
    let line = text.trim();
    let (status, message) = line.split_once(' ').unwrap_or((line, ""));
    let at = fs::metadata(&file)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());
    Some(json!({ "ok": status == "ok", "message": message, "at": at }))
}

/// The extension folder the installer keeps next to the helper, when there is one.
pub fn extension_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.parent()?.join("extension");
    dir.join("managed.json")
        .is_file()
        .then(|| crate::platform::plain(&dir))
}

fn release_base() -> String {
    std::env::var("CLIPSAVE_RELEASE_URL").unwrap_or_else(|_| RELEASES.to_string())
}

/// Starts the installer and returns once it's running. With `on_finished`, waits for it in the background
/// and calls it when it ends (where the system lets the helper wait for it).
pub fn start(kind: UpdateKind, on_finished: impl FnOnce() + Send + 'static) -> Result<(), String> {
    let dir = work_dir().ok_or("There's no cache folder to prepare the update in.")?;
    let (result, log_path) = (dir.join("update-result.txt"), dir.join("update.log"));
    fs::create_dir_all(&dir).map_err(|e| format!("Could not prepare the update: {e}"))?;
    let _ = fs::remove_file(&result);
    let log =
        fs::File::create(&log_path).map_err(|e| format!("Could not prepare the update: {e}"))?;
    let errors = log.try_clone().map_err(|e| e.to_string())?;

    let mut command = installer(kind, &result, &log_path);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(errors));
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the update: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
        on_finished();
    });
    Ok(())
}

/// `clipsave-helper --update`: runs the installer in this terminal, showing its progress, and returns
/// when it ends. It keeps the browsers chosen before instead of asking again.
#[cfg(unix)]
pub fn run_here(kind: UpdateKind) -> Result<(), String> {
    let mut command = unix_installer();
    command.arg(match kind {
        UpdateKind::All => "--update",
        UpdateKind::Ytdlp => "--ytdlp-only",
    });
    let status = command
        .status()
        .map_err(|e| format!("Could not start the update: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(
            "The update didn't finish; the installer says why above. Run it again, or use the \
             install command from the guide."
                .into(),
        )
    }
}

/// `clipsave-helper --update` on Windows. A running program can't replace its own files there, and the
/// installer stops every helper first, so it runs in a window of its own and this one ends at once.
#[cfg(windows)]
pub fn run_here(kind: UpdateKind) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let mut script = windows_installer_script(match kind {
        UpdateKind::All => " -Update",
        UpdateKind::Ytdlp => " -YtDlpOnly",
    });
    script.push_str("; Write-Host ''; Read-Host 'Press Enter to close this window' | Out-Null");
    Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
        ])
        .arg(encode_powershell(&script))
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map_err(|e| format!("Could not start the update: {e}"))?;
    println!("The update is running in a new window.");
    Ok(())
}

/// The published installer (or, for tests and development, `CLIPSAVE_INSTALLER`), ready for its options.
#[cfg(unix)]
fn unix_installer() -> Command {
    match std::env::var_os("CLIPSAVE_INSTALLER") {
        Some(script) => {
            let mut sh = Command::new("/bin/sh");
            sh.arg(script);
            sh
        }
        None => {
            // The link and the options are arguments, never part of the script text. The installer is
            // downloaded whole before it runs, so a dropped connection can't run half of it, and a
            // redirect can't move it off https.
            let mut sh = Command::new("/bin/sh");
            sh.args([
                "-c",
                r#"f=$(mktemp) || exit 1
trap 'rm -f "$f"' EXIT
curl -fsSL --proto-redir =https -o "$f" "$0" && sh "$f" "$@""#,
            ])
            .arg(format!("{}/install.sh", release_base()));
            sh
        }
    }
}

#[cfg(unix)]
fn installer(kind: UpdateKind, result: &std::path::Path, _log: &std::path::Path) -> Command {
    let mut command = unix_installer();
    command.args(["--from-helper", "--result"]).arg(result);
    if kind == UpdateKind::Ytdlp {
        command.arg("--ytdlp-only");
    }
    // A session of its own: the browser stopping the helper doesn't stop the update.
    use std::os::unix::process::CommandExt;
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    command
}

/// Windows stops a browser's helper together with everything it started, so the installer is started
/// by Windows itself (WMI) instead, and outlives the helper it's about to replace.
#[cfg(windows)]
fn installer(kind: UpdateKind, result: &std::path::Path, log: &std::path::Path) -> Command {
    let script = format!(
        "{} *> {}",
        windows_installer_script(&format!(
            " -FromHelper -Result {}{}",
            ps_quote(&result.display().to_string()),
            if kind == UpdateKind::Ytdlp {
                " -YtDlpOnly"
            } else {
                ""
            }
        )),
        ps_quote(&log.display().to_string()),
    );
    let inner = format!(
        "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand {}",
        encode_powershell(&script)
    );
    let mut command = Command::new("powershell");
    command
        .args([
            "-NoProfile",
            "-Command",
            "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:CLIPSAVE_UPDATE_COMMAND } | Out-Null",
        ])
        .env("CLIPSAVE_UPDATE_COMMAND", inner);
    crate::platform::hide_window(&mut command);
    command
}

#[cfg(windows)]
fn ps_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// PowerShell that downloads the published installer and runs it with `options` (each starting with a space).
#[cfg(windows)]
fn windows_installer_script(options: &str) -> String {
    let mut script = String::new();
    if let Ok(url) = std::env::var("CLIPSAVE_RELEASE_URL") {
        script.push_str(&format!("$env:CLIPSAVE_RELEASE_URL = {}; ", ps_quote(&url)));
    }
    script.push_str(&format!(
        "& ([scriptblock]::Create((Invoke-RestMethod {}))){options}",
        ps_quote(&format!("{}/install.ps1", release_base())),
    ));
    script
}

/// Base64 of UTF-16, the way -EncodedCommand reads it, so nothing in the script needs quoting.
#[cfg(windows)]
fn encode_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64(&bytes)
}

/// Standard base64, for PowerShell's -EncodedCommand.
#[cfg_attr(not(windows), allow(dead_code))]
fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(TABLE[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_base64_like_powershell_expects() {
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"M"), "TQ==");
        assert_eq!(base64(b""), "");
        // "a" in UTF-16, the way -EncodedCommand reads it.
        assert_eq!(base64(&[0x61, 0x00]), "YQA=");
    }
}
