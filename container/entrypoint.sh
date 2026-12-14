#!/bin/sh
set -eu

DISPLAY_PORT="${HI0_DISPLAY_PORT:-48080}"
LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}"
export HI0_DISPLAY_PORT="$DISPLAY_PORT"
export HI0_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_GUEST_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_LAUNCHER_URL="http://127.0.0.1:${LAUNCHER_PORT}"

# WSL2 mode: mount ONLY explicitly authorized Windows host directories via drvfs
# (automount and interop are disabled in /etc/wsl.conf so unmounted drives stay invisible).
if [ "${HI0_WSL_MODE:-0}" = "1" ]; then
  if [ -n "${HI0_SHM_SIZE:-}" ] && [ -d /dev/shm ]; then
    mount -o "remount,size=${HI0_SHM_SIZE}" /dev/shm >/dev/null 2>&1 || true
  fi
  if [ -n "${HI0_MOUNT_WORKSPACE_B64:-}" ] || [ -n "${HI0_MOUNT_WORKSPACE_WIN:-}" ]; then
    mkdir -p /workspace
    python3 - "${HI0_MOUNT_WORKSPACE_B64:-}" "${HI0_MOUNT_WORKSPACE_WIN:-}" <<'PY'
import base64, subprocess, sys

ws_b64, ws_raw = sys.argv[1], sys.argv[2]
ws_path = ""
if ws_b64:
    try:
        ws_path = base64.b64decode(ws_b64).decode("utf-8").strip()
    except Exception:
        ws_path = ""
if not ws_path:
    ws_path = ws_raw.strip()
if ws_path:
    subprocess.run(["umount", "/workspace"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    res = subprocess.run(
        ["mount", "-t", "drvfs", ws_path, "/workspace", "-o", "metadata,uid=1000,gid=2000,umask=002"]
    )
    if res.returncode != 0:
        fallback = subprocess.run(
            ["mount", "-t", "drvfs", ws_path, "/workspace", "-o", "uid=1000,gid=2000,umask=002"]
        )
        if fallback.returncode != 0:
            sys.exit(fallback.returncode)
PY
  fi
  if [ -n "${HI0_MOUNT_PROJECTS_B64:-}" ]; then
    mkdir -p /projects
    python3 - "$HI0_MOUNT_PROJECTS_B64" <<'PY' || true
import base64, json, os, re, subprocess, sys

raw = base64.b64decode(sys.argv[1]).decode("utf-8")
items = json.loads(raw)
if isinstance(items, list):
    for item in items:
        if not isinstance(item, dict):
            continue
        win_path = str(item.get("winPath") or "").strip()
        mount_name = str(item.get("mountName") or "").strip()
        read_only = bool(item.get("readOnly"))
        if not win_path or not mount_name or not re.match(r"^[A-Za-z0-9._-]+$", mount_name):
            continue
        target = os.path.join("/projects", mount_name)
        os.makedirs(target, exist_ok=True)
        subprocess.run(["umount", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        opts = "metadata,uid=1000,gid=2000,umask=002" + (",ro" if read_only else "")
        res = subprocess.run(["mount", "-t", "drvfs", win_path, target, "-o", opts])
        if res.returncode != 0:
            fallback_opts = "uid=1000,gid=2000,umask=002" + (",ro" if read_only else "")
            subprocess.run(["mount", "-t", "drvfs", win_path, target, "-o", fallback_opts])
PY
  fi
fi

mkdir -p /run/hi0-gui /run/hi0-docker /host /var/lib/hi0-browser-profile /opt/hi0-apps /workspace/input /workspace/downloads /workspace/out
chown root:hi0ws /run/hi0-docker && chmod 0750 /run/hi0-docker || true
chown guiuser:hi0ws /host && chmod 0755 /host || true
mkdir -p \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/debs \
  /opt/hi0-apps/user/npm-global/bin \
  /opt/hi0-apps/user/pnpm \
  /opt/hi0-apps/user/pipx \
  /opt/hi0-apps/user/python/bin \
  /opt/hi0-apps/user/py-tools/bin \
  /opt/hi0-apps/user/R/library \
  /opt/hi0-apps/user/uv/tools \
  /opt/hi0-apps/user/uv/cache \
  /opt/hi0-apps/user/bun/bin \
  /opt/hi0-apps/user/cargo/bin \
  /opt/hi0-apps/user/rustup \
  /opt/hi0-apps/user/go/bin \
  /opt/hi0-apps/user/go/pkg/mod \
  /opt/hi0-apps/user/mise/shims \
  /opt/hi0-apps/user/mise/cache \
  /opt/hi0-apps/user/dotfiles/gh \
  /opt/hi0-apps/user/dotfiles/ssh \
  /opt/hi0-apps/user/dotfiles/kube \
  /opt/hi0-apps/user/dotfiles/aws \
  /opt/hi0-apps/user/gui-dotfiles/ssh \
  /opt/hi0-apps/user/agents/claude \
  /opt/hi0-apps/user/agents/codex \
  /opt/hi0-apps/user/agents/openclaw \
  /opt/hi0-apps/user/agents/opencode \
  /opt/hi0-apps/user/agents/antigravity
touch /opt/hi0-apps/user/dotfiles/gitconfig /opt/hi0-apps/user/dotfiles/npmrc /opt/hi0-apps/user/dotfiles/bash_history
touch /opt/hi0-apps/user/gui-dotfiles/gitconfig /opt/hi0-apps/user/gui-dotfiles/npmrc
# Non-recursive ownership on skeleton dirs every boot (fast even with 100k+ files in cargo/go/pnpm caches).
# Only run full recursive migration once per volume version stamp, plus always keep small dotfiles dir aligned.
HI0_USER_PERMS_STAMP="/opt/hi0-apps/user/.hi0-perms-v2"
chown guiuser:hi0ws \
  /run/hi0-gui \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/debs \
  /opt/hi0-apps/user/npm-global \
  /opt/hi0-apps/user/npm-global/bin \
  /opt/hi0-apps/user/pnpm \
  /opt/hi0-apps/user/pipx \
  /opt/hi0-apps/user/python \
  /opt/hi0-apps/user/python/bin \
  /opt/hi0-apps/user/R \
  /opt/hi0-apps/user/R/library \
  /opt/hi0-apps/user/uv \
  /opt/hi0-apps/user/uv/tools \
  /opt/hi0-apps/user/uv/cache \
  /opt/hi0-apps/user/bun \
  /opt/hi0-apps/user/bun/bin \
  /opt/hi0-apps/user/cargo \
  /opt/hi0-apps/user/cargo/bin \
  /opt/hi0-apps/user/rustup \
  /opt/hi0-apps/user/go \
  /opt/hi0-apps/user/go/bin \
  /opt/hi0-apps/user/go/pkg \
  /opt/hi0-apps/user/go/pkg/mod \
  /opt/hi0-apps/user/mise \
  /opt/hi0-apps/user/mise/shims \
  /opt/hi0-apps/user/mise/cache \
  /opt/hi0-apps/user/agents \
  /opt/hi0-apps/user/agents/claude \
  /opt/hi0-apps/user/agents/codex \
  /opt/hi0-apps/user/agents/openclaw \
  /opt/hi0-apps/user/agents/opencode \
  /opt/hi0-apps/user/agents/antigravity || true
chown -R guiuser:hi0ws /opt/hi0-apps/user/dotfiles || true
if [ ! -f "$HI0_USER_PERMS_STAMP" ]; then
  chown -R guiuser:hi0ws /opt/hi0-apps/user /opt/hi0-apps/opt || true
  printf 'v2\n' > "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
  chown guiuser:hi0ws "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
fi
# Re-link persisted static tarball apps from /opt/hi0-apps/opt/<appId> -> /opt/<appId>
for opt_dir in /opt/hi0-apps/opt/*; do
  if [ -d "$opt_dir" ]; then
    opt_name="$(basename "$opt_dir")"
    if [ ! -e "/opt/$opt_name" ] || [ -L "/opt/$opt_name" ]; then
      ln -sfn "$opt_dir" "/opt/$opt_name"
    fi
  fi
done
chmod 0700 /run/hi0-gui /opt/hi0-apps/user/agents
# Shared developer caches & shelluser dotfiles (non-PATH directories shared across guiuser & shelluser via hi0ws)
chmod 2775 /opt/hi0-apps/user/icons /opt/hi0-apps/user/pipx /opt/hi0-apps/user/R /opt/hi0-apps/user/R/library /opt/hi0-apps/user/uv /opt/hi0-apps/user/uv/tools /opt/hi0-apps/user/uv/cache /opt/hi0-apps/user/go/pkg /opt/hi0-apps/user/go/pkg/mod /opt/hi0-apps/user/mise/cache /opt/hi0-apps/user/dotfiles /opt/hi0-apps/user/dotfiles/gh /opt/hi0-apps/user/dotfiles/kube /opt/hi0-apps/user/dotfiles/aws || true
# Security isolation (P0-4/P0-5): keep /opt/hi0-apps, /opt/hi0-apps/user, cached .debs, .desktop applications,
# user apps, rustup toolchains, and ALL guiuser PATH directories (plus their parent directories) strictly owned by
# guiuser:root 0755 (note: guiuser has primary gid hi0ws=2000, no 'guiuser' group exists in /etc/group) and strip
# group/world write bits on binaries, app bundles, .desktop entries, and toolchains.
GUI_PROTECTED_PATH_DIRS="/opt/hi0-apps /opt/hi0-apps/user /opt/hi0-apps/user/apps /opt/hi0-apps/user/applications /opt/hi0-apps/user/rustup /opt/hi0-apps/user/bin /opt/hi0-apps/user/debs /opt/hi0-apps/user/python /opt/hi0-apps/user/python/bin /opt/hi0-apps/user/py-tools /opt/hi0-apps/user/py-tools/bin /opt/hi0-apps/user/npm-global /opt/hi0-apps/user/npm-global/bin /opt/hi0-apps/user/pnpm /opt/hi0-apps/user/bun /opt/hi0-apps/user/bun/bin /opt/hi0-apps/user/cargo /opt/hi0-apps/user/cargo/bin /opt/hi0-apps/user/go /opt/hi0-apps/user/go/bin /opt/hi0-apps/user/mise /opt/hi0-apps/user/mise/shims"
chown guiuser:root $GUI_PROTECTED_PATH_DIRS || true
chown -R guiuser:root /opt/hi0-apps/user/applications /opt/hi0-apps/user/apps || true
chmod 0755 $GUI_PROTECTED_PATH_DIRS || true
chmod -R go-w /opt/hi0-apps/user/apps /opt/hi0-apps/user/applications /opt/hi0-apps/user/rustup /opt/hi0-apps/user/bin /opt/hi0-apps/user/debs /opt/hi0-apps/user/python/bin /opt/hi0-apps/user/py-tools/bin /opt/hi0-apps/user/npm-global/bin /opt/hi0-apps/user/pnpm /opt/hi0-apps/user/bun/bin /opt/hi0-apps/user/cargo/bin /opt/hi0-apps/user/go/bin /opt/hi0-apps/user/mise/shims 2>/dev/null || true
# Isolate guiuser's .gitconfig, .npmrc, and .ssh from shelluser writes (blocks git/npm/ssh hook escalation)
chown -R guiuser:root /opt/hi0-apps/user/gui-dotfiles || true
chmod -R go-rwx /opt/hi0-apps/user/gui-dotfiles 2>/dev/null || true
chmod 0700 /opt/hi0-apps/user/gui-dotfiles /opt/hi0-apps/user/gui-dotfiles/ssh || true
chmod 0600 /opt/hi0-apps/user/gui-dotfiles/gitconfig /opt/hi0-apps/user/gui-dotfiles/npmrc || true
chmod 2770 /opt/hi0-apps/user/dotfiles/ssh || true
chmod 0664 /opt/hi0-apps/user/dotfiles/gitconfig /opt/hi0-apps/user/dotfiles/npmrc /opt/hi0-apps/user/dotfiles/bash_history || true

# Persist downloads, user .desktop apps/icons & in-container Agent configs across container resets
link_persist_dir() {
  src="$1"
  dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ]; then
    ln -sfn "$src" "$dst"
  elif [ -d "$dst" ]; then
    if [ -z "$(ls -A "$dst" 2>/dev/null || true)" ]; then
      rmdir "$dst" 2>/dev/null || true
      ln -s "$src" "$dst"
    fi
  elif [ ! -e "$dst" ]; then
    ln -s "$src" "$dst"
  fi
}
link_persist_file() {
  src="$1"
  dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ] || [ ! -e "$dst" ]; then
    ln -sfn "$src" "$dst"
  elif [ -f "$dst" ] && [ ! -s "$dst" ]; then
    rm -f "$dst"
    ln -sfn "$src" "$dst"
  fi
}
link_persist_dir /workspace/downloads /home/guiuser/Downloads
link_persist_dir /opt/hi0-apps/user/applications /home/guiuser/.local/share/applications
link_persist_dir /opt/hi0-apps/user/icons /home/guiuser/.local/share/icons
link_persist_dir /opt/hi0-apps/user/agents/claude /home/guiuser/.claude
link_persist_dir /opt/hi0-apps/user/agents/codex /home/guiuser/.codex
link_persist_dir /opt/hi0-apps/user/agents/openclaw /home/guiuser/.openclaw
link_persist_dir /opt/hi0-apps/user/agents/opencode /home/guiuser/.config/opencode
link_persist_dir /opt/hi0-apps/user/agents/antigravity /home/guiuser/.config/Antigravity

# Second-OS developer dotfiles: isolate guiuser's .ssh/.gitconfig/.npmrc from shelluser writes
for dev_home in /home/guiuser /home/shelluser; do
  link_persist_dir /opt/hi0-apps/user/dotfiles/gh "$dev_home/.config/gh"
  link_persist_dir /opt/hi0-apps/user/dotfiles/kube "$dev_home/.kube"
  link_persist_dir /opt/hi0-apps/user/dotfiles/aws "$dev_home/.aws"
done
link_persist_dir /opt/hi0-apps/user/gui-dotfiles/ssh /home/guiuser/.ssh
link_persist_file /opt/hi0-apps/user/gui-dotfiles/gitconfig /home/guiuser/.gitconfig
link_persist_file /opt/hi0-apps/user/gui-dotfiles/npmrc /home/guiuser/.npmrc
link_persist_dir /opt/hi0-apps/user/dotfiles/ssh /home/shelluser/.ssh
link_persist_file /opt/hi0-apps/user/dotfiles/gitconfig /home/shelluser/.gitconfig
link_persist_file /opt/hi0-apps/user/dotfiles/npmrc /home/shelluser/.npmrc
chown -h guiuser:hi0ws /home/guiuser/Downloads /home/guiuser/.local/share/icons /home/guiuser/.claude /home/guiuser/.codex /home/guiuser/.openclaw /home/guiuser/.config/opencode /home/guiuser/.config/Antigravity /home/guiuser/.config/gh /home/guiuser/.kube /home/guiuser/.aws 2>/dev/null || true
chown -h guiuser:root /home/guiuser/.local/share/applications /home/guiuser/.ssh /home/guiuser/.gitconfig /home/guiuser/.npmrc 2>/dev/null || true
chown -h shelluser:hi0ws /home/shelluser/.config/gh /home/shelluser/.ssh /home/shelluser/.kube /home/shelluser/.aws /home/shelluser/.gitconfig /home/shelluser/.npmrc 2>/dev/null || true
if [ -d /home/shelluser/.config ]; then
  chown -R shelluser:hi0ws /home/shelluser/.config 2>/dev/null || true
fi
mkdir -p /home/guiuser/.local/bin
chown -R guiuser:root /home/guiuser/.local || true
chmod -R go-w /home/guiuser/.local 2>/dev/null || true
chmod 0755 /home/guiuser/.local /home/guiuser/.local/bin || true

mkdir -p /etc/chromium/policies/managed
cat > /etc/chromium/policies/managed/hi0-policy.json <<'EOF'
{
  "PasswordManagerEnabled": false,
  "AutofillCreditCardEnabled": false,
  "AutofillAddressEnabled": false,
  "OfferTranslateEnabled": false,
  "PromotionalTabsEnabled": false,
  "PasswordLeakDetectionEnabled": false
}
EOF
chmod 644 /etc/chromium/policies/managed/hi0-policy.json

if [ -x /usr/local/bin/git-credential-hi0 ]; then
  git config --system credential.helper /usr/local/bin/git-credential-hi0 >/dev/null 2>&1 || true
fi

if [ -d /home/guiuser/.config ]; then
  mkdir -p /home/guiuser/.config/gtk-3.0
  if [ ! -f /home/guiuser/.config/gtk-3.0/bookmarks ] || ! grep -qx 'file:///host Host Workspace' /home/guiuser/.config/gtk-3.0/bookmarks 2>/dev/null; then
    printf 'file:///host Host Workspace\n' >> /home/guiuser/.config/gtk-3.0/bookmarks
  fi
  chown -R guiuser:hi0ws /home/guiuser/.config || true
fi

# Align supplementary group with optional HI0_HOST_GID and mounted directory GIDs (never gid 0).
ensure_host_group() {
  gid="${1:-}"
  case "$gid" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ "$gid" -le 0 ]; then
    return 0
  fi
  grp="$(getent group "$gid" | cut -d: -f1 || true)"
  if [ -z "$grp" ]; then
    grp="hi0host_${gid}"
    groupadd --gid "$gid" "$grp" >/dev/null 2>&1 || grp="$(getent group "$gid" | cut -d: -f1 || true)"
  fi
  if [ -n "$grp" ]; then
    for u in guiuser shelluser; do
      if ! id -nG "$u" | tr ' ' '\n' | grep -qx "$grp"; then
        usermod -aG "$grp" "$u" >/dev/null 2>&1 || true
      fi
    done
  fi
}

can_rw_dir() {
  su -s /bin/sh "$1" -c "test -r '$2' && test -w '$2' && test -x '$2'" >/dev/null 2>&1
}

can_rx_dir() {
  su -s /bin/sh "$1" -c "test -r '$2' && test -x '$2'" >/dev/null 2>&1
}

ensure_host_group "${HI0_HOST_GID:-}"
for ws_dir in /workspace/downloads /workspace/out /workspace/input; do
  if [ -d "$ws_dir" ]; then
    ws_gid="$(stat -c '%g' "$ws_dir" 2>/dev/null || true)"
    ensure_host_group "$ws_gid"
  fi
done

# Non-invasive /workspace permissions alignment:
# On VirtioFS (apple/container), guiuser and shelluser already pass r/w checks without touching host modes.
# Only adjust the two writable output directories (non-recursively) if access is actually blocked.
for ws_dir in /workspace/downloads /workspace/out; do
  if [ -d "$ws_dir" ] && { ! can_rw_dir guiuser "$ws_dir" || ! can_rw_dir shelluser "$ws_dir"; }; then
    chmod g+rwx "$ws_dir" >/dev/null 2>&1 || true
    if ! can_rw_dir guiuser "$ws_dir" || ! can_rw_dir shelluser "$ws_dir"; then
      chgrp hi0ws "$ws_dir" >/dev/null 2>&1 || true
      chmod 0775 "$ws_dir" >/dev/null 2>&1 || true
    fi
    if { ! can_rw_dir guiuser "$ws_dir" || ! can_rw_dir shelluser "$ws_dir"; } && command -v setfacl >/dev/null 2>&1; then
      setfacl -m g:hi0ws:rwx "$ws_dir" >/dev/null 2>&1 || true
    fi
    if ! can_rw_dir guiuser "$ws_dir" || ! can_rw_dir shelluser "$ws_dir"; then
      chmod 0777 "$ws_dir" >/dev/null 2>&1 || true
    fi
  fi
done

if [ -d /workspace/input ] && { ! can_rx_dir guiuser /workspace/input || ! can_rx_dir shelluser /workspace/input; }; then
  chmod g+rx /workspace/input >/dev/null 2>&1 || true
  if ! can_rx_dir guiuser /workspace/input || ! can_rx_dir shelluser /workspace/input; then
    chgrp hi0ws /workspace/input >/dev/null 2>&1 || true
    chmod 0755 /workspace/input >/dev/null 2>&1 || true
  fi
fi

# Keep /dev/shm generous when possible; ignore read-only mount errors cleanly
if [ -d /dev/shm ]; then
  chmod 1777 /dev/shm || true
fi

# WSL2 DirectX 12 vGPU (/dev/dxg) & CUDA (/usr/lib/wsl/lib) auto-detection and configuration
HI0_GPU_MODE="${HI0_GPU:-auto}"
export HI0_GPU="$HI0_GPU_MODE"
if [ -d /usr/lib/wsl/lib ]; then
  if [ ! -f /etc/ld.so.conf.d/hi0-wsl-gpu.conf ] || ! grep -qx '/usr/lib/wsl/lib' /etc/ld.so.conf.d/hi0-wsl-gpu.conf 2>/dev/null; then
    printf '/usr/lib/wsl/lib\n' > /etc/ld.so.conf.d/hi0-wsl-gpu.conf
  fi
  ldconfig >/dev/null 2>&1 || true
fi
if [ -c /dev/dxg ]; then
  dxg_gid="$(stat -c '%g' /dev/dxg 2>/dev/null || true)"
  ensure_host_group "$dxg_gid"
fi
python3 - "$HI0_GPU_MODE" <<'PY' || true
import glob, json, os, subprocess, sys

mode = (sys.argv[1] or "auto").strip().lower()
has_dxg = os.path.exists("/dev/dxg")
wsl_lib = "/usr/lib/wsl/lib" if os.path.isdir("/usr/lib/wsl/lib") else None
has_d3d12_lib = bool(wsl_lib and os.path.isfile(os.path.join(wsl_lib, "libd3d12.so")))
has_cuda_lib = bool(
    wsl_lib
    and (
        os.path.isfile(os.path.join(wsl_lib, "libcuda.so"))
        or os.path.isfile(os.path.join(wsl_lib, "libcuda.so.1"))
    )
)
has_mesa_dri = bool(
    glob.glob("/usr/lib/*/dri/libdril_dri.so")
    or glob.glob("/usr/lib/*/dri/d3d12_dri.so")
    or glob.glob("/usr/lib/*/libgallium-*.so")
)
gui_can_access = False
if has_dxg:
    res = subprocess.run(
        ["su", "-s", "/bin/sh", "guiuser", "-c", "test -r /dev/dxg && test -w /dev/dxg"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    gui_can_access = res.returncode == 0

adapter = None
nvidia_smi = os.path.join(wsl_lib, "nvidia-smi") if wsl_lib else None
if has_dxg and nvidia_smi and os.path.isfile(nvidia_smi) and os.access(nvidia_smi, os.X_OK):
    try:
        smi = subprocess.run(
            [nvidia_smi, "--query-gpu=name", "--format=csv,noheader"],
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if smi.returncode == 0:
            first_line = next((ln.strip() for ln in smi.stdout.splitlines() if ln.strip()), "")
            if first_line:
                adapter = first_line[:120]
    except Exception:
        pass

available = has_dxg and has_d3d12_lib and has_mesa_dri and gui_can_access
reason = None
if mode in ("software", "off", "0", "false"):
    active = False
    backend = "software"
    reason = f"disabled by HI0_GPU={mode}"
elif available:
    active = True
    backend = "d3d12"
else:
    active = False
    backend = "software"
    if not has_dxg:
        reason = "no /dev/dxg device"
    elif not has_d3d12_lib:
        reason = "missing /usr/lib/wsl/lib/libd3d12.so"
    elif not has_mesa_dri:
        reason = "missing Mesa Gallium DRI driver"
    elif not gui_can_access:
        reason = "guiuser lacks read/write access to /dev/dxg"

payload = {
    "mode": mode,
    "available": available,
    "active": active,
    "backend": backend,
    "device": "/dev/dxg" if has_dxg else None,
    "wslLibDir": wsl_lib,
    "cudaAvailable": bool(has_dxg and has_cuda_lib and gui_can_access),
    "adapter": adapter,
    "reason": reason,
}
with open("/run/hi0-gui/gpu.json", "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2)
    f.write("\n")
PY
if [ -f /run/hi0-gui/gpu.json ]; then
  chown guiuser:hi0ws /run/hi0-gui/gpu.json || true
  chmod 0644 /run/hi0-gui/gpu.json || true
fi

# Apply egress LAN/metadata firewall as root before launching guest processes
if [ -x /usr/local/bin/hi0-firewall.sh ]; then
  /usr/local/bin/hi0-firewall.sh || true
fi

# Non-blocking background replay of missing persisted packages & local .debs from /workspace/.hi0/apps.json
if [ -f /workspace/.hi0/apps.json ] && [ -x /usr/local/sbin/hi0-install-app ]; then
  (
    missing_targets="$(python3 - <<'PY' 2>/dev/null || true
import json, os, re, subprocess
try:
    with open("/workspace/.hi0/apps.json", "r", encoding="utf-8") as f:
        data = json.load(f)
    for pkg in data.get("installedPackages") or []:
        if not isinstance(pkg, str) or not re.match(r"^[a-z0-9][a-z0-9+.-]{1,63}$", pkg):
            continue
        res = subprocess.run(
            ["dpkg-query", "-W", "-f=${Status}", pkg],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or "install ok installed" not in res.stdout:
            print(pkg)
    for deb in data.get("installedDebs") or []:
        if not isinstance(deb, str) or "/" in deb or not deb.endswith(".deb"):
            continue
        deb_path = os.path.join("/opt/hi0-apps/user/debs", deb)
        if not os.path.isfile(deb_path):
            continue
        info = subprocess.run(
            ["dpkg-deb", "-f", deb_path, "Package"],
            capture_output=True,
            text=True,
        )
        pkg_name = info.stdout.strip()
        if pkg_name:
            res = subprocess.run(
                ["dpkg-query", "-W", "-f=${Status}", pkg_name],
                capture_output=True,
                text=True,
            )
            if res.returncode == 0 and "install ok installed" in res.stdout:
                continue
        print(deb_path)
except Exception:
    pass
PY
)"
    for target in $missing_targets; do
      /usr/local/sbin/hi0-install-app "$target" || true
    done
  ) >/tmp/hi0-app-replay.log 2>&1 &
fi

# Non-blocking background replay of enabled on-demand Capability Packs from /opt/hi0-apps/capabilities.json
if [ -f /opt/hi0-apps/capabilities.json ] && [ -x /usr/local/sbin/hi0-capability ]; then
  (
    /usr/local/sbin/hi0-capability replay || true
  ) >/tmp/hi0-capability-replay.log 2>&1 &
fi

cat >/run/hi0-gui-session.sh <<'HI0_GUI_SESSION_EOF'
set -eu
umask 0022
export HOME=/home/guiuser
export PATH="/opt/hi0-apps/user/bin:/opt/hi0-apps/user/python/bin:/opt/hi0-apps/user/npm-global/bin:/opt/hi0-apps/user/pnpm:/opt/hi0-apps/user/bun/bin:/opt/hi0-apps/user/cargo/bin:/opt/hi0-apps/user/go/bin:/opt/hi0-apps/user/mise/shims:/home/guiuser/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/games"
export CARGO_HOME=/opt/hi0-apps/user/cargo
export RUSTUP_HOME=/opt/hi0-apps/user/rustup
export GOPATH=/opt/hi0-apps/user/go
export GOMODCACHE=/opt/hi0-apps/user/go/pkg/mod
export PNPM_HOME=/opt/hi0-apps/user/pnpm
export MISE_DATA_DIR=/opt/hi0-apps/user/mise
export XDG_CONFIG_HOME=/home/guiuser/.config
export XDG_RUNTIME_DIR=/run/hi0-gui
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=GNOME
export XDG_SESSION_DESKTOP=gnome
export DESKTOP_SESSION=gnome
export WAYLAND_DISPLAY=wayland-0
export LANG=C.UTF-8
export LC_ALL=C.UTF-8
export GTK_A11Y=atspi
export GTK_MODULES=gail:atk-bridge
export NO_AT_BRIDGE=0
export QT_ACCESSIBILITY=1
export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
export ACCESSIBILITY_ENABLED=1
export MOZ_ENABLE_WAYLAND=1
export GDK_BACKEND=wayland
export GSK_RENDERER=cairo
export ADW_DISABLE_PORTAL=1
export ELECTRON_OZONE_PLATFORM_HINT=auto
export APPIMAGE_EXTRACT_AND_RUN=1
export QT_QPA_PLATFORM=wayland
export SDL_VIDEODRIVER=wayland

exec dbus-run-session -- sh -c '
  set -eu
  if command -v gsettings >/dev/null 2>&1; then
    gsettings set org.gnome.desktop.interface color-scheme prefer-dark >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface toolkit-accessibility true >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface accent-color blue >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface font-name "Inter 10" >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface document-font-name "Inter 10.5" >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface monospace-font-name "JetBrains Mono 10" >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface font-antialiasing grayscale >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.interface font-hinting slight >/dev/null 2>&1 || true
    gsettings set org.gnome.desktop.wm.preferences button-layout ":" >/dev/null 2>&1 || true
  fi
  if [ -x /usr/libexec/at-spi-bus-launcher ]; then
    /usr/libexec/at-spi-bus-launcher --launch-immediately >/tmp/hi0-atspi.log 2>&1 &
    sleep 0.2
    dbus-send --session --dest=org.a11y.Bus --print-reply /org/a11y/bus org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true >/dev/null 2>&1 || true
    dbus-send --session --dest=org.a11y.Bus --print-reply /org/a11y/bus org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:ScreenReaderEnabled variant:boolean:true >/dev/null 2>&1 || true
  fi
  if [ -x /usr/libexec/xdg-desktop-portal ]; then
    /usr/libexec/xdg-desktop-portal >/tmp/hi0-portal.log 2>&1 &
  fi
  if command -v pulseaudio >/dev/null 2>&1; then
    pulseaudio --start --exit-idle-time=-1 --disallow-exit --log-target=file:/tmp/hi0-pulse.log >/dev/null 2>&1 || true
    if command -v pactl >/dev/null 2>&1; then
      pactl list short sinks 2>/dev/null | grep -q hi0_dummy || pactl load-module module-null-sink sink_name=hi0_dummy sink_properties=device.description=Hi0_Dummy_Audio >/dev/null 2>&1 || true
      pactl set-default-sink hi0_dummy >/dev/null 2>&1 || true
    fi
  fi

  wlandr --profile session --lodpi --host 0.0.0.0 --port "${HI0_DISPLAY_PORT:-48080}" --display wayland-0 --xwayland off >/tmp/hi0-wlandr.log 2>&1 &

  i=0
  while [ ! -S /run/hi0-gui/wayland-0 ] && [ "$i" -lt 100 ]; do
    sleep 0.1
    i=$((i + 1))
  done

  rm -f /var/lib/hi0-browser-profile/SingletonLock /var/lib/hi0-browser-profile/SingletonSocket /var/lib/hi0-browser-profile/SingletonCookie

  exec env HI0_GUEST_LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}" HI0_LAUNCHER_URL="http://127.0.0.1:${HI0_LAUNCHER_PORT:-48081}" HI0_GPU="${HI0_GPU:-auto}" HI0_CHROMIUM_GPU="${HI0_CHROMIUM_GPU:-1}" HI0_CHROMIUM_LODPI="${HI0_CHROMIUM_LODPI:-auto}" python3 /usr/local/lib/hi0/guest_launcher.py
'
HI0_GUI_SESSION_EOF
chmod 0755 /run/hi0-gui-session.sh

# Reap all reparented orphan/zombie processes cleanly as PID 1 (plain `su` leaks zombies forever)
if command -v tini >/dev/null 2>&1; then
  exec tini -s -- su -s /bin/sh guiuser -c 'exec /bin/sh /run/hi0-gui-session.sh'
fi

exec python3 -c '
import os, signal, subprocess, sys
child = subprocess.Popen(["su", "-s", "/bin/sh", "guiuser", "-c", "exec /bin/sh /run/hi0-gui-session.sh"])
def _forward(sig, _frame):
    try:
        child.send_signal(sig)
    except OSError:
        pass
for _s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(_s, _forward)
exit_code = 0
while True:
    try:
        pid, status = os.waitpid(-1, 0)
    except InterruptedError:
        continue
    except ChildProcessError:
        break
    if pid == child.pid:
        exit_code = os.waitstatus_to_exitcode(status)
        break
sys.exit(exit_code)
'
