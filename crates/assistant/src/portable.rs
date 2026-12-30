//! Optional, staff-local Windows x64 package. A fixed release is read from
//! an isolated staging directory. Only the client and notices go into the
//! output ZIP. There is no launcher, connection target, server or key input.

use sha2::{Digest, Sha256};
use std::{
    io::{Cursor, Read, Write},
    path::Path,
    time::Duration,
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const SOURCE:&str="https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip";
const SIZE: u64 = 6021393;
const DIGEST: &str = "b67ff8becd203502190ec42ac7787c24c2cd3325ed7700485fe7a1c83d2a7957";
pub const FILENAME: &str = "OpenSSH-Client-10.4.0.0p1-Preview-Win64.zip";
const FILES: [(&str, u64, &str); 4] = [
    (
        "ssh.exe",
        1500960,
        "ee115a1b833261034dcb2e5b862e6571f6dcedc084c555ea0df45ae7fd42c5e0",
    ),
    (
        "libcrypto.dll",
        1801032,
        "b4cbfd202d52ec0f094bfa328414c74b05b51234df95d2eb42e5fdb47160c9b5",
    ),
    (
        "LICENSE.txt",
        21552,
        "568c41f330a50a7d2d2eba9d3f7807caaaf4e091705ab6652ec26a3f9d1acfdb",
    ),
    (
        "NOTICE.txt",
        36008,
        "2cd5f5d0064bc909dfe0f0fc8f4787882c7c379f2730d89e5faa0c2bc57c620b",
    ),
];
type Result<T> = std::result::Result<T, &'static str>;
const BAD: &str = "PACKAGE_UNAVAILABLE";
fn validate(bytes: &[u8], size: u64, digest: &str) -> Result<()> {
    if bytes.len() as u64 != size || format!("{:x}", Sha256::digest(bytes)) != digest {
        return Err(BAD);
    }
    Ok(())
}
fn repack(dir: &Path, bytes: &[u8]) -> Result<()> {
    validate(bytes, SIZE, DIGEST)?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| BAD)?;
    let temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| BAD)?;
    let mut out = ZipWriter::new(temp);
    for (name, size, digest) in FILES {
        let mut data = Vec::new();
        archive
            .by_name(&format!("OpenSSH-Win64/{name}"))
            .map_err(|_| BAD)?
            .take(size + 1)
            .read_to_end(&mut data)
            .map_err(|_| BAD)?;
        validate(&data, size, digest)?;
        out.start_file(
            name,
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
        )
        .map_err(|_| BAD)?;
        out.write_all(&data).map_err(|_| BAD)?;
    }
    let file = out.finish().map_err(|_| BAD)?;
    file.as_file().sync_all().map_err(|_| BAD)?;
    file.persist(dir.join(FILENAME)).map_err(|_| BAD)?;
    Ok(())
}

pub async fn prepare(dir: &Path) -> Result<()> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err(BAD);
    }
    std::fs::create_dir_all(dir).map_err(|_| BAD)?;
    let staging = tempfile::Builder::new()
        .prefix("support-package-")
        .tempdir_in(dir)
        .map_err(|_| BAD)?;
    let mut response = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| BAD)?
        .get(SOURCE)
        .send()
        .await
        .map_err(|_| BAD)?
        .error_for_status()
        .map_err(|_| BAD)?;
    let mut bytes = Vec::with_capacity(SIZE as usize);
    while let Some(data) = response.chunk().await.map_err(|_| BAD)? {
        if bytes.len() + data.len() > SIZE as usize {
            return Err(BAD);
        }
        bytes.extend_from_slice(&data);
    }
    repack(dir, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_unverified_input() {
        let dir = tempfile::tempdir().unwrap();
        assert!(repack(dir.path(), b"invalid").is_err());
        assert!(!dir.path().join(FILENAME).exists());
    }
    #[tokio::test]
    #[ignore = "explicit public vendor download"]
    async fn vendor_package_has_only_client_and_licenses() {
        let dir = tempfile::tempdir().unwrap();
        prepare(dir.path()).await.unwrap();
        let mut zip =
            ZipArchive::new(std::fs::File::open(dir.path().join(FILENAME)).unwrap()).unwrap();
        assert_eq!(zip.len(), 4);
        for (name, size, digest) in FILES {
            let mut bytes = vec![];
            zip.by_name(name).unwrap().read_to_end(&mut bytes).unwrap();
            validate(&bytes, size, digest).unwrap();
        }
    }
}
