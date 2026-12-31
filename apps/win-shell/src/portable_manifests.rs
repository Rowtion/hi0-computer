use std::env;
use std::fs;
use std::path::Path;

use serde_json::Value;

pub const WINDOWS_PORTABLE_MARKER_FILE: &str = "hi0-portable.marker";

enum ManifestTarget {
    McpServerHi0,
    ClaudeDesktopWin32,
}

struct BundledManifestSpec {
    relative_parts: &'static [&'static str],
    target: ManifestTarget,
}

const BUNDLED_PLUGIN_MANIFESTS: &[BundledManifestSpec] = &[
    BundledManifestSpec {
        relative_parts: &["runtime", "plugins", "antigravity", "mcp.json"],
        target: ManifestTarget::McpServerHi0,
    },
    BundledManifestSpec {
        relative_parts: &["runtime", "plugins", "codex", ".mcp.json"],
        target: ManifestTarget::McpServerHi0,
    },
    BundledManifestSpec {
        relative_parts: &["runtime", "plugins", "claude-desktop", "manifest.json"],
        target: ManifestTarget::ClaudeDesktopWin32,
    },
];

fn resolve_target_object<'a>(
    doc: &'a mut Value,
    target: &ManifestTarget,
) -> Option<&'a mut serde_json::Map<String, Value>> {
    match target {
        ManifestTarget::McpServerHi0 => doc.get_mut("mcpServers")?.get_mut("hi0")?.as_object_mut(),
        ManifestTarget::ClaudeDesktopWin32 => doc
            .get_mut("server")?
            .get_mut("mcp_config")?
            .get_mut("platform_overrides")?
            .get_mut("win32")?
            .as_object_mut(),
    }
}

fn update_manifest_file(
    manifest_path: &Path,
    target: &ManifestTarget,
    expected_node: &str,
    expected_stdio: &str,
) -> Result<bool, String> {
    if !manifest_path.is_file() {
        return Ok(false);
    }

    let raw = fs::read_to_string(manifest_path).map_err(|err| {
        format!(
            "portable plugin manifest read failed ({}): {err}",
            manifest_path.display()
        )
    })?;
    let json_text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);

    let mut doc: Value = serde_json::from_str(json_text).map_err(|err| {
        format!(
            "portable plugin manifest parse failed ({}): {err}",
            manifest_path.display()
        )
    })?;

    let target_obj = resolve_target_object(&mut doc, target).ok_or_else(|| {
        format!(
            "portable plugin manifest missing expected target object ({})",
            manifest_path.display()
        )
    })?;

    let mut changed = false;

    let command_matches = target_obj
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|val| val == expected_node);
    if !command_matches {
        target_obj.insert(
            "command".to_string(),
            Value::String(expected_node.to_string()),
        );
        changed = true;
    }

    let args = target_obj
        .get_mut("args")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| {
            format!(
                "portable plugin manifest missing args array ({})",
                manifest_path.display()
            )
        })?;
    if args.is_empty() {
        args.push(Value::String(expected_stdio.to_string()));
        changed = true;
    } else if args[0].as_str() != Some(expected_stdio) {
        args[0] = Value::String(expected_stdio.to_string());
        changed = true;
    }

    if !changed {
        return Ok(false);
    }

    let mut serialized = serde_json::to_string_pretty(&doc).map_err(|err| {
        format!(
            "portable plugin manifest serialize failed ({}): {err}",
            manifest_path.display()
        )
    })?;
    serialized.push('\n');

    fs::write(manifest_path, serialized).map_err(|err| {
        format!(
            "portable plugin manifest write failed ({}): {err}",
            manifest_path.display()
        )
    })?;

    Ok(true)
}

/// Synchronizes bundled MCP plugin manifests to `install_dir` when running from a portable
/// Windows layout (`hi0-portable.marker` present next to `Hi0.exe`).
///
/// Never blocks startup: any read, parse, or write error (such as read-only portable media
/// or a locked file) is returned as a warning string so the caller can log it and continue.
pub fn sync_portable_plugin_manifests(install_dir: &Path) -> Vec<String> {
    if !install_dir.join(WINDOWS_PORTABLE_MARKER_FILE).is_file() {
        return Vec::new();
    }

    let expected_node_path = install_dir.join("runtime").join("node.exe");
    let expected_stdio_path = install_dir
        .join("runtime")
        .join("packages")
        .join("mcp-server")
        .join("dist")
        .join("stdio.js");

    let expected_node = expected_node_path.to_string_lossy();
    let expected_stdio = expected_stdio_path.to_string_lossy();

    let mut warnings = Vec::new();
    for spec in BUNDLED_PLUGIN_MANIFESTS {
        let mut manifest_path = install_dir.to_path_buf();
        for part in spec.relative_parts {
            manifest_path.push(part);
        }
        if let Err(warning) = update_manifest_file(
            &manifest_path,
            &spec.target,
            &expected_node,
            &expected_stdio,
        ) {
            warnings.push(warning);
        }
    }

    warnings
}

/// Synchronizes portable plugin manifests if `runtime_root` is the bundled `<exe_dir>\runtime`
/// directory next to the currently running `Hi0.exe`.
pub fn sync_portable_plugin_manifests_for_runtime(runtime_root: &Path) -> Vec<String> {
    let Some(exe_dir) = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
    else {
        return Vec::new();
    };
    if runtime_root != exe_dir.join("runtime") {
        return Vec::new();
    }
    sync_portable_plugin_manifests(&exe_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn unique_test_dir(prefix: &str) -> PathBuf {
        let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir =
            env::temp_dir().join(format!("hi0-{prefix}-{}-{nanos}-{seq}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn seed_manifests(install_dir: &Path, with_marker: bool) {
        if with_marker {
            fs::write(install_dir.join(WINDOWS_PORTABLE_MARKER_FILE), b"portable").unwrap();
        }
        let antigravity_dir = install_dir
            .join("runtime")
            .join("plugins")
            .join("antigravity");
        let codex_dir = install_dir.join("runtime").join("plugins").join("codex");
        let claude_dir = install_dir
            .join("runtime")
            .join("plugins")
            .join("claude-desktop");
        fs::create_dir_all(&antigravity_dir).unwrap();
        fs::create_dir_all(&codex_dir).unwrap();
        fs::create_dir_all(&claude_dir).unwrap();

        fs::write(
            antigravity_dir.join("mcp.json"),
            r#"{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "hi0": {
      "command": "C:\\Program Files\\Hi0\\runtime\\node.exe",
      "args": [
        "C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js"
      ],
      "env": {
        "HI0_HUB_URL": "http://127.0.0.1:1108",
        "HI0_USER": "antigravity"
      }
    }
  }
}
"#,
        )
        .unwrap();

        fs::write(
            codex_dir.join(".mcp.json"),
            r#"{
  "mcpServers": {
    "hi0": {
      "command": "C:\\Program Files\\Hi0\\runtime\\node.exe",
      "args": [
        "C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js"
      ],
      "env": {
        "HI0_HUB_URL": "http://127.0.0.1:1108",
        "HI0_USER": "codex"
      },
      "startup_timeout_sec": 30,
      "tool_timeout_sec": 300
    }
  }
}
"#,
        )
        .unwrap();

        fs::write(
            claude_dir.join("manifest.json"),
            r#"{
  "manifest_version": "0.3",
  "name": "hi0-computer",
  "server": {
    "type": "node",
    "mcp_config": {
      "command": "/Applications/Hi0.app/Contents/Resources/runtime/node",
      "args": [
        "/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js"
      ],
      "env": {
        "HI0_HUB_URL": "http://127.0.0.1:1108",
        "HI0_USER": "claude-desktop"
      },
      "platform_overrides": {
        "win32": {
          "command": "C:\\Program Files\\Hi0\\runtime\\node.exe",
          "args": [
            "C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js"
          ]
        }
      }
    }
  }
}
"#,
        )
        .unwrap();
    }

    fn read_json(path: &Path) -> Value {
        let raw = fs::read_to_string(path).expect("read manifest json");
        serde_json::from_str(&raw).expect("parse manifest json")
    }

    fn assert_manifests_point_to(install_dir: &Path) {
        let expected_node = install_dir
            .join("runtime")
            .join("node.exe")
            .to_string_lossy()
            .into_owned();
        let expected_stdio = install_dir
            .join("runtime")
            .join("packages")
            .join("mcp-server")
            .join("dist")
            .join("stdio.js")
            .to_string_lossy()
            .into_owned();

        let antigravity = read_json(
            &install_dir
                .join("runtime")
                .join("plugins")
                .join("antigravity")
                .join("mcp.json"),
        );
        assert_eq!(antigravity["mcpServers"]["hi0"]["command"], expected_node);
        assert_eq!(antigravity["mcpServers"]["hi0"]["args"][0], expected_stdio);
        assert_eq!(
            antigravity["mcpServers"]["hi0"]["env"]["HI0_USER"],
            "antigravity"
        );
        assert_eq!(
            antigravity["$schema"],
            "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
        );

        let codex = read_json(
            &install_dir
                .join("runtime")
                .join("plugins")
                .join("codex")
                .join(".mcp.json"),
        );
        assert_eq!(codex["mcpServers"]["hi0"]["command"], expected_node);
        assert_eq!(codex["mcpServers"]["hi0"]["args"][0], expected_stdio);
        assert_eq!(codex["mcpServers"]["hi0"]["env"]["HI0_USER"], "codex");
        assert_eq!(codex["mcpServers"]["hi0"]["startup_timeout_sec"], 30);
        assert_eq!(codex["mcpServers"]["hi0"]["tool_timeout_sec"], 300);

        let claude = read_json(
            &install_dir
                .join("runtime")
                .join("plugins")
                .join("claude-desktop")
                .join("manifest.json"),
        );
        assert_eq!(
            claude["server"]["mcp_config"]["platform_overrides"]["win32"]["command"],
            expected_node
        );
        assert_eq!(
            claude["server"]["mcp_config"]["platform_overrides"]["win32"]["args"][0],
            expected_stdio
        );
        // macOS defaults and env must remain untouched
        assert_eq!(
            claude["server"]["mcp_config"]["command"],
            "/Applications/Hi0.app/Contents/Resources/runtime/node"
        );
        assert_eq!(
            claude["server"]["mcp_config"]["args"][0],
            "/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js"
        );
        assert_eq!(
            claude["server"]["mcp_config"]["env"]["HI0_USER"],
            "claude-desktop"
        );
    }

    #[test]
    fn rewrites_initial_manifests_and_handles_relocation() {
        let dir1 = unique_test_dir("portable-manifest-initial");
        seed_manifests(&dir1, true);

        let warnings = sync_portable_plugin_manifests(&dir1);
        assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");
        assert_manifests_point_to(&dir1);

        // Relocate the already-rewritten portable directory to a second location
        let dir2 = unique_test_dir("portable-manifest-relocated");
        fs::remove_dir_all(&dir2).unwrap();
        fs::rename(&dir1, &dir2).expect("relocate portable dir");

        let warnings_after_move = sync_portable_plugin_manifests(&dir2);
        assert!(
            warnings_after_move.is_empty(),
            "unexpected warnings after move: {warnings_after_move:?}"
        );
        assert_manifests_point_to(&dir2);

        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn noop_when_manifest_paths_already_match() {
        let dir = unique_test_dir("portable-manifest-noop");
        seed_manifests(&dir, true);

        let warnings = sync_portable_plugin_manifests(&dir);
        assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");

        let manifest_paths = [
            dir.join("runtime")
                .join("plugins")
                .join("antigravity")
                .join("mcp.json"),
            dir.join("runtime")
                .join("plugins")
                .join("codex")
                .join(".mcp.json"),
            dir.join("runtime")
                .join("plugins")
                .join("claude-desktop")
                .join("manifest.json"),
        ];
        let snapshots: Vec<String> = manifest_paths
            .iter()
            .map(|p| fs::read_to_string(p).unwrap())
            .collect();

        // Mark all synced manifests read-only: a true no-op must not attempt to write them.
        let original_perms: Vec<fs::Permissions> = manifest_paths
            .iter()
            .map(|path| fs::metadata(path).unwrap().permissions())
            .collect();
        for (path, orig) in manifest_paths.iter().zip(original_perms.iter()) {
            let mut perms = orig.clone();
            perms.set_readonly(true);
            fs::set_permissions(path, perms).unwrap();
        }

        let second_warnings = sync_portable_plugin_manifests(&dir);
        assert!(
            second_warnings.is_empty(),
            "expected no-op on already-synced manifests, got warnings: {second_warnings:?}"
        );

        for ((path, before), orig) in manifest_paths
            .iter()
            .zip(snapshots.iter())
            .zip(original_perms)
        {
            let after = fs::read_to_string(path).unwrap();
            assert_eq!(&after, before);
            fs::set_permissions(path, orig).unwrap();
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_when_portable_marker_is_absent() {
        let dir = unique_test_dir("portable-manifest-no-marker");
        seed_manifests(&dir, false);

        let warnings = sync_portable_plugin_manifests(&dir);
        assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");

        let antigravity = read_json(
            &dir.join("runtime")
                .join("plugins")
                .join("antigravity")
                .join("mcp.json"),
        );
        assert_eq!(
            antigravity["mcpServers"]["hi0"]["command"],
            r"C:\Program Files\Hi0\runtime\node.exe"
        );

        let codex = read_json(
            &dir.join("runtime")
                .join("plugins")
                .join("codex")
                .join(".mcp.json"),
        );
        assert_eq!(
            codex["mcpServers"]["hi0"]["command"],
            r"C:\Program Files\Hi0\runtime\node.exe"
        );

        let claude = read_json(
            &dir.join("runtime")
                .join("plugins")
                .join("claude-desktop")
                .join("manifest.json"),
        );
        assert_eq!(
            claude["server"]["mcp_config"]["platform_overrides"]["win32"]["command"],
            r"C:\Program Files\Hi0\runtime\node.exe"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn continues_and_returns_warning_on_readonly_manifest() {
        let dir = unique_test_dir("portable-manifest-readonly-error");
        seed_manifests(&dir, true);

        let antigravity_path = dir
            .join("runtime")
            .join("plugins")
            .join("antigravity")
            .join("mcp.json");
        let original_perms = fs::metadata(&antigravity_path).unwrap().permissions();
        let mut readonly_perms = original_perms.clone();
        readonly_perms.set_readonly(true);
        fs::set_permissions(&antigravity_path, readonly_perms).unwrap();

        let warnings = sync_portable_plugin_manifests(&dir);
        assert_eq!(
            warnings.len(),
            1,
            "expected one warning for read-only manifest, got: {warnings:?}"
        );
        assert!(
            warnings[0].contains("portable plugin manifest write failed"),
            "unexpected warning text: {}",
            warnings[0]
        );

        // Other manifests must still have been rewritten despite the read-only failure.
        let expected_node = dir
            .join("runtime")
            .join("node.exe")
            .to_string_lossy()
            .into_owned();
        let codex = read_json(
            &dir.join("runtime")
                .join("plugins")
                .join("codex")
                .join(".mcp.json"),
        );
        assert_eq!(codex["mcpServers"]["hi0"]["command"], expected_node);

        let claude = read_json(
            &dir.join("runtime")
                .join("plugins")
                .join("claude-desktop")
                .join("manifest.json"),
        );
        assert_eq!(
            claude["server"]["mcp_config"]["platform_overrides"]["win32"]["command"],
            expected_node
        );

        fs::set_permissions(&antigravity_path, original_perms).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
}
