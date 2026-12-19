# Persistent Second-OS CLI tools, dev toolchains & package ecosystems (/opt/hi0-apps/user)
export HI0_USER_APPS_DIR="/opt/hi0-apps/user"
export NPM_CONFIG_PREFIX="$HI0_USER_APPS_DIR/npm-global"
export PNPM_HOME="$HI0_USER_APPS_DIR/pnpm"
export PIPX_HOME="$HI0_USER_APPS_DIR/pipx"
export PIPX_BIN_DIR="$HI0_USER_APPS_DIR/bin"
export UV_TOOL_DIR="$HI0_USER_APPS_DIR/uv/tools"
export UV_TOOL_BIN_DIR="$HI0_USER_APPS_DIR/bin"
export UV_CACHE_DIR="$HI0_USER_APPS_DIR/uv/cache"
export BUN_INSTALL="$HI0_USER_APPS_DIR/bun"
export PYTHONUSERBASE="$HI0_USER_APPS_DIR/python"
export PIP_USER=1
export PIP_BREAK_SYSTEM_PACKAGES=1
export UV_BREAK_SYSTEM_PACKAGES=1
export R_LIBS_USER="${R_LIBS_USER:-$HI0_USER_APPS_DIR/R/library}"
export CARGO_HOME="$HI0_USER_APPS_DIR/cargo"
export RUSTUP_HOME="$HI0_USER_APPS_DIR/rustup"
export GOPATH="$HI0_USER_APPS_DIR/go"
export GOMODCACHE="$HI0_USER_APPS_DIR/go/pkg/mod"
export MISE_DATA_DIR="$HI0_USER_APPS_DIR/mise"
export MISE_CACHE_DIR="$HI0_USER_APPS_DIR/mise/cache"
export HISTFILE="$HI0_USER_APPS_DIR/dotfiles/bash_history"
export HISTSIZE=10000
export HISTFILESIZE=20000

# Private-group umask for unified unprivileged guiuser (UID 1000, GID 1000)
umask 0022

# Propagate Host Egress Proxy settings (upper & lower case) for L7 allowlisting
if [ -f /run/hi0-proxy.env ] && [ ! -L /run/hi0-proxy.env ]; then
  . /run/hi0-proxy.env
fi
_hi0_proxy_base="${HI0_EGRESS_PROXY_URL:-${HTTP_PROXY:-${http_proxy:-}}}"
if [ -n "$_hi0_proxy_base" ] || [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ] || [ -n "${ALL_PROXY:-${all_proxy:-}}" ]; then
  export HTTP_PROXY="${HTTP_PROXY:-${http_proxy:-$_hi0_proxy_base}}"
  export HTTPS_PROXY="${HTTPS_PROXY:-${https_proxy:-$_hi0_proxy_base}}"
  export ALL_PROXY="${ALL_PROXY:-${all_proxy:-$_hi0_proxy_base}}"
  export NO_PROXY="${NO_PROXY:-${no_proxy:-localhost,127.0.0.1,::1,.localhost}}"
  export http_proxy="$HTTP_PROXY"
  export https_proxy="$HTTPS_PROXY"
  export all_proxy="$ALL_PROXY"
  export no_proxy="$NO_PROXY"
fi
unset _hi0_proxy_base

# Pure-Wayland / container-friendly GUI runtime hints for user-installed & Agent-built apps
export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-GNOME}"
export XDG_SESSION_DESKTOP="${XDG_SESSION_DESKTOP:-gnome}"
export DESKTOP_SESSION="${DESKTOP_SESSION:-gnome}"
export GDK_BACKEND="${GDK_BACKEND:-wayland}"
export QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-wayland}"
export ELECTRON_OZONE_PLATFORM_HINT="${ELECTRON_OZONE_PLATFORM_HINT:-wayland}"
export MOZ_ENABLE_WAYLAND="${MOZ_ENABLE_WAYLAND:-1}"
export SDL_VIDEODRIVER="${SDL_VIDEODRIVER:-wayland}"
export SAL_USE_VCLPLUGIN="${SAL_USE_VCLPLUGIN:-gtk3}"
export APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"
if [ -z "$(ls -A /usr/lib/*/dri 2>/dev/null || true)" ]; then
  export GSK_RENDERER="${GSK_RENDERER:-cairo}"
fi

case ":$PATH:" in
  *":$HI0_USER_APPS_DIR/bin:"*) ;;
  *) export PATH="$HI0_USER_APPS_DIR/bin:$PYTHONUSERBASE/bin:$NPM_CONFIG_PREFIX/bin:$PNPM_HOME:$BUN_INSTALL/bin:$CARGO_HOME/bin:$GOPATH/bin:$MISE_DATA_DIR/shims:$HOME/.local/bin:$PATH" ;;
esac

# WSL2 DirectX 12 vGPU & CUDA passthrough (/dev/dxg + /usr/lib/wsl/lib)
if [ -c /dev/dxg ] && [ -d /usr/lib/wsl/lib ]; then
  case ":$PATH:" in
    *":/usr/lib/wsl/lib:"*) ;;
    *) export PATH="$PATH:/usr/lib/wsl/lib" ;;
  esac
  if [ "${HI0_GPU:-auto}" != "software" ] && [ "${HI0_GPU:-auto}" != "off" ] && [ -f /usr/lib/wsl/lib/libd3d12.so ]; then
    export GALLIUM_DRIVER="${GALLIUM_DRIVER:-d3d12}"
    case ":${LD_LIBRARY_PATH:-}:" in
      *":/usr/lib/wsl/lib:"*) ;;
      *) export LD_LIBRARY_PATH="/usr/lib/wsl/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ;;
    esac
  fi
fi
