import { existsSync } from 'node:fs';

export const GUEST_USER_UID = 1000;
export const GUEST_USER_GID = 1000;
export const GUEST_USER_NAME = 'guiuser';
export const GUEST_USER_HOME = '/home/guiuser';
export const GUEST_USER_DROPPED_CAPS = '-net_admin,-net_raw,-sys_admin';
export const DEFAULT_WSL_CGROUP_PATH = '/hi0-computer';

/**
 * Plan A capability-locked user transition argv executed from container root.
 *
 * Strips `CAP_NET_ADMIN`, `CAP_NET_RAW`, and `CAP_SYS_ADMIN` from both the
 * inheritable set and the kernel capability bounding set (`CapBnd`) WITHOUT
 * setting `--no-new-privs`. Because `CapBnd` reduction is irreversible for the
 * process and all descendants, passwordless `sudo` inside the container still
 * works for `apt-get install`, while even `sudo` root CANNOT flush `iptables`,
 * alter routes, mount filesystems, or open raw sockets.
 */
export const GUEST_SETPRIV_ARGS: readonly string[] = [
  'setpriv',
  `--reuid=${GUEST_USER_UID}`,
  `--regid=${GUEST_USER_GID}`,
  '--init-groups',
  `--inh-caps=${GUEST_USER_DROPPED_CAPS}`,
  `--bounding-set=${GUEST_USER_DROPPED_CAPS}`,
  '--',
];

/**
 * Validate and normalize a cgroupv2 relative path (e.g. `/hi0-computer`).
 */
export function normalizeWslCgroupPath(raw?: string | null): string {
  const cleaned = (raw ?? '').trim().replace(/\/+$/, '');
  if (
    cleaned.startsWith('/') &&
    cleaned !== '/' &&
    !cleaned.includes('..') &&
    /^\/[A-Za-z0-9._/-]+$/.test(cleaned)
  ) {
    return cleaned;
  }
  return DEFAULT_WSL_CGROUP_PATH;
}

/**
 * Wrap any host-initiated guest user command executed via `-u root`
 * (`container exec -u root`, `docker exec -u root`, `wsl.exe -u root`):
 *
 * 1. Runs `/usr/bin/env` as root FIRST to scrub `HI0_LAUNCHER_TOKEN` before
 *    transitioning to UID 1000 (preventing `/proc/<pid>/environ` leakage) and
 *    set `HOME`, `USER`, and `LOGNAME` for `guiuser` while preserving container
 *    `PATH`, `LANG`, Wayland defaults, and current working directory.
 * 2. Transitions via `setpriv` to UID/GID 1000 with `--init-groups` and drops
 *    `net_admin`, `net_raw`, and `sys_admin` from `inh-caps` and `bounding-set`
 *    (without `--no-new-privs`), then execs `commandArgv`.
 */
export function buildGuestCapLockedUserExecArgs(commandArgv: readonly string[]): string[] {
  return [
    '/usr/bin/env',
    '-u',
    'HI0_LAUNCHER_TOKEN',
    `HOME=${GUEST_USER_HOME}`,
    `USER=${GUEST_USER_NAME}`,
    `LOGNAME=${GUEST_USER_NAME}`,
    ...GUEST_SETPRIV_ARGS,
    ...commandArgv,
  ];
}

/**
 * WSL 2 cgroupv2-confined guest command wrapper executed via `wsl.exe -u root`.
 *
 * Enters `/sys/fs/cgroup<cgroupPath>/cgroup.procs` (if cgroupv2 is active) BEFORE
 * `exec`ing `/usr/bin/env ... setpriv ...` so `shell_exec`, Code Mode, and any
 * descendant `sudo` child processes share the exact same cgroupv2 egress firewall
 * confinement as PID 1 without affecting other user WSL 2 distros.
 */
export function buildWslCgroupCapLockedUserExecArgs(
  commandArgv: readonly string[],
  cgroupPath: string = DEFAULT_WSL_CGROUP_PATH,
): string[] {
  const safeCg = normalizeWslCgroupPath(cgroupPath);
  const cgroupDir = `/sys/fs/cgroup${safeCg}`;
  const procsFile = `${cgroupDir}/cgroup.procs`;
  const script =
    'cg_dir="$1"; cg_procs="$2"; shift 2; ' +
    'if [ -f /sys/fs/cgroup/cgroup.controllers ]; then ' +
    '[ -d "$cg_dir" ] || mkdir -p "$cg_dir" 2>/dev/null || true; ' +
    '[ -w "$cg_procs" ] && printf "%s\\n" "$$" > "$cg_procs" 2>/dev/null || true; ' +
    'fi; ' +
    'exec "$@"';
  return [
    '/bin/sh',
    '-c',
    script,
    'hi0-wsl-exec',
    cgroupDir,
    procsFile,
    ...buildGuestCapLockedUserExecArgs(commandArgv),
  ];
}

/**
 * Resolve `setpriv` binary path when running Hub in Linux `localMode` as root.
 */
export function resolveLocalSetprivBin(): string | null {
  if (process.platform !== 'linux') return null;
  if (typeof process.getuid === 'function' && process.getuid() !== 0) return null;
  if (existsSync('/usr/bin/setpriv')) return '/usr/bin/setpriv';
  if (existsSync('/bin/setpriv')) return '/bin/setpriv';
  return null;
}
