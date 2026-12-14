use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::win32::{assign_child_to_job, JobObjectGuard};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct ResolvedRuntime {
    pub root: PathBuf,
    pub cli_path: PathBuf,
    pub node_path: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub mcp_stdio_path: Option<PathBuf>,
}

pub fn app_data_dir() -> PathBuf {
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        if !local_app_data.trim().is_empty() {
            return PathBuf::from(local_app_data).join("Hi0");
        }
    }
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join("AppData").join("Local").join("Hi0");
        }
    }
    env::temp_dir().join("Hi0")
}

pub fn log_dir() -> PathBuf {
    app_data_dir().join("logs")
}

pub fn webview_data_dir() -> PathBuf {
    let dir = app_data_dir().join("webview2");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn log_shell(message: &str) {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    let log_file = dir.join("hi0-shell.log");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

pub fn is_local_port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub fn pick_free_local_port() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    listener.local_addr().ok().map(|addr| addr.port())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubStatusProbe {
    pub needs_onboarding: bool,
}

pub fn is_first_run_uninitialized() -> bool {
    !app_data_dir().join("space.json").exists()
}

pub fn parse_hub_status_probe(
    body: &str,
    expected_version: &str,
    first_run_uninitialized: bool,
) -> Option<HubStatusProbe> {
    let json = serde_json::from_str::<serde_json::Value>(body.trim()).ok()?;
    if json.get("ok").and_then(|v| v.as_bool()) != Some(true) || json.get("control").is_none() {
        return None;
    }
    // Never reuse a stale Hub left over from a previous Hi0 version after an in-place upgrade
    match json.get("appVersion").and_then(|v| v.as_str()) {
        Some(ver) if ver == expected_version => {}
        _ => return None,
    }
    let mut needs_onboarding = first_run_uninitialized;
    if !needs_onboarding {
        if let Some(bootstrap) = json.get("bootstrap").and_then(|v| v.as_object()) {
            let ready = bootstrap.get("ready").and_then(|v| v.as_bool()).unwrap_or(true);
            if !ready {
                let phase = bootstrap
                    .get("phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(
                    phase.as_str(),
                    "need_container_cli" | "downloading" | "verifying" | "importing" | "error"
                ) {
                    needs_onboarding = true;
                }
            }
        }
    }
    Some(HubStatusProbe { needs_onboarding })
}

pub fn probe_hub_status(port: u16) -> Option<HubStatusProbe> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(900)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(900)));
    let req = format!(
        "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return None;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    if !response.starts_with("HTTP/1.1 200") && !response.starts_with("HTTP/1.0 200") {
        return None;
    }
    let (_, body) = response.split_once("\r\n\r\n")?;
    parse_hub_status_probe(
        body,
        env!("CARGO_PKG_VERSION"),
        is_first_run_uninitialized(),
    )
}

fn find_on_path(bin_name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_node_executable(bundled_runtime_dir: Option<&Path>) -> Option<PathBuf> {
    let node_bin = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = bundled_runtime_dir {
        candidates.push(dir.join(node_bin));
        candidates.push(dir.join("bin").join(node_bin));
    }
    if let Ok(env_node) = env::var("HI0_NODE_BIN") {
        let trimmed = env_node.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if cfg!(windows) {
        if let Ok(pf) = env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
        }
    }
    for cand in candidates {
        if cand.is_file() {
            return Some(cand);
        }
    }
    find_on_path(node_bin)
}

pub fn resolve_runtime_paths() -> Option<ResolvedRuntime> {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));

    // 1. Self-contained runtime next to Hi0.exe (`<install_dir>\runtime`)
    if let Some(ref dir) = exe_dir {
        let bundled_root = dir.join("runtime");
        let bundled_cli = bundled_root
            .join("packages")
            .join("wland-hub")
            .join("dist")
            .join("cli.js");
        if bundled_cli.is_file() {
            let node_path = resolve_node_executable(Some(&bundled_root))?;
            let static_dir = bundled_root.join("apps").join("space-console").join("dist");
            let mcp_stdio = bundled_root
                .join("packages")
                .join("mcp-server")
                .join("dist")
                .join("stdio.js");
            return Some(ResolvedRuntime {
                root: bundled_root,
                cli_path: bundled_cli,
                node_path,
                static_dir: static_dir.is_dir().then_some(static_dir),
                mcp_stdio_path: mcp_stdio.is_file().then_some(mcp_stdio),
            });
        }
    }

    // 2. Developer workspace via HI0_ROOT or parent walk-up
    let mut workspace_root: Option<PathBuf> = None;
    if let Ok(env_root) = env::var("HI0_ROOT") {
        let cand = PathBuf::from(env_root.trim());
        if cand
            .join("packages")
            .join("wland-hub")
            .join("dist")
            .join("cli.js")
            .is_file()
        {
            workspace_root = Some(cand);
        }
    }

    if workspace_root.is_none() {
        let mut cur = exe_dir.or_else(|| env::current_dir().ok());
        for _ in 0..8 {
            let Some(ref dir) = cur else { break };
            if dir
                .join("packages")
                .join("wland-hub")
                .join("dist")
                .join("cli.js")
                .is_file()
            {
                workspace_root = Some(dir.clone());
                break;
            }
            cur = dir.parent().map(|p| p.to_path_buf());
        }
    }

    let root = workspace_root?;
    let node_path = resolve_node_executable(None)?;
    let cli_path = root
        .join("packages")
        .join("wland-hub")
        .join("dist")
        .join("cli.js");
    let static_dir = root.join("apps").join("space-console").join("dist");
    let mcp_stdio = root
        .join("packages")
        .join("mcp-server")
        .join("dist")
        .join("stdio.js");

    Some(ResolvedRuntime {
        root,
        cli_path,
        node_path,
        static_dir: static_dir.is_dir().then_some(static_dir),
        mcp_stdio_path: mcp_stdio.is_file().then_some(mcp_stdio),
    })
}

pub fn spawn_hub_process(
    runtime: &ResolvedRuntime,
    hub_port: u16,
    job: &Option<JobObjectGuard>,
) -> std::io::Result<Child> {
    let logs = log_dir();
    let _ = fs::create_dir_all(&logs);
    let hub_log_path = logs.join("hi0-hub.log");

    let mut cmd = Command::new(&runtime.node_path);
    cmd.current_dir(&runtime.root)
        .arg(&runtime.cli_path)
        .env("HI0_HUB_PORT", hub_port.to_string())
        .env("HI0_PARENT_STDIN_WATCH", "1")
        .env("HI0_APP_VERSION", env!("CARGO_PKG_VERSION"))
        .env("HI0_SHELL_PID", std::process::id().to_string())
        .stdin(Stdio::piped());

    // Expose installed app directory (containing Hi0.exe + runtime/) to enable Windows in-app self-update
    if let Ok(exe_path) = env::current_exe() {
        if let Some(install_dir) = exe_path.parent() {
            if install_dir.join("runtime").is_dir() {
                cmd.env("HI0_APP_BUNDLE_PATH", install_dir);
            }
        }
    }

    if let Some(ref static_dir) = runtime.static_dir {
        cmd.env("HI0_CONSOLE_DIST", static_dir);
    }
    if let Some(ref mcp_stdio) = runtime.mcp_stdio_path {
        cmd.env("HI0_MCP_STDIO_PATH", mcp_stdio);
    }

    if let Ok(stdout_file) = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&hub_log_path)
    {
        if let Ok(stderr_file) = stdout_file.try_clone() {
            cmd.stdout(Stdio::from(stdout_file));
            cmd.stderr(Stdio::from(stderr_file));
        }
    }

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn()?;
    assign_child_to_job(job, &child);
    log_shell(&format!(
        "started hi0-hub pid={} port={hub_port}",
        child.id()
    ));
    Ok(child)
}

pub fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

pub fn open_logs_folder() {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    #[cfg(windows)]
    {
        let _ = Command::new("explorer.exe").arg(&dir).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(&dir).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(&dir).spawn();
    }
}
