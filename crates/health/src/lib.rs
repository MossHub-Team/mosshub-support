//! Installation self-test for the running MossHub package only.
//! The caller supplies no path, interpreter, arguments, command or script.
use serde::Serialize;
use std::path::Path;

#[derive(Clone, Copy, Debug, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Native,
    Pwsh7,
    Pwsh6,
    Windows,
    Cmd,
}

#[derive(Clone, Copy, Debug, Serialize, Eq, PartialEq)]
pub struct Health {
    engine: Engine,
    release: bool,
    account: bool,
    deployment: bool,
    mcp: bool,
}

fn native(root: &Path) -> Health {
    Health {
        engine: Engine::Native,
        release: root.join("modules/release/release.json").is_file(),
        account: root
            .join("modules/account/mosshub-account-service.exe")
            .is_file(),
        deployment: root
            .join("modules/deployment/mosshub-windows-deployment.exe")
            .is_file(),
        mcp: root.join("modules/mcp/mosshub-mcp-probe.exe").is_file(),
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{path::PathBuf, process::Stdio, time::Duration};
    use tokio::{process::Command, time::timeout};

    // Use only literals that work without PS7-specific operators, JSON
    // serialization or locale-specific error parsing. Directory is passed
    // through the OS, never inserted into an interpreter string.
    const POWERSHELL: &str = r#"
$ErrorActionPreference = 'Stop'
'BEGIN'
if ([IO.File]::Exists('modules\release\release.json')) { 'R' }
if ([IO.File]::Exists('modules\account\mosshub-account-service.exe')) { 'A' }
if ([IO.File]::Exists('modules\deployment\mosshub-windows-deployment.exe')) { 'D' }
if ([IO.File]::Exists('modules\mcp\mosshub-mcp-probe.exe')) { 'M' }
'END'
"#;
    const CMD: &str = r"echo BEGIN&(if exist modules\release\release.json echo R)&(if exist modules\account\mosshub-account-service.exe echo A)&(if exist modules\deployment\mosshub-windows-deployment.exe echo D)&(if exist modules\mcp\mosshub-mcp-probe.exe echo M)&echo END";

    pub(super) fn candidates() -> Vec<(Engine, PathBuf)> {
        let mut list = Vec::new();
        if let Some(dir) = std::env::var_os("ProgramFiles").map(PathBuf::from) {
            list.push((Engine::Pwsh7, dir.join(r"PowerShell\7\pwsh.exe")));
            list.push((Engine::Pwsh6, dir.join(r"PowerShell\6\pwsh.exe")));
        }
        if let Some(system) = std::env::var_os("SystemRoot").map(PathBuf::from) {
            let system = system.join("System32");
            list.push((
                Engine::Windows,
                system.join(r"WindowsPowerShell\v1.0\powershell.exe"),
            ));
            list.push((Engine::Cmd, system.join("cmd.exe")));
        }
        list
    }

    pub(super) async fn self_check(root: &Path, engine: Engine, binary: &Path) -> Option<Health> {
        if !binary.is_absolute() || !binary.is_file() {
            return None;
        }
        let mut command = Command::new(binary);
        command
            .current_dir(root)
            .creation_flags(0x08000000)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .env_clear();
        for key in [
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "ProgramFiles",
            "ProgramData",
            "SystemDrive",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .env("POWERSHELL_TELEMETRY_OPTOUT", "1")
            .env("POWERSHELL_UPDATECHECK", "Off");
        if engine == Engine::Cmd {
            command.args(["/D", "/Q", "/C"]).raw_arg(CMD);
        } else {
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-NoLogo",
                "-Command",
                POWERSHELL,
            ]);
        }
        let out = timeout(Duration::from_secs(3), command.output())
            .await
            .ok()?
            .ok()?;
        if !out.status.success() || out.stdout.len() > 128 {
            return None;
        }
        let lines: Vec<_> = std::str::from_utf8(&out.stdout)
            .ok()?
            .split_ascii_whitespace()
            .collect();
        if lines.first() != Some(&"BEGIN")
            || lines.last() != Some(&"END")
            || lines[1..lines.len() - 1]
                .iter()
                .any(|s| !matches!(*s, "R" | "A" | "M" | "D"))
        {
            return None;
        }
        Some(Health {
            engine,
            release: lines.contains(&"R"),
            account: lines.contains(&"A"),
            deployment: lines.contains(&"D"),
            mcp: lines.contains(&"M"),
        })
    }

    pub(super) async fn inspect(root: &Path, candidates: Vec<(Engine, PathBuf)>) -> Health {
        let baseline = native(root);
        for (engine, path) in candidates {
            if let Some(result) = self_check(root, engine, &path).await {
                if (Health { engine, ..baseline }) == result {
                    return result;
                }
            }
        }
        baseline
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[tokio::test]
        async fn windows_unicode_installation() {
            let root =
                std::env::temp_dir().join(format!("MossHub 版本 (A&B) {}", std::process::id()));
            std::fs::create_dir(&root).unwrap();
            std::fs::create_dir_all(root.join("modules/account")).unwrap();
            let file = root.join("modules/account/mosshub-account-service.exe");
            std::fs::write(&file, b"fixture").unwrap();
            let baseline = native(&root);
            assert!(baseline.account && !baseline.deployment && !baseline.mcp && !baseline.release);
            let mut list = candidates();
            if let Some(portable) = std::env::var_os("TEST_MOSSHUB_PWSH7") {
                list.push((Engine::Pwsh7, portable.into()));
            }
            let mut results = Vec::new();
            for (engine, path) in list {
                if path.is_file() {
                    let observed = inspect(
                        &root,
                        vec![(Engine::Cmd, root.join("missing.exe")), (engine, path)],
                    )
                    .await;
                    println!("{engine:?} -> {:?}", observed.engine);
                    results.push((engine, observed));
                }
            }
            assert_eq!(inspect(&root, vec![]).await, baseline);
            std::fs::remove_file(file).unwrap();
            for path in [root.join("modules/account"), root.join("modules"), root] {
                std::fs::remove_dir(path).unwrap();
            }
            for (engine, observed) in results {
                assert_eq!(observed, Health { engine, ..baseline });
            }
        }
    }
}

pub async fn check() -> Option<Health> {
    let executable = std::env::current_exe().ok()?;
    let root = executable.parent()?;
    #[cfg(windows)]
    return Some(windows::inspect(root, windows::candidates()).await);
    #[cfg(not(windows))]
    Some(native(root))
}
