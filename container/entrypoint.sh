#!/bin/sh
set -eu

DISPLAY_PORT="${HI0_DISPLAY_PORT:-48080}"
LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}"
export HI0_DISPLAY_PORT="$DISPLAY_PORT"
export HI0_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_GUEST_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_LAUNCHER_URL="http://127.0.0.1:${LAUNCHER_PORT}"

# If WSL2 Hub passed the per-boot launcher token over stdin, read it once before
# any other step touches stdin, then immediately detach stdin.
_HI0_STDIN_LAUNCHER_TOKEN=""
if [ "${HI0_LAUNCHER_TOKEN_STDIN:-0}" = "1" ]; then
  IFS= read -r _HI0_STDIN_LAUNCHER_TOKEN || true
  exec </dev/null
fi
unset HI0_LAUNCHER_TOKEN_STDIN

# Symlink-safe helpers for root boot operations over guiuser-writable volumes
# Sets _parent_dir to the parent directory of $1 using pure POSIX expansion (no dirname fork).
_resolve_parent_dir() {
  _d="${1:-}"
  if [ -z "$_d" ]; then
    _parent_dir="."
    return 0
  fi
  while [ "${_d%/}" != "$_d" ]; do
    _d="${_d%/}"
  done
  case "$_d" in
    "")
      _parent_dir="/"
      ;;
    */*)
      _parent_dir="${_d%/*}"
      while [ "${_parent_dir%/}" != "$_parent_dir" ]; do
        _parent_dir="${_parent_dir%/}"
      done
      if [ -z "$_parent_dir" ]; then
        _parent_dir="/"
      fi
      ;;
    *)
      _parent_dir="."
      ;;
  esac
}

# Returns 0 only if $1 and all of its existing parent components are non-symlinks.
path_has_no_symlinks() {
  _cur="${1:-}"
  while [ -n "$_cur" ] && [ "$_cur" != "/" ] && [ "$_cur" != "." ]; do
    while [ "${_cur%/}" != "$_cur" ]; do
      _cur="${_cur%/}"
    done
    if [ -z "$_cur" ] || [ "$_cur" = "." ]; then
      break
    fi
    if [ -L "$_cur" ]; then
      return 1
    fi
    _next="${_cur%/*}"
    if [ "$_next" = "$_cur" ]; then
      break
    fi
    _cur="$_next"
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
    elif [ -f "$_p" ] && [ ! -L "$_p" ]; then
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

safe_mkdir /run/hi0-gui /host /opt/hi0-apps /workspace/input /workspace/downloads /workspace/out
safe_chown guiuser:guiuser /run/hi0-gui
safe_chmod 0700 /run/hi0-gui
safe_chown guiuser:guiuser /host
safe_chmod 0755 /host

# System/root-owned trees under /opt/hi0-apps: NEVER writable by guiuser
for sys_dir in \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt; do
  if [ -L "$sys_dir" ]; then
    rm -f "$sys_dir"
  fi
done
safe_mkdir \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt
safe_chown root:root \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt
safe_chmod 0755 \
  /opt/hi0-apps \
  /opt/hi0-apps/apt-cache \
  /opt/hi0-apps/apt-cache/partial \
  /opt/hi0-apps/opt

# Persistent user-owned developer toolchains, CLI caches, dotfiles & agent configs
if [ -L /opt/hi0-apps/user ]; then
  rm -f /opt/hi0-apps/user
fi
safe_mkdir \
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/npm-global/bin \
  /opt/hi0-apps/user/pnpm \
  /opt/hi0-apps/user/pipx \
  /opt/hi0-apps/user/python/bin \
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
# Only run full recursive migration on user subdirs once per volume version stamp (never touching root-owned opt).
HI0_USER_PERMS_STAMP="/opt/hi0-apps/.hi0-perms-v4"
safe_chown guiuser:guiuser \
  /opt/hi0-apps/user \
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
  /opt/hi0-apps/user/agents/antigravity \
  /opt/hi0-apps/user/dotfiles \
  /opt/hi0-apps/user/dotfiles/gh \
  /opt/hi0-apps/user/dotfiles/ssh \
  /opt/hi0-apps/user/dotfiles/kube \
  /opt/hi0-apps/user/dotfiles/aws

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
    printf 'v4\n' > "$HI0_USER_PERMS_STAMP" 2>/dev/null || true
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
  /opt/hi0-apps/user \
  /opt/hi0-apps/user/bin \
  /opt/hi0-apps/user/apps \
  /opt/hi0-apps/user/applications \
  /opt/hi0-apps/user/icons \
  /opt/hi0-apps/user/python \
  /opt/hi0-apps/user/python/bin \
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
  _resolve_parent_dir "$dst"
  parent="$_parent_dir"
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
  _resolve_parent_dir "$dst"
  parent="$_parent_dir"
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
seed_and_link_persist_dir() {
  src="$1"
  dst="$2"
  _resolve_parent_dir "$dst"
  parent="$_parent_dir"
  if ! path_has_no_symlinks "$src" || ! path_has_no_symlinks "$parent"; then
    return 0
  fi
  safe_mkdir "$src" "$parent"
  if [ -L "$dst" ]; then
    ln -sfn "$src" "$dst"
  elif [ -d "$dst" ]; then
    if path_has_no_symlinks "$dst"; then
      if [ -z "$(ls -A "$src" 2>/dev/null || true)" ] && [ -n "$(ls -A "$dst" 2>/dev/null || true)" ]; then
        cp -a -P "$dst/." "$src/" 2>/dev/null || true
      fi
      rm -rf "$dst" 2>/dev/null || true
      ln -sfn "$src" "$dst"
    fi
  elif [ ! -e "$dst" ]; then
    ln -s "$src" "$dst"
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
  if [ "$(stat -c '%u:%g' /home/guiuser/.local 2>/dev/null || true)" != "1000:1000" ]; then
    chown -hRP guiuser:guiuser /home/guiuser/.local || true
  else
    safe_chown guiuser:guiuser /home/guiuser/.local /home/guiuser/.local/bin /home/guiuser/.local/share
  fi
fi
safe_chmod 0755 /home/guiuser/.local /home/guiuser/.local/bin

if [ -d /home/guiuser/.config ] && [ ! -L /home/guiuser/.config ] && path_has_no_symlinks /home/guiuser/.config; then
  safe_mkdir /home/guiuser/.config/gtk-3.0
  safe_chown guiuser:guiuser /home/guiuser/.config/gtk-3.0
  _bookmarks="/home/guiuser/.config/gtk-3.0/bookmarks"
  if [ -d /home/guiuser/.config/gtk-3.0 ] && [ ! -L "$_bookmarks" ] && path_has_no_symlinks "$_bookmarks"; then
    if [ ! -f "$_bookmarks" ] || ! grep -qx 'file:///host Host Workspace' "$_bookmarks" 2>/dev/null; then
      su -s /bin/sh guiuser -c 'printf "file:///host Host Workspace\n" >> /home/guiuser/.config/gtk-3.0/bookmarks' 2>/dev/null || true
    fi
  fi
  if [ "$(stat -c '%u:%g' /home/guiuser/.config 2>/dev/null || true)" != "1000:1000" ]; then
    chown -hRP guiuser:guiuser /home/guiuser/.config || true
  else
    safe_chown guiuser:guiuser /home/guiuser/.config /home/guiuser/.config/gtk-3.0
  fi
fi

# Persistent host-backed user state (browser profiles & desktop configs) across soft restarts and quota changes
if [ -L /var/lib/hi0-state ]; then
  rm -f /var/lib/hi0-state
fi
safe_mkdir \
  /var/lib/hi0-state \
  /var/lib/hi0-state/browser-profile \
  /var/lib/hi0-state/config \
  /var/lib/hi0-state/config/chromium \
  /var/lib/hi0-state/config/gtk-3.0 \
  /var/lib/hi0-state/config/gtk-4.0 \
  /var/lib/hi0-state/config/foot \
  /var/lib/hi0-state/local-share
safe_chown guiuser:guiuser \
  /var/lib/hi0-state \
  /var/lib/hi0-state/browser-profile \
  /var/lib/hi0-state/config \
  /var/lib/hi0-state/config/chromium \
  /var/lib/hi0-state/config/gtk-3.0 \
  /var/lib/hi0-state/config/gtk-4.0 \
  /var/lib/hi0-state/config/foot \
  /var/lib/hi0-state/local-share
safe_chmod 0755 \
  /var/lib/hi0-state \
  /var/lib/hi0-state/config \
  /var/lib/hi0-state/config/chromium \
  /var/lib/hi0-state/config/gtk-3.0 \
  /var/lib/hi0-state/config/gtk-4.0 \
  /var/lib/hi0-state/config/foot \
  /var/lib/hi0-state/local-share
safe_chmod 0700 /var/lib/hi0-state/browser-profile

seed_and_link_persist_dir /var/lib/hi0-state/browser-profile /var/lib/hi0-browser-profile
seed_and_link_persist_dir /var/lib/hi0-state/config/chromium /home/guiuser/.config/chromium
seed_and_link_persist_dir /var/lib/hi0-state/config/gtk-3.0 /home/guiuser/.config/gtk-3.0
seed_and_link_persist_dir /var/lib/hi0-state/config/gtk-4.0 /home/guiuser/.config/gtk-4.0
seed_and_link_persist_dir /var/lib/hi0-state/config/foot /home/guiuser/.config/foot
seed_and_link_persist_dir /var/lib/hi0-state/local-share /home/guiuser/.local/share/hi0-desktop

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

run_as_user_check() {
  _user="$1"
  shift
  if [ "$_user" = "guiuser" ] && command -v setpriv >/dev/null 2>&1; then
    setpriv --reuid=1000 --regid=1000 --init-groups -- "$@"
  else
    runuser -u "$_user" -- "$@"
  fi
}

can_rw_dir() {
  # Intentional: $1 is expanded inside the inner /bin/sh -c
  # shellcheck disable=SC2016
  run_as_user_check "$1" /bin/sh -c 'test -r "$1" && test -w "$1" && test -x "$1"' -- "$2" >/dev/null 2>&1
}

can_rx_dir() {
  # Intentional: $1 is expanded inside the inner /bin/sh -c
  # shellcheck disable=SC2016
  run_as_user_check "$1" /bin/sh -c 'test -r "$1" && test -x "$1"' -- "$2" >/dev/null 2>&1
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
# Batch the fast-path check across all present workspace dirs into a single setpriv call,
# and only adjust directories (non-recursively, refusing symlinks) if access is actually blocked.
_ws_dl_ok=0
_ws_out_ok=0
_ws_in_ok=0
if [ -d /workspace/downloads ] && [ ! -L /workspace/downloads ] && path_has_no_symlinks /workspace/downloads; then
  _ws_dl_ok=1
fi
if [ -d /workspace/out ] && [ ! -L /workspace/out ] && path_has_no_symlinks /workspace/out; then
  _ws_out_ok=1
fi
if [ -d /workspace/input ] && [ ! -L /workspace/input ] && path_has_no_symlinks /workspace/input; then
  _ws_in_ok=1
fi

_ws_fast_ok=0
# Intentional: $1/$2/$3 in elif are expanded inside the inner /bin/sh -c
# shellcheck disable=SC2016
if [ "$_ws_dl_ok" = "0" ] && [ "$_ws_out_ok" = "0" ] && [ "$_ws_in_ok" = "0" ]; then
  _ws_fast_ok=1
elif run_as_user_check guiuser /bin/sh -c '
  if [ "$1" = "1" ]; then test -r /workspace/downloads && test -w /workspace/downloads && test -x /workspace/downloads || exit 1; fi
  if [ "$2" = "1" ]; then test -r /workspace/out && test -w /workspace/out && test -x /workspace/out || exit 1; fi
  if [ "$3" = "1" ]; then test -r /workspace/input && test -x /workspace/input || exit 1; fi
' -- "$_ws_dl_ok" "$_ws_out_ok" "$_ws_in_ok" >/dev/null 2>&1; then
  _ws_fast_ok=1
fi

if [ "$_ws_fast_ok" = "0" ]; then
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

  if [ "$_ws_in_ok" = "1" ] && ! can_rx_dir guiuser /workspace/input; then
    chmod g+rx /workspace/input >/dev/null 2>&1 || true
    if ! can_rx_dir guiuser /workspace/input; then
      chgrp -h guiuser /workspace/input >/dev/null 2>&1 || true
      chmod 0755 /workspace/input >/dev/null 2>&1 || true
    fi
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
  _wsl_ldconf_changed=0
  if [ ! -f /etc/ld.so.conf.d/hi0-wsl-gpu.conf ] || ! grep -qx '/usr/lib/wsl/lib' /etc/ld.so.conf.d/hi0-wsl-gpu.conf 2>/dev/null; then
    printf '/usr/lib/wsl/lib\n' > /etc/ld.so.conf.d/hi0-wsl-gpu.conf
    _wsl_ldconf_changed=1
  fi
  if [ "$_wsl_ldconf_changed" = "1" ] \
    || [ ! -s /etc/ld.so.cache ] \
    || [ -n "$(find /etc/ld.so.conf.d/hi0-wsl-gpu.conf -prune -newer /etc/ld.so.cache 2>/dev/null)" ] \
    || [ -n "$(find /usr/lib/wsl/lib -prune -newer /etc/ld.so.cache 2>/dev/null)" ]; then
    ldconfig >/dev/null 2>&1 || true
  fi
fi
if [ -c /dev/dxg ]; then
  dxg_gid="$(stat -c '%g' /dev/dxg 2>/dev/null || true)"
  ensure_host_group "$dxg_gid"
fi
# Detect WSL2 vGPU/CUDA and persist /run/hi0-gui/gpu.json.
python3 - "$HI0_GPU_MODE" <<'PY' || true
import glob, json, os, shutil, subprocess, sys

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
    dxg_cmd = (
        [
            "setpriv",
            "--reuid=1000",
            "--regid=1000",
            "--init-groups",
            "--",
            "/bin/sh",
            "-c",
            "test -r /dev/dxg && test -w /dev/dxg",
        ]
        if shutil.which("setpriv")
        else [
            "runuser",
            "-u",
            "guiuser",
            "--",
            "/bin/sh",
            "-c",
            "test -r /dev/dxg && test -w /dev/dxg",
        ]
    )
    res = subprocess.run(
        dxg_cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    gui_can_access = res.returncode == 0

adapter = None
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

# Enrich /run/hi0-gui/gpu.json with the cosmetic nvidia-smi adapter name asynchronously
# off the boot critical path, under a capability-dropped guiuser process.
if [ -e /dev/dxg ] && [ -f /usr/lib/wsl/lib/nvidia-smi ] && [ -x /usr/lib/wsl/lib/nvidia-smi ] && [ -d /run/hi0-gui ] && [ ! -L /run/hi0-gui ]; then
  setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all -- \
    env -u HI0_LAUNCHER_TOKEN -u _HI0_STDIN_LAUNCHER_TOKEN \
    python3 -c '
import json, os, subprocess, sys

nvidia_smi, gpu_json = sys.argv[1], sys.argv[2]
gpu_dir = os.path.dirname(gpu_json)
try:
    smi = subprocess.run(
        [nvidia_smi, "--query-gpu=name", "--format=csv,noheader"],
        capture_output=True,
        text=True,
        timeout=2.0,
    )
    if smi.returncode != 0:
        sys.exit(0)
    first_line = next((ln.strip() for ln in smi.stdout.splitlines() if ln.strip()), "")
    if not first_line:
        sys.exit(0)
    adapter = first_line[:120]
    if not (os.path.isdir(gpu_dir) and not os.path.islink(gpu_dir)):
        sys.exit(0)
    rfd = os.open(gpu_json, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(rfd, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        sys.exit(0)
    data["adapter"] = adapter
    tmp_path = os.path.join(gpu_dir, f".gpu.json.{os.getpid()}.tmp")
    try:
        os.unlink(tmp_path)
    except FileNotFoundError:
        pass
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o644)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.replace(tmp_path, gpu_json)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
except Exception:
    pass
' /usr/lib/wsl/lib/nvidia-smi /run/hi0-gui/gpu.json </dev/null >/dev/null 2>&1 &
fi

# Propagate Host Egress Proxy env (HI0_EGRESS_PROXY_URL / HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY)
# into /etc/environment and /run/hi0-proxy.env so shells, sudo apt-get, and GUI apps traverse HostEgressProxy.
python3 - <<'PY' || true
import os, shlex

def _clean(val):
    s = (val or "").strip()
    if not s or any(ord(c) < 32 or ord(c) == 127 for c in s):
        return ""
    return s

base = _clean(os.environ.get("HI0_EGRESS_PROXY_URL")) or _clean(os.environ.get("HTTP_PROXY")) or _clean(os.environ.get("http_proxy"))
http_p = _clean(os.environ.get("HTTP_PROXY")) or _clean(os.environ.get("http_proxy")) or base
https_p = _clean(os.environ.get("HTTPS_PROXY")) or _clean(os.environ.get("https_proxy")) or base
all_p = _clean(os.environ.get("ALL_PROXY")) or _clean(os.environ.get("all_proxy")) or base
no_p = _clean(os.environ.get("NO_PROXY")) or _clean(os.environ.get("no_proxy")) or "localhost,127.0.0.1,::1,.localhost"
proxy_active = bool(http_p or https_p or all_p)

proxy_keys = {
    "HI0_EGRESS_PROXY_URL",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
}

pairs = []
if proxy_active:
    if base:
        pairs.append(("HI0_EGRESS_PROXY_URL", base))
    if http_p:
        pairs.extend([("HTTP_PROXY", http_p), ("http_proxy", http_p)])
    if https_p:
        pairs.extend([("HTTPS_PROXY", https_p), ("https_proxy", https_p)])
    if all_p:
        pairs.extend([("ALL_PROXY", all_p), ("all_proxy", all_p)])
    pairs.extend([("NO_PROXY", no_p), ("no_proxy", no_p)])

env_file = "/etc/environment"
if not os.path.islink(env_file):
    kept = []
    if os.path.isfile(env_file):
        with open(env_file, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                k = line.split("=", 1)[0].strip() if "=" in line else ""
                if k not in proxy_keys:
                    kept.append(line.rstrip("\r\n"))
    for k, v in pairs:
        kept.append(f"{k}={v}")
    tmp_env = f"{env_file}.tmp.{os.getpid()}"
    with open(tmp_env, "w", encoding="utf-8") as f:
        f.write("\n".join(kept) + "\n")
    os.chmod(tmp_env, 0o644)
    os.replace(tmp_env, env_file)

proxy_env_sh = "/run/hi0-proxy.env"
if proxy_active:
    tmp_sh = f"{proxy_env_sh}.tmp.{os.getpid()}"
    with open(tmp_sh, "w", encoding="utf-8") as f:
        for k, v in pairs:
            f.write(f"export {k}={shlex.quote(v)}\n")
    os.chmod(tmp_sh, 0o644)
    os.replace(tmp_sh, proxy_env_sh)
elif os.path.exists(proxy_env_sh) and not os.path.islink(proxy_env_sh):
    try:
        os.unlink(proxy_env_sh)
    except OSError:
        pass
PY

# WSL2 cgroupv2 confinement: prepare dedicated cgroup before firewall rules reference it
HI0_WSL_CGROUP_PATH="${HI0_WSL_CGROUP_PATH:-/hi0-computer}"
export HI0_WSL_CGROUP_PATH
_WSL_CGROUP_DIR=""
if [ "${HI0_WSL_MODE:-0}" = "1" ] && [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  case "$HI0_WSL_CGROUP_PATH" in
    /*)
      _cg_norm="$(printf '%s' "$HI0_WSL_CGROUP_PATH" | sed 's:/*$::')"
      if [ -n "$_cg_norm" ] && [ "$_cg_norm" != "/" ] \
        && printf '%s' "$_cg_norm" | grep -Eq '^/[A-Za-z0-9._/-]+$' \
        && ! printf '%s' "$_cg_norm" | grep -q '\.\.'; then
        _WSL_CGROUP_DIR="/sys/fs/cgroup${_cg_norm}"
        mkdir -p "$_WSL_CGROUP_DIR" 2>/dev/null || _WSL_CGROUP_DIR=""
      fi
      ;;
  esac
fi

# Apply egress LAN/metadata firewall as root before launching guest processes
if [ -x /usr/local/bin/hi0-firewall.sh ]; then
  /usr/local/bin/hi0-firewall.sh || true
fi

# Isolate HI0_LAUNCHER_TOKEN under dedicated unprivileged user hi0launcher (UID 1001)
# so UID 1000 (guiuser) processes cannot read it from /proc/1/environ, /proc/<pid>/environ,
# /proc/<pid>/mem, or /run/hi0-launcher.token.
if ! id -u hi0launcher >/dev/null 2>&1; then
  groupadd --gid 1001 hi0launcher 2>/dev/null || true
  useradd --uid 1001 --gid 1001 --no-create-home --shell /usr/sbin/nologin hi0launcher 2>/dev/null || true
fi
safe_mkdir /run/hi0-launcher
safe_chown guiuser:hi0launcher /run/hi0-launcher
safe_chmod 2750 /run/hi0-launcher

_HI0_TOKEN_STDIN_VAL="$_HI0_STDIN_LAUNCHER_TOKEN" python3 - <<'PY'
import os, stat

def _read_regular_no_symlink(path: str) -> str:
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode):
            return ""
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
        try:
            with os.fdopen(fd, "r", encoding="utf-8", errors="ignore") as f:
                return f.read().strip()
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            return ""
    except OSError:
        return ""

token = (
    _read_regular_no_symlink("/run/hi0-launcher-secrets/token")
    or (os.environ.get("_HI0_TOKEN_STDIN_VAL") or "").strip()
    or _read_regular_no_symlink("/run/hi0-launcher.token")
    or (os.environ.get("HI0_LAUNCHER_TOKEN") or "").strip()
)

dest = "/run/hi0-launcher.token"
if os.path.islink(dest):
    try:
        os.unlink(dest)
    except OSError:
        pass

if token:
    tmp = f"{dest}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        os.write(fd, (token + "\n").encode("utf-8"))
        os.fchmod(fd, 0o600)
        if os.geteuid() == 0:
            os.fchown(fd, 1001, 1001)
    finally:
        os.close(fd)
    os.replace(tmp, dest)
PY

# Scrub HI0_LAUNCHER_TOKEN from root entrypoint environment BEFORE launching
# the auth proxy, PID 1 tini, dbus-run-session, at-spi-bus-launcher, and wlandr.
unset HI0_LAUNCHER_TOKEN _HI0_STDIN_LAUNCHER_TOKEN

cat >/run/hi0-gui-session.sh <<'HI0_GUI_SESSION_EOF'
set -eu
umask 0022
export HOME=/home/guiuser
export USER=guiuser
export LOGNAME=guiuser
export SHELL=/bin/bash
export PYTHONUSERBASE=/opt/hi0-apps/user/python
export PATH="/opt/hi0-apps/user/bin:/opt/hi0-apps/user/python/bin:/opt/hi0-apps/user/npm-global/bin:/opt/hi0-apps/user/pnpm:/opt/hi0-apps/user/bun/bin:/opt/hi0-apps/user/cargo/bin:/opt/hi0-apps/user/go/bin:/opt/hi0-apps/user/mise/shims:/home/guiuser/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/games"
export CARGO_HOME=/opt/hi0-apps/user/cargo
export RUSTUP_HOME=/opt/hi0-apps/user/rustup
export GOPATH=/opt/hi0-apps/user/go
export GOMODCACHE=/opt/hi0-apps/user/go/pkg/mod
export PNPM_HOME=/opt/hi0-apps/user/pnpm
export UV_TOOL_DIR=/opt/hi0-apps/user/uv/tools
export UV_TOOL_BIN_DIR=/opt/hi0-apps/user/bin
export UV_CACHE_DIR=/opt/hi0-apps/user/uv/cache
export MISE_DATA_DIR=/opt/hi0-apps/user/mise
export XDG_CONFIG_HOME=/home/guiuser/.config
export XDG_RUNTIME_DIR=/run/hi0-gui
export PIPEWIRE_RUNTIME_DIR=/run/hi0-gui
export PULSE_RUNTIME_PATH=/run/hi0-gui/pulse
export PULSE_SERVER=unix:/run/hi0-gui/pulse/native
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
export QT_QPA_PLATFORM=wayland
export ELECTRON_OZONE_PLATFORM_HINT=wayland
export SDL_VIDEODRIVER=wayland
export SAL_USE_VCLPLUGIN=gtk3
export ADW_DISABLE_PORTAL=1
export APPIMAGE_EXTRACT_AND_RUN=1
if [ -f /run/hi0-proxy.env ] && [ ! -L /run/hi0-proxy.env ]; then
  . /run/hi0-proxy.env
fi
if [ -z "$(ls -A /usr/lib/*/dri 2>/dev/null || true)" ]; then
  export GSK_RENDERER=cairo
fi

exec dbus-run-session -- env HI0_GUEST_LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}" HI0_LAUNCHER_URL="http://127.0.0.1:${HI0_LAUNCHER_PORT:-48081}" HI0_AUDIO_PORT="${HI0_AUDIO_PORT:-48082}" HI0_GPU="${HI0_GPU:-auto}" python3 /usr/local/lib/hi0/hi0_guest/session_supervisor.py --wayland-socket /run/hi0-gui/wayland-0 --display-port "${HI0_DISPLAY_PORT:-48080}" --audio-port "${HI0_AUDIO_PORT:-48082}" --unix-socket /run/hi0-launcher/backend.sock --allowed-peer-uid 1001
HI0_GUI_SESSION_EOF
chmod 0755 /run/hi0-gui-session.sh

# On WSL2, move PID 1 into the dedicated cgroupv2 BEFORE exec setpriv so even sudo UID 0
# processes inherit cgroupv2 firewall confinement without affecting other WSL2 distros.
if [ -n "$_WSL_CGROUP_DIR" ] && [ -w "${_WSL_CGROUP_DIR}/cgroup.procs" ]; then
  printf '%s\n' "$$" > "${_WSL_CGROUP_DIR}/cgroup.procs" 2>/dev/null || true
fi

# Create an anonymous shutdown pipe coupling PID 1 / session_supervisor (FD 4 write-end)
# and UID 1001 --auth-proxy (FD 5 read-end). The FIFO is unlinked immediately so no path
# remains on disk: PID 1 exit closes FD 4 (EOF on FD 5 -> --auth-proxy exits), and
# --auth-proxy death closes FD 5 (POLLERR on FD 4 -> session_supervisor fails fast).
_AUTH_PROXY_PIPE="/run/hi0-auth-proxy-shutdown.$$.fifo"
rm -f "$_AUTH_PROXY_PIPE"
mkfifo -m 0600 "$_AUTH_PROXY_PIPE"
exec 3<>"$_AUTH_PROXY_PIPE"
exec 4>"$_AUTH_PROXY_PIPE"
exec 5<"$_AUTH_PROXY_PIPE"
exec 3>&-
rm -f "$_AUTH_PROXY_PIPE"

# Start the capability-dropped hi0launcher (UID 1001) auth gatekeeper before dropping
# PID 1 to UID 1000 (guiuser). The gatekeeper reads /run/hi0-launcher.token once, unlinks
# it, validates X-Hi0-Launcher-Token, and forwards authenticated requests to the guiuser
# Unix socket backend (which verifies SO_PEERCRED UID 1001).
setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- env HI0_LAUNCHER_TOKEN_FILE=/run/hi0-launcher.token HI0_LAUNCHER_TOKEN_UNLINK=1 HI0_GUEST_LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}" HI0_LAUNCHER_BACKEND_SOCKET=/run/hi0-launcher/backend.sock HI0_AUTH_PROXY_SHUTDOWN_FD=5 python3 /usr/local/lib/hi0/hi0_guest/auth_proxy.py 4>&- >/run/hi0-launcher-auth.log 2>&1 &
exec 5<&-
export HI0_AUTH_PROXY_WATCH_FD=4

# Plan A: Permanently drop CAP_NET_ADMIN, CAP_NET_RAW & CAP_SYS_ADMIN ON PID 1 ITSELF (uid/gid 1000)
# WITHOUT setting no_new_privs so `sudo` works for apt/package installs while NO process
# in the container (not even PID 1 or sudo root) retains CAP_NET_ADMIN / CAP_NET_RAW / CAP_SYS_ADMIN.
# Reap all reparented orphan/zombie processes cleanly as PID 1 via tini -s -g (process group signaling).
if command -v tini >/dev/null 2>&1; then
  exec setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-net_admin,-net_raw,-sys_admin --bounding-set=-net_admin,-net_raw,-sys_admin -- tini -s -g -- /bin/sh /run/hi0-gui-session.sh
fi

exec setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-net_admin,-net_raw,-sys_admin --bounding-set=-net_admin,-net_raw,-sys_admin -- python3 -c '
import os, signal, subprocess, sys
watch_raw = (os.environ.get("HI0_AUTH_PROXY_WATCH_FD") or "").strip()
pass_fds = (int(watch_raw),) if watch_raw.isdigit() else ()
child = subprocess.Popen(
    ["/bin/sh", "/run/hi0-gui-session.sh"],
    start_new_session=True,
    pass_fds=pass_fds,
)
def _forward(sig, _frame):
    try:
        os.killpg(child.pid, sig)
    except OSError:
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
