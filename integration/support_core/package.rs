//! Only read pins from signed local files. Never accept a path, URI, hash or
//! executable from the invitation, peer, WebView or a remote catalogue.
use super::Runtime;
use mosshub_package_integrity::{path, signed_file, Directory};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Cursor, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};
use tauri::ipc::Channel;
use tokio::sync::watch;

const ROOT: &str =
    env!("SUPPORT_CORE_URL");
const INVALID: &str = "integrity";
const IO: &str = "storage";
const NET: &str = "network";
type Result<T> = std::result::Result<T, &'static str>;
static CONNECTION: OnceLock<(String, Vec<u8>)> = OnceLock::new();

pub(crate) fn connection_asset(file: &str) -> Option<&'static [u8]> {
    let (name, bytes) = CONNECTION.get()?;
    (file == name).then_some(bytes)
}

#[derive(Deserialize)]
struct Pin {
    api: u8,
    kind: String,
    asset: Option<String>,
    bytes: u64,
    sha256: String,
}

impl Pin {
    fn parse(data: &[u8], kind: &str) -> Result<Self> {
        let pin: Pin = serde_json::from_slice(data).map_err(|_| INVALID)?;
        let limit = match (kind, pin.asset.as_deref()) {
            ("connection", Some(asset))
                if asset
                    .strip_prefix("assets/support-connection-")
                    .and_then(|s| s.strip_suffix(".js"))
                    .is_some_and(|s| {
                        !s.is_empty()
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    }) =>
            {
                1024 * 1024
            }
            ("runtime", None) => 192 * 1024 * 1024,
            _ => return Err(INVALID),
        };
        if pin.kind != kind
            || pin.api != 1
            || !(1..=limit).contains(&pin.bytes)
            || pin.sha256.len() != 64
            || !pin.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(INVALID);
        }
        Ok(pin)
    }

    fn filename(&self) -> &'static str {
        if self.kind == "connection" {
            "connection.js"
        } else {
            "runtime.zip"
        }
    }

    fn verified(&self, data: &[u8]) -> bool {
        data.len() as u64 == self.bytes && format!("{:x}", Sha256::digest(data)) == self.sha256
    }

    // Short files are resumable prefixes only. They can never reach the loader.
    fn cached(&self, file: &Path) -> Result<Cache> {
        let Ok(metadata) = fs::symlink_metadata(file) else {
            return Ok(Cache::Prefix(0));
        };
        if !metadata.is_file() || metadata.is_symlink() {
            return Err(IO);
        }
        if metadata.len() < self.bytes {
            return Ok(Cache::Prefix(metadata.len()));
        }
        if metadata.len() == self.bytes {
            let mut data = Vec::with_capacity(self.bytes as usize);
            File::open(file)
                .and_then(|f| f.take(self.bytes + 1).read_to_end(&mut data))
                .map_err(|_| IO)?;
            if self.verified(&data) {
                return Ok(Cache::Verified(data));
            }
        }
        Ok(Cache::Corrupt)
    }
}

enum Cache {
    Verified(Vec<u8>),
    Prefix(u64),
    Corrupt,
}
struct Part {
    pin: Pin,
    file: PathBuf,
    cache: Cache,
}

impl Part {
    fn load(root: &Path, pin: Pin) -> Result<Self> {
        let file = root.join(format!("{}-{}", pin.sha256, pin.filename()));
        let cache = pin.cached(&file)?;
        Ok(Self { pin, file, cache })
    }
    #[cfg(test)]
    fn remaining(&self) -> u64 {
        match self.cache {
            Cache::Verified(_) => 0,
            Cache::Prefix(n) => self.pin.bytes - n,
            Cache::Corrupt => self.pin.bytes,
        }
    }
    async fn get(self, local_only: bool, progress: &Channel<Value>) -> Result<Vec<u8>> {
        let start = match self.cache {
            Cache::Verified(bytes) => return Ok(bytes),
            Cache::Prefix(n) => n,
            Cache::Corrupt => 0,
        };
        if local_only {
            return Err(NET);
        }
        fs::create_dir_all(self.file.parent().ok_or(IO)?).map_err(|_| IO)?;
        let canonical = reqwest::Url::parse(&format!(
            "{ROOT}/{}/{}",
            self.pin.sha256,
            self.pin.filename()
        ))
        .map_err(|_| INVALID)?;
        let mut urls = mosshub_network_policy::artifact_urls(&canonical, None);
        if let Some(directory) = mosshub_network_policy::download_directory() {
            urls = directory.urls(&canonical, urls);
        }
        if !urls.contains(&canonical) {
            urls.push(canonical);
        }
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .read_timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| NET)?;
        self.fetch(&client, &urls, start, progress).await
    }

    async fn fetch(
        &self,
        client: &reqwest::Client,
        urls: &[reqwest::Url],
        mut offset: u64,
        progress: &Channel<Value>,
    ) -> Result<Vec<u8>> {
        let total = self.pin.bytes;
        let mut failure = NET;
        for url in urls {
            let mut request = client
                .get(url.clone())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if offset != 0 {
                request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
            }
            let Ok(mut response) =
                crate::mosshub_diagnostics::send("module_package", request).await
            else {
                continue;
            };
            if response.status() == reqwest::StatusCode::OK {
                offset = 0;
            } else if response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                || response
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    != Some(format!("bytes {offset}-{}/{total}", total - 1).as_str())
            {
                continue;
            }
            if response
                .content_length()
                .is_some_and(|n| n != total - offset)
            {
                continue;
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(offset == 0)
                .append(offset != 0)
                .custom_flags(0x00200000) // FILE_FLAG_OPEN_REPARSE_POINT
                .open(&self.file)
                .map_err(|_| IO)?;
            if file.metadata().map_err(|_| IO)?.len() != offset {
                return Err(IO);
            }
            let mut last = None;
            while let Ok(Some(chunk)) = response.chunk().await {
                if chunk.len() as u64 > total - offset {
                    break;
                }
                file.write_all(&chunk).map_err(|_| IO)?;
                offset += chunk.len() as u64;
                let percent = offset * 100 / total;
                if last != Some(percent) {
                    last = Some(percent);
                    let _ = progress.send(json!({"phase":"downloading","part":self.pin.kind,"done":offset,"total":total}));
                }
            }
            drop(file);
            if offset != total {
                continue;
            }
            let _ = progress.send(json!({"phase":"checking"}));
            match self.pin.cached(&self.file)? {
                Cache::Verified(bytes) => return Ok(bytes),
                _ => {
                    offset = 0;
                    failure = INVALID;
                }
            }
        }
        Err(failure)
    }
}

fn unpack(data: &[u8], mut notify: impl FnMut(u64, u64) -> Result<()>) -> Result<Runtime> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(|_| INVALID)?;
    if !(1..=40000).contains(&zip.len()) {
        return Err(INVALID);
    }
    let total = zip.len() as u64;
    let temp = tempfile::Builder::new()
        .prefix("mh-assist-")
        .tempdir()
        .map_err(|_| IO)?;
    let root = temp.path();
    let mut remaining = 512 * 1024 * 1024_u64;
    for index in 0..zip.len() {
        notify(index as u64, total)?;
        let entry = zip.by_index(index).map_err(|_| INVALID)?;
        let name = entry.name();
        if !entry.is_file()
            || entry.is_symlink()
            || entry.enclosed_name().is_none()
            || name.contains(['\\', ':', '\0'])
            || name
                .split('/')
                .any(|s| s.is_empty() || s.ends_with(['.', ' ']))
            || !(matches!(
                name,
                "node.exe" | "launcher.mjs" | "NODE-LICENSE.txt" | "desktop-tools.json"
            ) || name.starts_with("DesktopCommanderMCP/"))
        {
            return Err(INVALID);
        }
        let size = entry.size();
        remaining = remaining.checked_sub(size).ok_or(INVALID)?;
        let dest = root.join(name);
        fs::create_dir_all(dest.parent().ok_or(INVALID)?).map_err(|_| IO)?;
        let mut out = File::create_new(dest).map_err(|_| IO)?;
        if std::io::copy(&mut entry.take(size + 1), &mut out).map_err(|_| IO)? != size {
            return Err(INVALID);
        }
    }
    for name in [
        "node.exe",
        "launcher.mjs",
        "DesktopCommanderMCP/package.json",
        "DesktopCommanderMCP/dist/server.js",
    ] {
        if !root.join(name).is_file() {
            return Err(INVALID);
        }
    }
    notify(total, total)?;
    Ok(Runtime(Some(temp)))
}

pub(super) async fn prepare(
    root: PathBuf,
    progress: &Channel<Value>,
    cancel: watch::Receiver<()>,
) -> Result<Runtime> {
    let (connection, runtime) = tokio::task::spawn_blocking(move || {
        let js = Directory::open("renderer")
            .and_then(|d| d.read("support-connection.json", 4096))
            .map_err(|_| INVALID)?;
        let runtime = signed_file(
            &path("modules/support/runtime.json").map_err(|_| INVALID)?,
            4096,
        )
        .map_err(|_| INVALID)?;
        Ok::<_, &'static str>((
            Part::load(&root, Pin::parse(&js, "connection")?)?,
            Part::load(&root, Pin::parse(&runtime, "runtime")?)?,
        ))
    })
    .await
    .map_err(|_| IO)??;
    let asset = connection.pin.asset.clone().ok_or(INVALID)?;
    let js = connection.get(false, progress).await?;
    let archive = runtime.get(false, progress).await?;
    let channel = progress.clone();
    let runtime = tokio::task::spawn_blocking(move || {
        let mut last = None;
        unpack(&archive, |done, total| {
            if cancel.has_changed().is_err() {
                return Err("session");
            }
            let percent = done * 100 / total;
            if last != Some(percent) {
                last = Some(percent);
                let _ = channel.send(json!({"phase":"unpacking","done":done,"total":total}));
            }
            Ok(())
        })
    })
    .await
    .map_err(|_| IO)??;
    if connection_asset(&asset).is_none() {
        CONNECTION.set((asset, js)).map_err(|_| INVALID)?;
    }
    Ok(runtime)
}

#[cfg(test)]
mod tests;
