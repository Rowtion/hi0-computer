import { dirname, join } from 'node:path';

export const EXPECTED_APPLE_TEAM_ID = 'DCPB7FM7QK';
export const EXPECTED_BUNDLE_IDENTIFIER = 'app.hi0.space';

const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_IDENTIFIER_RE = /^[A-Za-z0-9.-]+$/;

const DEFAULT_GRACE_WAIT_ITERATIONS = 50;
const DEFAULT_TERM_WAIT_ITERATIONS = 100;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveWaitIterations(
  graceWaitIterations: number | undefined,
  termWaitIterations: number | undefined,
  label: string,
): { grace: number; term: number } {
  const grace = graceWaitIterations ?? DEFAULT_GRACE_WAIT_ITERATIONS;
  const term = termWaitIterations ?? DEFAULT_TERM_WAIT_ITERATIONS;
  if (!Number.isInteger(grace) || grace < 1) {
    throw new Error(`Invalid graceWaitIterations for ${label} update script: ${grace}`);
  }
  if (!Number.isInteger(term) || term < 1) {
    throw new Error(`Invalid termWaitIterations for ${label} update script: ${term}`);
  }
  return { grace, term };
}

export function buildMacAtomicSwapScript(params: {
  stagedAppPath: string;
  targetAppPath: string;
  stagingRootDir: string;
  shellPid: number | null;
  expectedTeamId?: string;
  expectedBundleId?: string;
  graceWaitIterations?: number;
  termWaitIterations?: number;
}): string {
  const expectedTeamId = params.expectedTeamId ?? EXPECTED_APPLE_TEAM_ID;
  const expectedBundleId = params.expectedBundleId ?? EXPECTED_BUNDLE_IDENTIFIER;
  if (!APPLE_TEAM_ID_RE.test(expectedTeamId)) {
    throw new Error(`Invalid Apple Team ID for macOS update script: ${expectedTeamId}`);
  }
  if (!BUNDLE_IDENTIFIER_RE.test(expectedBundleId)) {
    throw new Error(`Invalid Bundle Identifier for macOS update script: ${expectedBundleId}`);
  }
  const { grace: graceWaitIterations, term: termWaitIterations } = resolveWaitIterations(
    params.graceWaitIterations,
    params.termWaitIterations,
    'macOS',
  );

  const staged = shellQuote(params.stagedAppPath);
  const target = shellQuote(params.targetAppPath);
  const backup = shellQuote(`${params.targetAppPath}.hi0-prev`);
  const targetDir = shellQuote(dirname(params.targetAppPath));
  const stagingRoot = shellQuote(params.stagingRootDir);
  const teamId = shellQuote(expectedTeamId);
  const bundleId = shellQuote(expectedBundleId);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? String(params.shellPid)
      : '';

  return `#!/bin/sh
set -u
SHELL_PID=${shellQuote(pid)}
STAGED=${staged}
TARGET=${target}
BACKUP=${backup}
TARGET_DIR=${targetDir}
STAGING_ROOT=${stagingRoot}
EXPECTED_TEAM_ID=${teamId}
EXPECTED_BUNDLE_ID=${bundleId}
SCRIPT_PATH=$0
SCRIPT_DIR=$(dirname "$SCRIPT_PATH")
BACKUP_CREATED=0

is_shell_running() {
  [ -n "$SHELL_PID" ] && kill -0 "$SHELL_PID" 2>/dev/null
}

wait_for_shell_exit() {
  max_iter=$1
  i=0
  while [ "$i" -lt "$max_iter" ]; do
    if ! is_shell_running; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  ! is_shell_running
}

cleanup_and_recover() {
  exit_code=$?
  trap - EXIT HUP INT TERM

  if [ "$exit_code" -ne 0 ] && [ "$BACKUP_CREATED" -eq 1 ] && [ -e "$BACKUP" ]; then
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
  fi

  rm -rf "$STAGING_ROOT" 2>/dev/null || true

  if [ -d "$TARGET" ] && [ -f "$TARGET/Contents/Info.plist" ] && ! is_shell_running; then
    /usr/bin/open -n "$TARGET" --args --show-window >/dev/null 2>&1 || true
  fi

  rm -f "$SCRIPT_PATH" 2>/dev/null || true
  case "$(basename "$SCRIPT_DIR")" in
    hi0-apply-*)
      rm -rf "$SCRIPT_DIR" 2>/dev/null || true
      ;;
  esac

  exit "$exit_code"
}

trap cleanup_and_recover EXIT
trap 'exit 1' HUP INT TERM

# Stage 1: Grace wait for hi0QuitForUpdate to terminate Hi0.app cleanly
if is_shell_running; then
  wait_for_shell_exit ${graceWaitIterations} || true
fi

# Stage 2: Escalate with SIGTERM and wait a second bounded window
if is_shell_running; then
  kill -TERM "$SHELL_PID" 2>/dev/null || true
  wait_for_shell_exit ${termWaitIterations} || true
fi

# Abort before mutating TARGET or prompting for administrator privileges if shell is still alive
if is_shell_running; then
  exit 1
fi

if [ ! -d "$STAGED" ]; then
  exit 1
fi

if [ -w "$TARGET_DIR" ] && [ -w "$TARGET" ]; then
  rm -rf "$BACKUP" || exit 1
  BACKUP_CREATED=1
  if mv "$TARGET" "$BACKUP"; then
    if mv "$STAGED" "$TARGET"; then
      rm -rf "$BACKUP"
      BACKUP_CREATED=0
    else
      rm -rf "$TARGET" 2>/dev/null || true
      mv "$BACKUP" "$TARGET" 2>/dev/null || true
      exit 1
    fi
  else
    exit 1
  fi
else
  /usr/bin/osascript - "$STAGED" "$TARGET" "$BACKUP" "$TARGET_DIR" "$EXPECTED_TEAM_ID" "$EXPECTED_BUNDLE_ID" <<'APPLESCRIPT' || exit 1
on run argv
  set qStaged to quoted form of (item 1 of argv)
  set qTarget to quoted form of (item 2 of argv)
  set qBackup to quoted form of (item 3 of argv)
  set qTargetDir to quoted form of (item 4 of argv)
  set qTeamId to quoted form of (item 5 of argv)
  set qBundleId to quoted form of (item 6 of argv)
  set swapCmd to "set -e" & linefeed
  set swapCmd to swapCmd & "umask 077" & linefeed
  set swapCmd to swapCmd & "STAGED=" & qStaged & linefeed
  set swapCmd to swapCmd & "TARGET=" & qTarget & linefeed
  set swapCmd to swapCmd & "BACKUP=" & qBackup & linefeed
  set swapCmd to swapCmd & "TARGET_DIR=" & qTargetDir & linefeed
  set swapCmd to swapCmd & "EXPECTED_TEAM_ID=" & qTeamId & linefeed
  set swapCmd to swapCmd & "EXPECTED_BUNDLE_ID=" & qBundleId & linefeed
  set swapCmd to swapCmd & "[ ! -L \\"$STAGED\\" ] && [ -d \\"$STAGED\\" ]" & linefeed
  set swapCmd to swapCmd & "ROOT_STAGE=$(/usr/bin/mktemp -d \\"$TARGET_DIR/.hi0-root-stage.XXXXXX\\")" & linefeed
  set swapCmd to swapCmd & "trap 'rm -rf \\"$ROOT_STAGE\\"' EXIT" & linefeed
  set swapCmd to swapCmd & "trap 'exit 1' HUP INT TERM" & linefeed
  set swapCmd to swapCmd & "chmod 700 \\"$ROOT_STAGE\\"" & linefeed
  set swapCmd to swapCmd & "chown root:wheel \\"$ROOT_STAGE\\"" & linefeed
  set swapCmd to swapCmd & "ROOT_APP=\\"$ROOT_STAGE/Hi0.app\\"" & linefeed
  set swapCmd to swapCmd & "/usr/bin/ditto \\"$STAGED\\" \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "chown -R root:wheel \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "[ -f \\"$ROOT_APP/Contents/Info.plist\\" ]" & linefeed
  set swapCmd to swapCmd & "/usr/bin/codesign --verify --deep --strict \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "CS_INFO=$(/usr/bin/codesign -dvv \\"$ROOT_APP\\" 2>&1)" & linefeed
  set swapCmd to swapCmd & "printf '%s\\\\n' \\"$CS_INFO\\" | /usr/bin/grep -Fqx -- \\"Identifier=$EXPECTED_BUNDLE_ID\\"" & linefeed
  set swapCmd to swapCmd & "printf '%s\\\\n' \\"$CS_INFO\\" | /usr/bin/grep -Fqx -- \\"TeamIdentifier=$EXPECTED_TEAM_ID\\"" & linefeed
  set swapCmd to swapCmd & "/usr/sbin/spctl -a -vvv -t exec \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "rm -rf \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "mv \\"$TARGET\\" \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "if mv \\"$ROOT_APP\\" \\"$TARGET\\"; then" & linefeed
  set swapCmd to swapCmd & "  rm -rf \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "else" & linefeed
  set swapCmd to swapCmd & "  rm -rf \\"$TARGET\\" 2>/dev/null || true" & linefeed
  set swapCmd to swapCmd & "  mv \\"$BACKUP\\" \\"$TARGET\\" 2>/dev/null || true" & linefeed
  set swapCmd to swapCmd & "  exit 1" & linefeed
  set swapCmd to swapCmd & "fi"
  do shell script swapCmd with administrator privileges
end run
APPLESCRIPT
fi

exit 0
`;
}

export function buildLinuxAtomicSwapScript(params: {
  stagedAppPath: string;
  targetAppPath: string;
  stagingRootDir: string;
  shellPid: number | null;
  targetKind: 'appimage' | 'directory';
  launchRelPath?: string | null;
  graceWaitIterations?: number;
  termWaitIterations?: number;
}): string {
  const { grace: graceWaitIterations, term: termWaitIterations } = resolveWaitIterations(
    params.graceWaitIterations,
    params.termWaitIterations,
    'Linux',
  );

  const staged = shellQuote(params.stagedAppPath);
  const target = shellQuote(params.targetAppPath);
  const backup = shellQuote(`${params.targetAppPath}.hi0-prev`);
  const targetDir = shellQuote(dirname(params.targetAppPath));
  const stagingRoot = shellQuote(params.stagingRootDir);
  const launchTarget =
    params.targetKind === 'appimage'
      ? params.targetAppPath
      : join(params.targetAppPath, params.launchRelPath || 'hi0');
  const launchBin = shellQuote(launchTarget);
  const targetKind = shellQuote(params.targetKind);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? String(params.shellPid)
      : '';

  return `#!/bin/sh
set -u
SHELL_PID=${shellQuote(pid)}
STAGED=${staged}
TARGET=${target}
BACKUP=${backup}
TARGET_DIR=${targetDir}
STAGING_ROOT=${stagingRoot}
TARGET_KIND=${targetKind}
LAUNCH_BIN=${launchBin}
SCRIPT_PATH=$0
SCRIPT_DIR=$(dirname "$SCRIPT_PATH")
LOCAL_STAGE=''
BACKUP_CREATED=0

is_shell_running() {
  [ -n "$SHELL_PID" ] && kill -0 "$SHELL_PID" 2>/dev/null
}

wait_for_shell_exit() {
  max_iter=$1
  i=0
  while [ "$i" -lt "$max_iter" ]; do
    if ! is_shell_running; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  ! is_shell_running
}

cleanup_and_recover() {
  exit_code=$?
  trap - EXIT HUP INT TERM

  if [ "$exit_code" -ne 0 ] && [ "$BACKUP_CREATED" -eq 1 ] && [ -e "$BACKUP" ]; then
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
  fi

  if [ -n "$LOCAL_STAGE" ]; then
    rm -rf "$LOCAL_STAGE" 2>/dev/null || true
  fi
  rm -rf "$STAGING_ROOT" 2>/dev/null || true

  if [ -f "$LAUNCH_BIN" ]; then
    chmod +x "$LAUNCH_BIN" 2>/dev/null || true
  fi

  if [ "\${HI0_SKIP_RELAUNCH:-0}" != "1" ] && [ -x "$LAUNCH_BIN" ] && ! is_shell_running; then
    nohup "$LAUNCH_BIN" --show-window </dev/null >/dev/null 2>&1 &
  fi

  rm -f "$SCRIPT_PATH" 2>/dev/null || true
  case "$(basename "$SCRIPT_DIR")" in
    hi0-apply-*)
      rm -rf "$SCRIPT_DIR" 2>/dev/null || true
      ;;
  esac

  exit "$exit_code"
}

trap cleanup_and_recover EXIT
trap 'exit 1' HUP INT TERM

# Stage 1: Grace wait for the running Hi0 app to exit cleanly
if is_shell_running; then
  wait_for_shell_exit ${graceWaitIterations} || true
fi

# Stage 2: Escalate with SIGTERM and wait a second bounded window
if is_shell_running; then
  kill -TERM "$SHELL_PID" 2>/dev/null || true
  wait_for_shell_exit ${termWaitIterations} || true
fi

# Abort before mutating TARGET if shell is still alive
if is_shell_running; then
  exit 1
fi

if [ "$TARGET_KIND" = "directory" ]; then
  if [ ! -d "$STAGED" ]; then
    exit 1
  fi
else
  if [ ! -f "$STAGED" ]; then
    exit 1
  fi
fi

# Never prompt for root elevation on Linux; require user-writable target and parent directory
if [ ! -w "$TARGET_DIR" ] || [ ! -w "$TARGET" ]; then
  exit 1
fi

# If staging fell back outside TARGET_DIR (potentially cross-filesystem), stage into
# a hidden sibling directory in TARGET_DIR before moving TARGET to BACKUP so the swap
# stays an atomic same-filesystem rename.
SWAP_SRC="$STAGED"
if [ "$(dirname "$STAGING_ROOT")" != "$TARGET_DIR" ]; then
  LOCAL_STAGE=$(mktemp -d "$TARGET_DIR/.hi0-linux-swap-stage.XXXXXX") || exit 1
  SWAP_SRC="$LOCAL_STAGE/$(basename "$STAGED")"
  if [ "$TARGET_KIND" = "directory" ]; then
    cp -RPp "$STAGED" "$SWAP_SRC" || exit 1
  else
    cp -p "$STAGED" "$SWAP_SRC" || exit 1
  fi
fi

rm -rf "$BACKUP" || exit 1
BACKUP_CREATED=1
if mv "$TARGET" "$BACKUP"; then
  if mv "$SWAP_SRC" "$TARGET"; then
    rm -rf "$BACKUP"
    BACKUP_CREATED=0
  else
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
    exit 1
  fi
else
  exit 1
fi

if [ -f "$LAUNCH_BIN" ]; then
  chmod +x "$LAUNCH_BIN" 2>/dev/null || true
fi

exit 0
`;
}
