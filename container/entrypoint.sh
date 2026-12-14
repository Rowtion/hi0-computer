#!/bin/sh
set -eu

DISPLAY_PORT="${HI0_DISPLAY_PORT:-48080}"
LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}"
export HI0_DISPLAY_PORT="$DISPLAY_PORT"
export HI0_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_GUEST_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_LAUNCHER_URL="http://127.0.0.1:${LAUNCHER_PORT}"

# Symlink-safe helpers for root boot operations over guiuser-writable volumes
# Returns 0 only if $1 and all of its existing parent components are non-symlinks.
path_has_no_symlinks() {
  _cur="$1"
  while [ "$_cur" != "/" ] && [ "$_cur" != "." ] && [ -n "$_cur" ]; do
    if [ -L "$_cur" ]; then
      return 1
    fi
    _cur="$(dirname "$_cur")"
  done
  return 0
}

safe_mkdir() {
  for _p in "$@"; do
    if [ ! -L "$_p" ] && path_has_no_symlinks "$_p"; then
      mkdir -p "$_p" || true
    fi
  done
}

safe_chown() {
  _owner="$1"
  shift
  for _p in "$@"; do
    if [ ! -L "$_p" ] && [ -e "$_p" ] && path_has_no_symlinks "$_p"; then
      chown -h "$_owner" "$_p" 2>/dev/null || true
    fi
  done
}

safe_chmod() {
  _mode="$1"
  shift
  for _p in "$@"; do
    if [ ! -L "$_p" ] && [ -e "$_p" ] && path_has_no_symlinks "$_p"; then
      chmod "$_mode" "$_p" 2>/dev/null || true
    fi
  done
}

safe_ensure_user_file() {
  _mode="$1"
  shift
  for _p in "$@"; do
    if [ -L "$_p" ] || ! path_has_no_symlinks "$_p"; then
      continue
    fi
    if [ ! -e "$_p" ]; then
      python3 - "$_p" "$_mode" <<'PY' 2>/dev/null || true
import os, sys

p, mode = sys.argv[1], int(sys.argv[2], 8)
fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
try:
    if os.geteuid() == 0:
        os.fchown(fd, 1000, 1000)
    os.fchmod(fd, mode)
finally:
    os.close(fd)
PY
    elif [ -f "$_p" ] && [ ! -L "$_p" ] && path_has_no_symlinks "$_p"; then
      chown -h guiuser:guiuser "$_p" 2>/dev/null || true
      chmod "$_mode" "$_p" 2>/dev/null || true
    fi
  done
}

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
        ["mount", "-t", "drvfs", ws_path, "/workspace", "-o", "metadata,uid=1000,gid=1000,umask=022"]
    )
    if res.returncode != 0:
        fallback = subprocess.run(
            ["mount", "-t", "drvfs", ws_path, "/workspace", "-o", "uid=1000,gid=1000,umask=022"]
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
        opts = "metadata,uid=1000,gid=1000,umask=022" + (",ro" if read_only else "")
        res = subprocess.run(["mount", "-t", "drvfs", win_path, target, "-o", opts])
        if res.returncode != 0:
            fallback_opts = "uid=1000,gid=1000,umask=022" + (",ro" if read_only else "")
            subprocess.run(["mount", "-t", "drvfs", win_path, target, "-o", fallback_opts])
PY
  fi
fi

safe_mkdir /run/hi0-gui /run/hi0-docker /host /var/lib/hi0-browser-profile /opt/hi0-apps /workspace/input /workspace/downloads /workspace/out
safe_chown guiuser:guiuser /run/hi0-gui /var/lib/hi0-browser-profile
safe_chmod 0700 /run/hi0-gui /var/lib/hi0-browser-profile
safe_chown root:guiuser /run/hi0-docker
safe_chmod 0750 /run/hi0-docker
safe_chown guiuser:guiuser /host
safe_chmod 0755 /host

# System/root-owned trees under /opt/hi0-apps: NEVER writable by guiuser (prevents symlink/deb tampering)
for sys_dir in \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/debs; do
  if [ -L "$sys_dir" ]; then
    rm -f "$sys_dir"
  fi
done
safe_mkdir \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/debs
safe_chown root:root \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/debs
safe_chmod 0755 \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/debs
if [ -d /opt/hi0-apps/user/debs ] && [ ! -L /opt/hi0-apps/user/debs ] && path_has_no_symlinks /opt/hi0-apps/user/debs; then
  chown -hRP root:root /opt/hi0-apps/user/debs 2>/dev/null || true
fi

# Persistent user-owned developer toolchains, CLI caches, dotfiles & agent configs
safe_mkdir \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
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
  /opt/hi0-apps/user/agents/claude \
  /opt/hi0-apps/user/agents/codex \
  /opt/hi0-apps/user/agents/openclaw \
  /opt/hi0-apps/user/agents/opencode \
  /opt/hi0-apps/user/agents/antigravity

# Preserve existing v0.2 gui-dotfiles content if upgrading a pre-unified volume
if [ -d /opt/hi0-apps/user/gui-dotfiles ] && path_has_no_symlinks /opt/hi0-apps/user/gui-dotfiles \
  && [ -d /opt/hi0-apps/user/dotfiles ] && path_has_no_symlinks /opt/hi0-apps/user/dotfiles; then
  for legacy_f in gitconfig npmrc; do
    _src="/opt/hi0-apps/user/gui-dotfiles/$legacy_f"
    _dst="/opt/hi0-apps/user/dotfiles/$legacy_f"
    if [ -f "$_src" ] && [ -s "$_src" ] && [ ! -L "$_src" ] \
      && [ ! -L "$_dst" ] && [ ! -s "$_dst" ] && path_has_no_symlinks "$_dst"; then
      cp -P -p "$_src" "$_dst" 2>/dev/null || true
    fi
  done
  if [ -d /opt/hi0-apps/user/gui-dotfiles/ssh ] && [ ! -L /opt/hi0-apps/user/gui-dotfiles/ssh ] \
    && [ -d /opt/hi0-apps/user/dotfiles/ssh ] && [ ! -L /opt/hi0-apps/user/dotfiles/ssh ] \
    && [ -z "$(ls -A /opt/hi0-apps/user/dotfiles/ssh 2>/dev/null || true)" ]; then
    cp -a -P /opt/hi0-apps/user/gui-dotfiles/ssh/. /opt/hi0-apps/user/dotfiles/ssh/ 2>/dev/null || true
  fi
fi

safe_ensure_user_file 0600 \
  /opt/hi0-apps/user/dotfiles/gitconfig \
  /opt/hi0-apps/user/dotfiles/npmrc \
  /opt/hi0-apps/user/dotfiles/bash_history

# Non-recursive ownership on skeleton dirs every boot (fast even with 100k+ files in cargo/go/pnpm caches).
# Only run full recursive migration on user subdirs once per volume version stamp (never touching root-owned debs/opt).
HI0_USER_PERMS_STAMP="/opt/hi0-apps/user/.hi0-perms-v3"
safe_chown guiuser:guiuser \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/npm-global \
  /opt/hi0-apps/user/npm-global/bin \
  /opt/hi0-apps/user/pnpm \
  /opt/hi0-apps/user/pipx \
  /opt/hi0-apps/user/python \
  /opt/hi0-apps/user/python/bin \
  /opt/hi0-apps/user/py-tools \
  /opt/hi0-apps/user/py-tools/bin \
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
  /opt/hi0-apps/user/agents/antigravity
if [ -d /opt/hi0-apps/user/dotfiles ] && [ ! -L /opt/hi0-apps/user/dotfiles ] && path_has_no_symlinks /opt/hi0-apps/user/dotfiles; then
  chown -hRP guiuser:guiuser /opt/hi0-apps/user/dotfiles || true
fi

if [ ! -f "$HI0_USER_PERMS_STAMP" ]; then
  for _udir in \
    /opt/hi0-apps/user/bin \
    /opt/hi0-apps/user/apps \
    /opt/hi0-apps/user/applications \
    /opt/hi0-apps/user/icons \
    /opt/hi0-apps/user/npm-global \
    /opt/hi0-apps/user/pnpm \
    /opt/hi0-apps/user/pipx \
    /opt/hi0-apps/user/python \
    /opt/hi0-apps/user/py-tools \
    /opt/hi0-apps/user/R \
    /opt/hi0-apps/user/uv \
    /opt/hi0-apps/user/bun \
    /opt/hi0-apps/user/cargo \
    /opt/hi0-apps/user/rustup \
    /opt/hi0-apps/user/go \
    /opt/hi0-apps/user/mise \
    /opt/hi0-apps/user/dotfiles \
    /opt/hi0-apps/user/agents; do
    if [ -d "$_udir" ] && [ ! -L "$_udir" ] && path_has_no_symlinks "$_udir"; then
      chown -hRP guiuser:guiuser "$_udir" 2>/dev/null || true
    fi
  done
  if [ -L "$HI0_USER_PERMS_STAMP" ]; then
    rm -f "$HI0_USER_PERMS_STAMP"
  fi
  if [ ! -L "$HI0_USER_PERMS_STAMP" ] && path_has_no_symlinks "$HI0_USER_PERMS_STAMP"; then
    printf 'v3\n' > "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
    chown -h root:root "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
    chmod 0644 "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
  fi
fi

# Re-link persisted static tarball apps from root-owned /opt/hi0-apps/opt/<appId> -> /opt/<appId>
for opt_dir in /opt/hi0-apps/opt/*; do
  if [ -d "$opt_dir" ] && [ ! -L "$opt_dir" ]; then
    opt_name="$(basename "$opt_dir")"
    if printf '%s' "$opt_name" | grep -Eq '^[a-z0-9][a-z0-9._-]{0,63}$'; then
      if [ ! -e "/opt/$opt_name" ] || [ -L "/opt/$opt_name" ]; then
        ln -sfn "$opt_dir" "/opt/$opt_name"
      fi
    fi
  fi
done

safe_chmod 0700 /run/hi0-gui /opt/hi0-apps/user/agents /opt/hi0-apps/user/dotfiles/ssh
safe_chmod 0600 /opt/hi0-apps/user/dotfiles/gitconfig /opt/hi0-apps/user/dotfiles/npmrc /opt/hi0-apps/user/dotfiles/bash_history
safe_chmod 0755 \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/python \
  /opt/hi0-apps/user/python/bin \
  /opt/hi0-apps/user/py-tools \
  /opt/hi0-apps/user/py-tools/bin \
  /opt/hi0-apps/user/npm-global \
  /opt/hi0-apps/user/npm-global/bin \
  /opt/hi0-apps/user/pnpm \
  /opt/hi0-apps/user/pipx \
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
  /opt/hi0-apps/user/dotfiles

# Persist downloads, user .desktop apps/icons, dotfiles & in-container Agent configs across container resets
link_persist_dir() {
  src="$1"
  dst="$2"
  parent="$(dirname "$dst")"
  if ! path_has_no_symlinks "$parent"; then
    return 0
  fi
  mkdir -p "$parent"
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
  chown -h guiuser:guiuser "$dst" 2>/dev/null || true
}
link_persist_file() {
  src="$1"
  dst="$2"
  parent="$(dirname "$dst")"
  if ! path_has_no_symlinks "$parent"; then
    return 0
  fi
  mkdir -p "$parent"
  if [ -L "$dst" ] || [ ! -e "$dst" ]; then
    ln -sfn "$src" "$dst"
  elif [ -f "$dst" ] && [ ! -s "$dst" ]; then
    rm -f "$dst"
    ln -sfn "$src" "$dst"
  fi
  chown -h guiuser:guiuser "$dst" 2>/dev/null || true
}

link_persist_dir /workspace/downloads /home/guiuser/Downloads
link_persist_dir /opt/hi0-apps/user/applications /home/guiuser/.local/share/applications
link_persist_dir /opt/hi0-apps/user/icons /home/guiuser/.local/share/icons
link_persist_dir /opt/hi0-apps/user/agents/claude /home/guiuser/.claude
link_persist_dir /opt/hi0-apps/user/agents/codex /home/guiuser/.codex
link_persist_dir /opt/hi0-apps/user/agents/openclaw /home/guiuser/.openclaw
link_persist_dir /opt/hi0-apps/user/agents/opencode /home/guiuser/.config/opencode
link_persist_dir /opt/hi0-apps/user/agents/antigravity /home/guiuser/.config/Antigravity
link_persist_dir /opt/hi0-apps/user/dotfiles/gh /home/guiuser/.config/gh
link_persist_dir /opt/hi0-apps/user/dotfiles/kube /home/guiuser/.kube
link_persist_dir /opt/hi0-apps/user/dotfiles/aws /home/guiuser/.aws
link_persist_dir /opt/hi0-apps/user/dotfiles/ssh /home/guiuser/.ssh
link_persist_file /opt/hi0-apps/user/dotfiles/gitconfig /home/guiuser/.gitconfig
link_persist_file /opt/hi0-apps/user/dotfiles/npmrc /home/guiuser/.npmrc

safe_mkdir /home/guiuser/.local/bin
if [ -d /home/guiuser/.local ] && [ ! -L /home/guiuser/.local ] && path_has_no_symlinks /home/guiuser/.local; then
  chown -hRP guiuser:guiuser /home/guiuser/.local || true
fi
safe_chmod 0755 /home/guiuser/.local /home/guiuser/.local/bin

if [ -d /home/guiuser/.config ] && [ ! -L /home/guiuser/.config ] && path_has_no_symlinks /home/guiuser/.config; then
  safe_mkdir /home/guiuser/.config/gtk-3.0
  _bookmarks="/home/guiuser/.config/gtk-3.0/bookmarks"
  if [ -d /home/guiuser/.config/gtk-3.0 ] && [ ! -L "$_bookmarks" ] && path_has_no_symlinks "$_bookmarks"; then
    if [ ! -f "$_bookmarks" ] || ! grep -qx 'file:///host Host Workspace' "$_bookmarks" 2>/dev/null; then
      su -s /bin/sh guiuser -c 'printf "file:///host Host Workspace\n" >> /home/guiuser/.config/gtk-3.0/bookmarks' 2>/dev/null || true
    fi
  fi
  chown -hRP guiuser:guiuser /home/guiuser/.config || true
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
    if ! id -nG guiuser | tr ' ' '\n' | grep -qx "$grp"; then
      usermod -aG "$grp" guiuser >/dev/null 2>&1 || true
    fi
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
  if [ -d "$ws_dir" ] && [ ! -L "$ws_dir" ] && path_has_no_symlinks "$ws_dir"; then
    ws_gid="$(stat -c '%g' "$ws_dir" 2>/dev/null || true)"
    ensure_host_group "$ws_gid"
  fi
done

# Non-invasive /workspace permissions alignment for unified guiuser:
# On VirtioFS (apple/container), guiuser already passes r/w checks without touching host modes.
# Only adjust the two writable output directories (non-recursively, refusing symlinks) if access is actually blocked.
for ws_dir in /workspace/downloads /workspace/out; do
  if [ -d "$ws_dir" ] && [ ! -L "$ws_dir" ] && path_has_no_symlinks "$ws_dir" && ! can_rw_dir guiuser "$ws_dir"; then
    chmod g+rwx "$ws_dir" >/dev/null 2>&1 || true
    if ! can_rw_dir guiuser "$ws_dir"; then
      chgrp -h guiuser "$ws_dir" >/dev/null 2>&1 || true
      chmod 0775 "$ws_dir" >/dev/null 2>&1 || true
    fi
    if ! can_rw_dir guiuser "$ws_dir" && command -v setfacl >/dev/null 2>&1; then
      setfacl -m u:guiuser:rwx "$ws_dir" >/dev/null 2>&1 || true
    fi
    if ! can_rw_dir guiuser "$ws_dir"; then
      chmod 0777 "$ws_dir" >/dev/null 2>&1 || true
    fi
  fi
done

if [ -d /workspace/input ] && [ ! -L /workspace/input ] && path_has_no_symlinks /workspace/input && ! can_rx_dir guiuser /workspace/input; then
  chmod g+rx /workspace/input >/dev/null 2>&1 || true
  if ! can_rx_dir guiuser /workspace/input; then
    chgrp -h guiuser /workspace/input >/dev/null 2>&1 || true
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
gpu_dir = "/run/hi0-gui"
gpu_json = os.path.join(gpu_dir, "gpu.json")
if os.path.isdir(gpu_dir) and not os.path.islink(gpu_dir):
    tmp_path = os.path.join(gpu_dir, f".gpu.json.{os.getpid()}.tmp")
    try:
        os.unlink(tmp_path)
    except FileNotFoundError:
        pass
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o644)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
            f.write("\n")
        if os.geteuid() == 0:
            os.lchown(tmp_path, 1000, 1000)
        os.replace(tmp_path, gpu_json)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
PY

# Apply egress LAN/metadata firewall as root before launching guest processes
if [ -x /usr/local/bin/hi0-firewall.sh ]; then
  /usr/local/bin/hi0-firewall.sh || true
fi

# Non-blocking background replay of missing persisted packages & local .debs from /workspace/.hi0/apps.json
# Invokes hi0-install-app directly via argv list (zero shell word-splitting, zero symlink traversal).
if [ -f /workspace/.hi0/apps.json ] && [ ! -L /workspace/.hi0/apps.json ] && [ -x /usr/local/sbin/hi0-install-app ]; then
  (
    python3 - <<'PY' 2>/dev/null || true
import json, os, re, stat, subprocess

ws_dir = "/workspace"
hi0_dir = os.path.join(ws_dir, ".hi0")
apps_json = os.path.join(hi0_dir, "apps.json")
debs_dir = "/opt/hi0-apps/user/debs"
pkg_re = re.compile(r"^[a-z0-9][a-z0-9+.-]{1,63}$")
deb_re = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*\.deb$")

try:
    if (
        os.path.islink(ws_dir)
        or os.path.islink(hi0_dir)
        or os.path.islink(apps_json)
        or not stat.S_ISREG(os.lstat(apps_json).st_mode)
    ):
        raise SystemExit(0)
    fd = os.open(apps_json, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise SystemExit(0)

    targets = []
    for pkg in data.get("installedPackages") or []:
        if not isinstance(pkg, str) or not pkg_re.match(pkg):
            continue
        res = subprocess.run(
            ["dpkg-query", "-W", "-f=${Status}", pkg],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or "install ok installed" not in res.stdout:
            targets.append(pkg)

    if not os.path.islink("/opt/hi0-apps") and not os.path.islink("/opt/hi0-apps/user") and not os.path.islink(debs_dir):
        for deb in data.get("installedDebs") or []:
            if not isinstance(deb, str) or not deb_re.match(deb):
                continue
            deb_path = os.path.join(debs_dir, deb)
            try:
                st = os.lstat(deb_path)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or (os.geteuid() == 0 and st.st_uid != 0):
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
            targets.append(deb_path)

    for target in targets:
        subprocess.run(["/usr/local/sbin/hi0-install-app", target], check=False)
except Exception:
    pass
PY
  ) >/run/hi0-app-replay.log 2>&1 &
fi

# Non-blocking background replay of enabled on-demand Capability Packs from /opt/hi0-apps/capabilities.json
if [ -f /opt/hi0-apps/capabilities.json ] && [ ! -L /opt/hi0-apps/capabilities.json ] && [ -x /usr/local/sbin/hi0-capability ]; then
  (
    /usr/local/sbin/hi0-capability replay || true
  ) >/run/hi0-capability-replay.log 2>&1 &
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

  exec env HI0_GUEST_LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}" HI0_LAUNCHER_URL="http://127.0.0.1:${HI0_LAUNCHER_PORT:-48081}" HI0_GPU="${HI0_GPU:-auto}" python3 /usr/local/lib/hi0/guest_launcher.py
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
