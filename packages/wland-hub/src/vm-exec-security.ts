import { existsSync } from 'node:fs';

export const GUEST_USER_UID = 1000;
export const GUEST_USER_GID = 1000;
export const GUEST_USER_NAME = 'guiuser';
export const GUEST_USER_HOME = '/home/guiuser';
export const GUEST_USER_DROPPED_CAPS = '-net_admin,-net_raw,-sys_admin';
export const DEFAULT_WSL_CGROUP_PATH = '/hi0-computer';

/**
 * Capability- and privilege-locked user transition argv executed from container root.
 *
 * Strips `CAP_NET_ADMIN`, `CAP_NET_RAW`, and `CAP_SYS_ADMIN` from both the
 * inheritable set and the kernel capability bounding set (`CapBnd`) AND sets
 * `--no-new-privs` (`PR_SET_NO_NEW_PRIVS`). Because both `CapBnd` reduction and
 * `no_new_privs` are irreversible for the process and all descendants, guest
 * processes cannot transition to UID 0 via setuid binaries (`sudo`/`su`) or
 * regain dropped capabilities, ensuring confinement under both `cgroupv2` and
 * `uid-fallback` egress rules.
 */
export const GUEST_SETPRIV_ARGS: readonly string[] = [
  'setpriv',
  `--reuid=${GUEST_USER_UID}`,
  `--regid=${GUEST_USER_GID}`,
  '--init-groups',
  '--no-new-privs',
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
 * 2. Transitions via `setpriv` to UID/GID 1000 with `--init-groups`,
 *    `--no-new-privs`, and drops `net_admin`, `net_raw`, and `sys_admin` from
 *    `inh-caps` and `bounding-set`, then execs `commandArgv`.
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
 * WSL 2 cgroupv2- and namespace-confined guest command wrapper executed via `wsl.exe -u root`.
 *
 * Enters `/sys/fs/cgroup<cgroupPath>/cgroup.procs` (if cgroupv2 is active),
 * unshares private mount and cgroup namespaces (`--propagation slave`), and
 * remounts `/sys/fs/cgroup` read-only rooted at `<cgroupPath>` BEFORE `exec`ing
 * `/usr/bin/env ... setpriv --no-new-privs ...`. This ensures `shell_exec`,
 * Code Mode, and all descendants cannot see or write the host root
 * `cgroup.procs` and share the exact same egress firewall confinement as the
 * guest session without affecting other user WSL 2 distros.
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
    'if command -v unshare >/dev/null 2>&1; then ' +
    'exec unshare --mount --cgroup --propagation slave -- /bin/sh -c ' +
    "'mount -t cgroup2 -o ro,nosuid,nodev,noexec cgroup2 /sys/fs/cgroup 2>/dev/null " +
    '|| (mount -t cgroup2 -o nosuid,nodev,noexec cgroup2 /sys/fs/cgroup 2>/dev/null && mount -o remount,ro /sys/fs/cgroup 2>/dev/null) ' +
    "|| mount -o remount,ro /sys/fs/cgroup 2>/dev/null || true; exec \"$@\"' " +
    'hi0-wsl-ns "$@"; ' +
    'fi; ' +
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
