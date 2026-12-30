use super::{atomic_write, clear, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

const ID: &str = "mosshub-support@mosshub-staff";
const STORE: &str = "mosshub-staff";
const PLUGIN: &str = "plugins/mosshub-support";
pub const MCP_FLAG: &str = "--mosshub-support-status-mcp";
const MANIFEST: &[u8] =
    include_bytes!("../../native-plugin/plugins/mosshub-support/.codex-plugin/plugin.json");
const CATALOG: &[u8] = include_bytes!("../../native-plugin/.agents/plugins/marketplace.json");
const SKILL: &[u8] =
    include_bytes!("../../native-plugin/plugins/mosshub-support/skills/mosshub-support/SKILL.md");
const UI: &[u8] = include_bytes!(
    "../../native-plugin/plugins/mosshub-support/skills/mosshub-support/agents/openai.yaml"
);

#[derive(Copy, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Status,
    Enable,
    Disable,
}

type Run<'a> = dyn FnMut(&[&str]) -> Result<Value> + 'a;

fn same_path(from: &Value, expected: &Path) -> bool {
    from.as_str().is_some_and(|s| {
        let p = Path::new(s);
        if p == expected {
            return true;
        }
        matches!((p.canonicalize(),expected.canonicalize()), (Ok(a),Ok(b)) if a==b)
    })
}
fn stage(root: &Path, relative: &str, content: &[u8]) -> Result<()> {
    let mut current = root.to_owned();
    for component in Path::new(relative).components() {
        if !matches!(component, Component::Normal(_)) {
            return Err("STORAGE");
        }
        current.push(component);
        if let Ok(metadata) = fs::symlink_metadata(&current) {
            if metadata.is_symlink() {
                return Err("CONFLICT");
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    return Err("CONFLICT");
                }
            }
        }
    }
    if fs::read(&current).is_ok_and(|v| v == content) {
        return Ok(());
    }
    atomic_write(&current, content)
}
fn assets(exe: &Path) -> Result<Vec<(&'static str, Vec<u8>)>> {
    let exe = exe
        .to_str()
        .filter(|_| exe.is_absolute())
        .ok_or("STORAGE")?;
    let spec = json!({"mcpServers":{"mosshub-support":{"command":exe,"args":[MCP_FLAG]}}});
    Ok(vec![
        (".codex-plugin/plugin.json", MANIFEST.to_vec()),
        ("skills/mosshub-support/SKILL.md", SKILL.to_vec()),
        ("skills/mosshub-support/agents/openai.yaml", UI.to_vec()),
        (".mcp.json", spec.to_string().into_bytes()),
    ])
}

fn local_market(root: &Path, cli: &mut Run<'_>) -> Result<bool> {
    let listing = cli(&["plugin", "marketplace", "list", "--json"])?;
    let mut found = false;
    for item in listing["marketplaces"].as_array().ok_or("CODEX")? {
        if item["name"] != STORE {
            continue;
        }
        if !same_path(&item["root"], root) || found {
            return Err("CONFLICT");
        }
        found = true;
    }
    Ok(found)
}
fn installed(plugin: &Path, cli: &mut Run<'_>) -> Result<Option<bool>> {
    // Listing every configured marketplace can exceed the desktop CLI timeout.
    let listing = cli(&["plugin", "list", "--marketplace", STORE, "--json"])?;
    for item in listing["installed"].as_array().ok_or("CODEX")? {
        if item["pluginId"] == ID {
            if item["source"]["source"] != "local" || !same_path(&item["source"]["path"], plugin) {
                return Err("CONFLICT");
            }
            return Ok(Some(item["enabled"] == true));
        }
    }
    Ok(None)
}

pub fn configure(
    dir: &Path,
    exe: &Path,
    codex_home: &Path,
    mode: Mode,
    cli: &mut Run<'_>,
) -> Result<bool> {
    // The existing Codex plugin manager runs in CODEX_HOME. A fixed relative
    // source works even when the profile path contains spaces or non-ASCII text.
    let market = codex_home.join("mosshub-staff-local");
    let plugin = market.join(PLUGIN);
    if !dir.is_absolute() || !codex_home.is_absolute() {
        return Err("STORAGE");
    }
    if !market.exists() && mode == Mode::Status {
        return Ok(false);
    }
    let existing = local_market(&market, cli)?;
    let prior = installed(&plugin, cli)?;
    if mode == Mode::Disable {
        clear(dir);
        if prior.is_some() {
            cli(&["plugin", "remove", ID, "--json"])?;
            if installed(&plugin, cli)?.is_some() {
                return Err("VERIFY");
            }
        }
        if existing {
            cli(&["plugin", "marketplace", "remove", STORE, "--json"])?;
        }
        return Ok(false);
    }
    let files = assets(exe)?;
    let manifest: Value = serde_json::from_slice(MANIFEST).map_err(|_| "STORAGE")?;
    let cache: PathBuf = codex_home
        .join("plugins/cache")
        .join(STORE)
        .join("mosshub-support")
        .join(manifest["version"].as_str().ok_or("STORAGE")?);
    let cached = || {
        files
            .iter()
            .all(|(relative, data)| fs::read(cache.join(relative)).is_ok_and(|v| &v == data))
    };
    if existing && prior == Some(true) && cached() {
        return Ok(true);
    }
    if mode == Mode::Status {
        return Ok(false);
    }
    // Codex owns its configuration and plugin cache. Only the dedicated local
    // catalog is written here, with no user-supplied command or target.
    let index = market.join(".agents/plugins/marketplace.json");
    if index.exists() && !fs::read(&index).is_ok_and(|v| v == CATALOG) {
        return Err("CONFLICT");
    }
    for (relative, bytes) in &files {
        stage(
            codex_home,
            &format!("mosshub-staff-local/{PLUGIN}/{relative}"),
            bytes,
        )?;
    }
    stage(
        codex_home,
        "mosshub-staff-local/.agents/plugins/marketplace.json",
        CATALOG,
    )?;
    if !existing {
        let res = cli(&[
            "plugin",
            "marketplace",
            "add",
            "./mosshub-staff-local",
            "--json",
        ])?;
        if res["marketplaceName"] != STORE || !same_path(&res["installedRoot"], &market) {
            return Err("CONFLICT");
        }
    }
    let result = cli(&["plugin", "add", ID, "--json"]).and_then(|reply| {
        if reply["pluginId"] != ID || !cached() || installed(&plugin, cli)? != Some(true) {
            return Err("VERIFY");
        }
        Ok(true)
    });
    if result.is_err() && prior.is_none() {
        if matches!(installed(&plugin, cli), Ok(Some(_))) {
            let _ = cli(&["plugin", "remove", ID, "--json"]);
        }
        if !existing && local_market(&market, cli) == Ok(true) {
            let _ = cli(&["plugin", "marketplace", "remove", STORE, "--json"]);
        }
    }
    result
}
