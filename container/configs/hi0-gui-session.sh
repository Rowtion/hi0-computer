#!/bin/sh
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
  # shellcheck source=/dev/null
  . /run/hi0-proxy.env
fi
_hi0_has_dri=0
for _hi0_dri_entry in /usr/lib/*/dri/*; do
  if [ -e "$_hi0_dri_entry" ]; then
    _hi0_has_dri=1
    break
  fi
done
if [ "$_hi0_has_dri" -eq 0 ]; then
  export GSK_RENDERER=cairo
fi
unset _hi0_has_dri _hi0_dri_entry

exec dbus-run-session -- env HI0_GUEST_LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}" HI0_LAUNCHER_URL="http://127.0.0.1:${HI0_LAUNCHER_PORT:-48081}" HI0_AUDIO_PORT="${HI0_AUDIO_PORT:-48082}" HI0_GPU="${HI0_GPU:-auto}" python3 /usr/local/lib/hi0/hi0_guest/session_supervisor.py --wayland-socket /run/hi0-gui/wayland-0 --display-port "${HI0_DISPLAY_PORT:-48080}" --audio-port "${HI0_AUDIO_PORT:-48082}" --unix-socket /run/hi0-launcher/backend.sock --allowed-peer-uid 1001
