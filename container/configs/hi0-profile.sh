# shellcheck shell=sh
if [ "${_HI0_PROFILE_LOADED-}" = "1" ]; then
  return 0
fi
_HI0_PROFILE_LOADED=1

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
  # shellcheck source=/dev/null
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
export PIPEWIRE_RUNTIME_DIR="${PIPEWIRE_RUNTIME_DIR:-/run/hi0-gui}"
export PULSE_RUNTIME_PATH="${PULSE_RUNTIME_PATH:-/run/hi0-gui/pulse}"
export PULSE_SERVER="${PULSE_SERVER:-unix:/run/hi0-gui/pulse/native}"
_hi0_gpu_active=0
if [ -n "${GSK_RENDERER-}" ]; then
  _hi0_gpu_active=1
else
  case "${HI0_GPU:-auto}" in
    [Ss][Oo][Ff][Tt][Ww][Aa][Rr][Ee]|[Oo][Ff][Ff]|0|[Ff][Aa][Ll][Ss][Ee]) ;;
    *)
      if [ -f /run/hi0-gui/gpu.json ] && [ ! -L /run/hi0-gui/gpu.json ] && [ -r /run/hi0-gui/gpu.json ]; then
        while IFS= read -r _hi0_line || [ -n "$_hi0_line" ]; do
          case "$_hi0_line" in
            *'"active"'*)
              _hi0_val="${_hi0_line#*\"active\"}"
              while :; do
                case "$_hi0_val" in
                  [[:space:]]*) _hi0_val="${_hi0_val#?}" ;;
                  *) break ;;
                esac
              done
              case "$_hi0_val" in
                :*)
                  _hi0_val="${_hi0_val#:}"
                  while :; do
                    case "$_hi0_val" in
                      [[:space:]]*) _hi0_val="${_hi0_val#?}" ;;
                      *) break ;;
                    esac
                  done
                  case "$_hi0_val" in
                    true*)
                      _hi0_val="${_hi0_val#true}"
                      while :; do
                        case "$_hi0_val" in
                          [[:space:]]*) _hi0_val="${_hi0_val#?}" ;;
                          *) break ;;
                        esac
                      done
                      case "$_hi0_val" in
                        ""|,*|\}*)
                          _hi0_gpu_active=1
                          break
                          ;;
                      esac
                      ;;
                  esac
                  ;;
              esac
              ;;
          esac
        done < /run/hi0-gui/gpu.json
      fi
      ;;
  esac
fi
if [ "$_hi0_gpu_active" -ne 1 ]; then
  export GSK_RENDERER="${GSK_RENDERER:-cairo}"
fi
unset _hi0_line _hi0_val
unset _hi0_gpu_active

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

# Minimal Pure/Starship-style interactive Bash prompt (~ ❯) & color aliases for Foot
if [ -n "${PS1-}" ] && [ -n "${BASH_VERSION-}" ]; then
  alias ls='ls --color=auto'
  alias ll='ls -alF --color=auto'
  alias la='ls -A --color=auto'
  alias grep='grep --color=auto'

  __hi0_update_ps1() {
    __hi0_ec=$?
    if [ "$PWD" = "/workspace" ] || [ "$PWD" = "${HOME-}" ]; then
      __hi0_dir="~"
    else
      __hi0_dir='\W'
    fi
    __hi0_git=""
    __hi0_gdir=""
    __hi0_walk="$PWD"
    __hi0_br=""
    while :; do
      if [ -e "${__hi0_walk%/}/.git" ]; then
        __hi0_gdir="${__hi0_walk%/}/.git"
        break
      fi
      case "$__hi0_walk" in
        ""|"/") break ;;
      esac
      __hi0_walk="${__hi0_walk%/*}"
      [ -n "$__hi0_walk" ] || __hi0_walk="/"
    done
    if [ -n "$__hi0_gdir" ]; then
      if [ -f "$__hi0_gdir" ] && [ -r "$__hi0_gdir" ]; then
        __hi0_gd=""
        IFS= read -r __hi0_gd < "$__hi0_gdir" || true
        case "$__hi0_gd" in
          "gitdir: "*)
            __hi0_gd="${__hi0_gd#gitdir: }"
            case "$__hi0_gd" in
              /*) __hi0_gdir="$__hi0_gd" ;;
              *) __hi0_gdir="${__hi0_walk%/}/${__hi0_gd}" ;;
            esac
            ;;
          *) __hi0_gdir="" ;;
        esac
      fi
      if [ -n "$__hi0_gdir" ] && [ -r "${__hi0_gdir}/HEAD" ]; then
        __hi0_head=""
        IFS= read -r __hi0_head < "${__hi0_gdir}/HEAD" || true
        case "$__hi0_head" in
          "ref: refs/heads/"*) __hi0_br="${__hi0_head#ref: refs/heads/}" ;;
          [0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]*)
            __hi0_tail="${__hi0_head#???????}"
            __hi0_br="${__hi0_head%"$__hi0_tail"}"
            ;;
        esac
      fi
      if [ -z "$__hi0_br" ] && command -v git >/dev/null 2>&1; then
        __hi0_br=$(git rev-parse --short HEAD 2>/dev/null || true)
      fi
      case "$__hi0_br" in
        ""|*[!A-Za-z0-9._/-]*) ;;
        *) __hi0_git=" \[\033[90m\]${__hi0_br}\[\033[0m\]" ;;
      esac
    fi
    if [ "$__hi0_ec" -ne 0 ]; then
      __hi0_arr='\[\033[31m\]'
    else
      __hi0_arr='\[\033[35m\]'
    fi
    PS1="\[\033[36m\]${__hi0_dir}\[\033[0m\]${__hi0_git} ${__hi0_arr}❯\[\033[0m\] "
    unset __hi0_ec __hi0_dir __hi0_git __hi0_arr __hi0_gdir __hi0_walk __hi0_gd __hi0_head __hi0_tail __hi0_br
  }

  case ";${PROMPT_COMMAND-};" in
    *";__hi0_update_ps1;"*) ;;
    *) PROMPT_COMMAND="__hi0_update_ps1${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
  esac
fi
