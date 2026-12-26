#!/bin/sh
set -eu

DISPLAY_PORT="${HI0_DISPLAY_PORT:-48080}"
LAUNCHER_PORT="${HI0_LAUNCHER_PORT:-48081}"
HI0_GPU_MODE="${HI0_GPU:-auto}"
HI0_WSL_CGROUP_PATH="${HI0_WSL_CGROUP_PATH:-/hi0-computer}"
export HI0_DISPLAY_PORT="$DISPLAY_PORT"
export HI0_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_GUEST_LAUNCHER_PORT="$LAUNCHER_PORT"
export HI0_LAUNCHER_URL="http://127.0.0.1:${LAUNCHER_PORT}"
export HI0_GPU="$HI0_GPU_MODE"
export HI0_WSL_CGROUP_PATH

# If WSL2 Hub passed the per-boot launcher token over stdin, read it once before
# any other step touches stdin, then immediately detach stdin.
_HI0_STDIN_LAUNCHER_TOKEN=""
if [ "${HI0_LAUNCHER_TOKEN_STDIN:-0}" = "1" ]; then
  IFS= read -r _HI0_STDIN_LAUNCHER_TOKEN || true
  exec </dev/null
fi
unset HI0_LAUNCHER_TOKEN_STDIN

# Run consolidated precompiled root boot setup in a single isolated Python call
# (WSL2 drvfs mounts, symlink-safe filesystem/dotfiles/state setup, host group
# alignment, WSL2 ldconfig guard, GPU detection, and UID 1001 token staging from
# /run/hi0-launcher-secrets/token, stdin, or fallback env).
_HI0_TOKEN_STDIN_VAL="$_HI0_STDIN_LAUNCHER_TOKEN" python3 -I -c \
  "import sys; sys.path.insert(0, '/usr/local/lib/hi0/hi0_guest'); import boot_setup; boot_setup.main()"

# Scrub HI0_LAUNCHER_TOKEN from root entrypoint environment BEFORE launching
# background helpers, firewall, auth proxy, PID 1 tini, dbus-run-session,
# at-spi-bus-launcher, and wlandr.
unset HI0_LAUNCHER_TOKEN _HI0_STDIN_LAUNCHER_TOKEN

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

# WSL2 cgroupv2 confinement: prepare dedicated cgroup before firewall rules reference it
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

# Apply egress LAN/metadata firewall and sync proxy files as root before launching guest processes
if [ -x /usr/local/bin/hi0-firewall.sh ]; then
  /usr/local/bin/hi0-firewall.sh --refresh-if-changed || true
fi

# Restore pre-baked GUI session script if /run is mounted as an empty tmpfs (or replaced by a symlink).
if [ ! -f /run/hi0-gui-session.sh ] || [ -L /run/hi0-gui-session.sh ]; then
  rm -f /run/hi0-gui-session.sh
  cp /usr/local/lib/hi0/hi0-gui-session.sh /run/hi0-gui-session.sh
  chmod 0755 /run/hi0-gui-session.sh
fi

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
