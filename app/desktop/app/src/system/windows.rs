use nocturne_core::{links::SCHEME, secrets::Vault};
use std::{
    collections::VecDeque,
    io,
    path::Path,
    process::Command,
    ptr, slice,
    sync::{Mutex, MutexGuard},
};
use tauri::{
    WebviewWindow,
    window::{Effect, EffectsBuilder},
};
use windows::{
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
    Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData},
        Storage::EnhancedStorage::PKEY_AppUserModel_ID,
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, StructuredStorage::PROPVARIANT},
        System::Registry::{HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ, RegGetValueW, RegSetKeyValueW},
        UI::{
            Shell::{
                PropertiesSystem::{GPS_READWRITE, IPropertyStore, SHGetPropertyStoreFromParsingName},
                SetCurrentProcessExplicitAppUserModelID, ShellExecuteW,
            },
            WindowsAndMessaging::{MB_ICONERROR, MB_OK, MESSAGEBOX_RESULT, MessageBoxW, SW_SHOWNORMAL},
        },
    },
    core::{HSTRING, PCWSTR, w},
};

pub const PLATFORM: &str = "win32";
/// Also in installer/nocturne.nsi and in tauri.conf.json. The one the Electron app had, so that a pinned icon still is it.
const APP_ID: PCWSTR = w!("es.alexcloudweb.nocturne");
/// The first Windows 11 whose glass follows the window and does not slow down moving it.
const GLASS_BUILD: u32 = 22621;
/// Where WebView2 is downloaded from.
const WEBVIEW2: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

/// Tells Windows who this is: the taskbar, the media controls and the notifications go by it.
pub fn prepare() {
    std::panic::set_hook(Box::new(|info| note(&info.to_string())));
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(APP_ID);
    }
    set_text(r"Software\Classes\AppUserModelId\es.alexcloudweb.nocturne", "DisplayName", "Nocturne");
}

/// Writes a text in the registry of this user. An empty name is the key's own value.
fn set_text(key: &str, name: &str, text: &str) {
    let text = wide(text);
    let bytes = size_of_val(text.as_slice()) as u32;
    // SAFETY: `text` lives through the call, which reads `bytes` bytes of it.
    let _ = unsafe {
        RegSetKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(key), &HSTRING::from(name), REG_SZ.0, Some(text.as_ptr().cast()), bytes)
    };
}

fn text_of(key: &str) -> Option<String> {
    // More than any command line of ours takes; what does not fit is not ours either.
    let mut text = [0u16; 1024];
    let mut bytes = size_of_val(&text) as u32;
    // SAFETY: Windows writes `bytes` bytes at most, and ends the text with a zero.
    let done = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(key), None, RRF_RT_REG_SZ, None, Some(text.as_mut_ptr().cast()), Some(&mut bytes))
    };
    done.is_ok().then(|| String::from_utf16_lossy(&text[..(bytes as usize / 2).saturating_sub(1)]))
}

/// Has Windows open `nocturne://` links with this program. The installer does the same; this is for the portable one, and
/// for when the program has been moved.
pub fn register_links() {
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.display();
    let command = format!("\"{exe}\" \"%1\"");
    let key = format!(r"Software\Classes\{SCHEME}");
    let open = format!(r"{key}\shell\open\command");
    if text_of(&open).is_some_and(|now| now.eq_ignore_ascii_case(&command)) {
        return;
    }
    set_text(&key, "", "URL:Nocturne");
    set_text(&key, "URL Protocol", "");
    set_text(&format!(r"{key}\DefaultIcon"), "", &format!("{exe},0"));
    set_text(&open, "", &command);
}

/// Puts the app's id on a shortcut, so that the taskbar takes the window and the pinned icon for the same thing.
pub fn tag_shortcut(link: &str) {
    let tag = || -> windows::core::Result<()> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
            let store: IPropertyStore = SHGetPropertyStoreFromParsingName(&HSTRING::from(link), None, GPS_READWRITE)?;
            store.SetValue(&PKEY_AppUserModel_ID, &PROPVARIANT::from(APP_ID.to_string()?.as_str()))?;
            store.Commit()
        }
    };
    let _ = tag();
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// Leaves word of what went wrong in `%TEMP%\nocturne-error.txt`: there is no console to say it in.
fn note(what: &str) {
    let _ = std::fs::write(std::env::temp_dir().join("nocturne-error.txt"), format!("Nocturne {}\n{what}\n", crate::VERSION));
}

pub fn cannot_start(why: &str) {
    note(why);
    let missing = tauri::webview_version().is_err();
    let text = if missing {
        "Nocturne needs Microsoft Edge WebView2, which is not on this computer. Its download page opens now; install it and start Nocturne again.\n\n\
         Nocturne necesita Microsoft Edge WebView2, que no está en este equipo. Ahora se abre su descarga; instálalo y vuelve a abrir Nocturne."
            .to_owned()
    } else {
        format!("Nocturne cannot start.\nNocturne no puede arrancar.\n\n{why}")
    };
    let _: MESSAGEBOX_RESULT = unsafe { MessageBoxW(None, &HSTRING::from(text), w!("Nocturne"), MB_OK | MB_ICONERROR) };
    if missing {
        let _ = open(WEBVIEW2);
    }
    std::process::exit(1);
}

/// DPAPI: only this user of this computer opens what it seals.
struct Dpapi;

type Seal = unsafe fn(&CRYPT_INTEGER_BLOB, &mut CRYPT_INTEGER_BLOB) -> windows::core::Result<()>;

impl Dpapi {
    fn run(input: &[u8], seal: Seal) -> io::Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: input.len() as u32, pbData: input.as_ptr().cast_mut() };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: ptr::null_mut() };
        // SAFETY: `input` lives through the call, which only reads it; `out` is Windows' own and is freed once copied.
        unsafe {
            seal(&input, &mut out)?;
            let bytes = slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(Some(HLOCAL(out.pbData.cast())));
            Ok(bytes)
        }
    }
}

impl Vault for Dpapi {
    fn protects(&self) -> bool {
        true
    }
    fn seal(&self, plain: &[u8]) -> io::Result<Vec<u8>> {
        Self::run(plain, |i, o| unsafe { CryptProtectData(i, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, o) })
    }
    fn open(&self, sealed: &[u8]) -> io::Result<Vec<u8>> {
        Self::run(sealed, |i, o| unsafe { CryptUnprotectData(i, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, o) })
    }
}

pub fn vault() -> Box<dyn Vault> {
    Box::new(Dpapi)
}

pub fn open(link: &str) -> io::Result<()> {
    let done = unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(link), None, None, SW_SHOWNORMAL) };
    // So it is documented: more than 32 is that it went well.
    if done.0 as usize > 32 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// Past this many, the oldest notification no longer answers a click.
const SHOWN_MAX: usize = 20;

/// The notifications shown, each with its group and tag: without them, a click would come to nobody.
type Shown = VecDeque<(String, String, ToastNotification)>;

fn shown() -> MutexGuard<'static, Shown> {
    static SHOWN: Mutex<Shown> = Mutex::new(VecDeque::new());
    SHOWN.lock().unwrap_or_else(|e| e.into_inner())
}

/// One with the group and tag of an earlier one takes its place.
pub fn notify(group: &str, tag: &str, title: &str, body: &str, on_click: impl Fn() + Send + 'static) -> bool {
    let show = || -> windows::core::Result<()> {
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from("<toast><visual><binding template=\"ToastGeneric\"><text/><text/></binding></visual></toast>"))?;
        let texts = xml.GetElementsByTagName(&HSTRING::from("text"))?;
        for (i, text) in [title, body].into_iter().enumerate() {
            texts.Item(i as u32)?.AppendChild(&xml.CreateTextNode(&HSTRING::from(text))?)?;
        }
        let toast = ToastNotification::CreateToastNotification(&xml)?;
        toast.SetGroup(&HSTRING::from(group))?;
        toast.SetTag(&HSTRING::from(tag))?;
        toast.Activated(&TypedEventHandler::new(move |_, _| {
            on_click();
            Ok(())
        }))?;
        // Held while showing, so that two of one tag are kept in the order in which they were shown.
        let mut shown = shown();
        ToastNotificationManager::CreateToastNotifierWithId(&unsafe { APP_ID.to_hstring() })?.Show(&toast)?;
        shown.retain(|(g, t, _)| g != group || t != tag);
        shown.push_back((group.to_owned(), tag.to_owned(), toast));
        if shown.len() > SHOWN_MAX {
            shown.pop_front();
        }
        Ok(())
    };
    show().is_ok()
}

/// Takes that one out of the notification centre.
pub fn clear_notification(group: &str, tag: &str) {
    let _ = ToastNotificationManager::History()
        .and_then(|history| history.RemoveGroupedTagWithId(&HSTRING::from(tag), &HSTRING::from(group), &unsafe { APP_ID.to_hstring() }));
    shown().retain(|(g, t, _)| g != group || t != tag);
}

/// Whether the installer put it here, and so another installer can replace it.
pub fn installed() -> bool {
    std::env::current_exe().is_ok_and(|exe| exe.with_file_name("Uninstall Nocturne.exe").exists())
}

/// Silently, and with the app open again at the end (see installer/nocturne.nsi).
pub fn run_installer(file: &Path) -> io::Result<()> {
    Command::new(file).args(["/S", "--force-run"]).spawn().map(drop)
}

pub fn add_glass(window: &WebviewWindow) -> Option<&'static str> {
    if windows_version::OsVersion::current().build < GLASS_BUILD {
        return None;
    }
    let try_one = |effect, name| window.set_effects(EffectsBuilder::new().effect(effect).build()).is_ok().then_some(name);
    try_one(Effect::Acrylic, "acrylic").or_else(|| try_one(Effect::Mica, "mica"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_gives_back_what_it_sealed() {
        let sealed = Dpapi.seal("tóken".as_bytes()).unwrap();
        assert!(!sealed.windows(4).any(|w| w == b"ken\0" || w == b"t\xc3\xb3k"));
        assert_eq!(Dpapi.open(&sealed).unwrap(), "tóken".as_bytes());
        assert!(Dpapi.open(b"nonsense").is_err());
    }
}
