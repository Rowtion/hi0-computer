#!/usr/bin/env bash
# End-to-end macOS Hi0.app runtime smoke test for Hi0 Computer.
# Mirrors scripts/e2e-win-smoke.ps1 and verifies:
#   1. Self-contained Hi0.app bundle layout (binary, Info.plist, bundled node, hub, MCP, console)
#   2. Launching Hi0.app with isolated HI0_DATA_DIR, HI0_HUB_PORT, HI0_HUB_SESSION_TOKEN ->
#      /api/status, root console HTML at /, HTTP 401 + authenticated /api/system/bootstrap
#   3. Single-instance flock guard (second Hi0 launch exits cleanly without disrupting first)
#   4. Bundled MCP stdio JSON-RPC (initialize + tools/list -> 4 Code Mode tools)
#   5. Clean Hub teardown on Hi0 exit (SIGTERM -> child node Hub shuts down promptly)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="${1:-${HI0_APP_DIR:-$ROOT_DIR/dist/Hi0.app}}"

if [[ ! -d "$APP_DIR" ]]; then
  echo "Error: Hi0.app bundle not found at $APP_DIR" >&2
  exit 1
fi

HI0_BIN="$APP_DIR/Contents/MacOS/Hi0"
INFO_PLIST="$APP_DIR/Contents/Info.plist"
RUNTIME_DIR="$APP_DIR/Contents/Resources/runtime"
BUNDLED_NODE="$RUNTIME_DIR/node"
BUNDLED_CLI="$RUNTIME_DIR/packages/wland-hub/dist/cli.js"
BUNDLED_HI0_CLI="$RUNTIME_DIR/packages/wland-hub/dist/hi0-cli.js"
BUNDLED_MCP="$RUNTIME_DIR/packages/mcp-server/dist/stdio.js"
BUNDLED_CONSOLE="$RUNTIME_DIR/apps/space-console/dist/index.html"

echo "E2E macOS Smoke Test using app bundle: $APP_DIR"

# 1. Verify bundled layout
echo "[1/5] Verifying self-contained Hi0.app layout..."
for required in \
  "$HI0_BIN" \
  "$INFO_PLIST" \
  "$BUNDLED_NODE" \
  "$BUNDLED_CLI" \
  "$BUNDLED_HI0_CLI" \
  "$BUNDLED_MCP" \
  "$BUNDLED_CONSOLE"
do
  if [[ ! -e "$required" ]]; then
    echo "Error: Expected bundled file missing: $required" >&2
    exit 1
  fi
done

for forbidden in \
  "$RUNTIME_DIR/packages/wland-hub/dist/dist" \
  "$RUNTIME_DIR/packages/mcp-server/dist/dist"
do
  if [[ -e "$forbidden" ]]; then
    echo "Error: Unexpected nested dist directory found: $forbidden" >&2
    exit 1
  fi
done
echo "  OK: Hi0.app self-contained runtime layout verified"

# Allocate isolated temporary data directory, ephemeral port, and session token
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hi0-mac-smoke.XXXXXX")"
DATA_DIR="$TMP_ROOT/data"
mkdir -p "$DATA_DIR"

HI0_PID=""
SECOND_PID=""

dump_hi0_logs() {
  local name path
  for name in hi0-shell.log hi0-hub.log; do
    path="$DATA_DIR/logs/$name"
    if [[ -f "$path" ]]; then
      echo "=== $name ==="
      tail -n 80 "$path" || true
    fi
  done
}

cleanup() {
  if [[ -n "$SECOND_PID" ]] && kill -0 "$SECOND_PID" 2>/dev/null; then
    kill -KILL "$SECOND_PID" 2>/dev/null || true
    wait "$SECOND_PID" 2>/dev/null || true
  fi
  if [[ -n "$HI0_PID" ]] && kill -0 "$HI0_PID" 2>/dev/null; then
    kill -TERM "$HI0_PID" 2>/dev/null || true
    sleep 1
    if kill -0 "$HI0_PID" 2>/dev/null; then
      kill -KILL "$HI0_PID" 2>/dev/null || true
    fi
    wait "$HI0_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

if [[ -n "${HI0_TEST_PORT:-}" ]]; then
  TEST_PORT="$HI0_TEST_PORT"
else
  TEST_PORT="$("$BUNDLED_NODE" -e '
    const net = require("node:net");
    function pick() {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        s.close(() => {
          if (port > 0 && port !== 1108 && port !== 17700) {
            process.stdout.write(String(port));
          } else {
            pick();
          }
        });
      });
    }
    pick();
  ')"
fi

TEST_SESSION_TOKEN="$("$BUNDLED_NODE" -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
STATUS_URL="http://127.0.0.1:${TEST_PORT}/api/status"
BOOTSTRAP_URL="http://127.0.0.1:${TEST_PORT}/api/system/bootstrap"
ROOT_URL="http://127.0.0.1:${TEST_PORT}/"

# 2. Launch Hi0.app on isolated port & data dir and verify Hub readiness + auth
echo "[2/5] Launching Hi0.app on ephemeral port $TEST_PORT (HI0_DATA_DIR=$DATA_DIR)..."
HI0_DATA_DIR="$DATA_DIR" \
HI0_HUB_PORT="$TEST_PORT" \
HI0_HUB_SESSION_TOKEN="$TEST_SESSION_TOKEN" \
HI0_VAULT_KEYFILE_ONLY="1" \
HI0_DISABLE_UPDATE_CHECK="1" \
  "$HI0_BIN" >"$TMP_ROOT/hi0-stdout.log" 2>"$TMP_ROOT/hi0-stderr.log" &
HI0_PID="$!"

STATUS_JSON=""
DEADLINE=$(( $(date +%s) + 35 ))
while [[ "$(date +%s)" -lt "$DEADLINE" ]]; do
  if ! kill -0 "$HI0_PID" 2>/dev/null; then
    wait "$HI0_PID" || true
    dump_hi0_logs
    echo "Error: Hi0 exited prematurely during startup" >&2
    exit 1
  fi
  if resp="$(curl -fsS --max-time 2 "$STATUS_URL" 2>/dev/null)"; then
    if "$BUNDLED_NODE" -e '
      const d = JSON.parse(process.argv[1]);
      process.exit(d && d.ok === true && d.control ? 0 : 1);
    ' "$resp" 2>/dev/null; then
      STATUS_JSON="$resp"
      break
    fi
  fi
  sleep 0.3
done

if [[ -z "$STATUS_JSON" ]]; then
  dump_hi0_logs
  echo "Error: Timed out waiting for Hi0 Hub at $STATUS_URL" >&2
  exit 1
fi

# Intentional: JavaScript template literal passed to node -e
# shellcheck disable=SC2016
"$BUNDLED_NODE" -e '
  const status = JSON.parse(process.argv[1]);
  if (status.vm?.runtime !== "apple-container") {
    throw new Error("Expected vm.runtime=apple-container on macOS, got " + JSON.stringify(status.vm?.runtime));
  }
  if (status.vm?.guestArch !== "arm64") {
    throw new Error("Expected vm.guestArch=arm64 on macOS arm64, got " + JSON.stringify(status.vm?.guestArch));
  }
  console.log(`  OK: /api/status healthy (runtime=${status.vm.runtime}, guestArch=${status.vm.guestArch}, control=${status.control.state})`);
' "$STATUS_JSON"

# Verify root console HTML at /
HTML_BODY_FILE="$TMP_ROOT/root.html"
HTML_STATUS="$(curl -sS --max-time 5 -o "$HTML_BODY_FILE" -w '%{http_code}' "$ROOT_URL")"
if [[ "$HTML_STATUS" != "200" ]] || ! grep -q '<div id="root"' "$HTML_BODY_FILE"; then
  dump_hi0_logs
  echo "Error: Unexpected console HTML response at / (HTTP $HTML_STATUS)" >&2
  exit 1
fi

# Verify unauthenticated /api/system/bootstrap returns HTTP 401
UNAUTH_STATUS="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BOOTSTRAP_URL")"
if [[ "$UNAUTH_STATUS" != "401" ]]; then
  dump_hi0_logs
  echo "Error: Expected unauthenticated /api/system/bootstrap to return HTTP 401, got $UNAUTH_STATUS" >&2
  exit 1
fi

# Verify authenticated /api/system/bootstrap returns HTTP 200 and expected macOS payload
BOOT_BODY_FILE="$TMP_ROOT/bootstrap.json"
BOOT_STATUS="$(curl -sS --max-time 5 -H "X-Hi0-Session-Token: $TEST_SESSION_TOKEN" -o "$BOOT_BODY_FILE" -w '%{http_code}' "$BOOTSTRAP_URL")"
if [[ "$BOOT_STATUS" != "200" ]]; then
  dump_hi0_logs
  echo "Error: Authenticated /api/system/bootstrap returned HTTP $BOOT_STATUS" >&2
  exit 1
fi

# Intentional: JavaScript template literal passed to node -e
# shellcheck disable=SC2016
"$BUNDLED_NODE" -e '
  const fs = require("node:fs");
  const bootResp = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const boot = bootResp.bootstrap || bootResp;
  if (bootResp.ok !== true || boot.runtimeEngine !== "apple-container" || boot.guestArch !== "arm64" || boot.runtimeImageFormat !== "oci") {
    throw new Error("Unexpected bootstrap payload: " + JSON.stringify(bootResp));
  }
  console.log(`  OK: Console HTML (200) + /api/system/bootstrap auth (401->200) & payload (engine=${boot.runtimeEngine}, format=${boot.runtimeImageFormat}, phase=${boot.phase})`);
' "$BOOT_BODY_FILE"

# 3. Single-instance flock lock verification
echo "[3/5] Verifying single-instance flock lock..."
HI0_DATA_DIR="$DATA_DIR" \
HI0_HUB_PORT="$TEST_PORT" \
HI0_HUB_SESSION_TOKEN="$TEST_SESSION_TOKEN" \
HI0_VAULT_KEYFILE_ONLY="1" \
HI0_DISABLE_UPDATE_CHECK="1" \
  "$HI0_BIN" >"$TMP_ROOT/hi0-second-stdout.log" 2>"$TMP_ROOT/hi0-second-stderr.log" &
SECOND_PID="$!"

SECOND_EXITED=0
SECOND_DEADLINE=$(( $(date +%s) + 8 ))
while [[ "$(date +%s)" -lt "$SECOND_DEADLINE" ]]; do
  if ! kill -0 "$SECOND_PID" 2>/dev/null; then
    SECOND_EXITED=1
    break
  fi
  sleep 0.2
done

if [[ "$SECOND_EXITED" -ne 1 ]]; then
  kill -KILL "$SECOND_PID" 2>/dev/null || true
  wait "$SECOND_PID" 2>/dev/null || true
  SECOND_PID=""
  dump_hi0_logs
  echo "Error: Second Hi0 instance did not exit under SingleInstanceLock" >&2
  exit 1
fi

set +e
wait "$SECOND_PID"
SECOND_RC=$?
set -e
SECOND_PID=""

if [[ "$SECOND_RC" -ne 0 ]]; then
  dump_hi0_logs
  echo "Error: Second Hi0 instance exited with non-zero status $SECOND_RC" >&2
  exit 1
fi

if ! kill -0 "$HI0_PID" 2>/dev/null; then
  dump_hi0_logs
  echo "Error: Primary Hi0 instance died while testing second instance" >&2
  exit 1
fi
echo "  OK: Second instance exited cleanly (rc=0); primary instance stayed alive"

# 4. Bundled MCP stdio JSON-RPC verification against live Hub
echo "[4/5] Verifying bundled MCP stdio server (initialize + tools/list)..."
MCP_OUT="$("$BUNDLED_NODE" -e '
  const { spawn } = require("node:child_process");
  const { createInterface } = require("node:readline");
  const child = spawn(process.execPath, [process.argv[1]], {
    env: { ...process.env, HI0_HUB_URL: process.argv[2] },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (pending.delete(id)) reject(new Error("Timeout waiting for " + method)); }, 6000);
  });
  (async () => {
    try {
      const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
      if (init?.result?.serverInfo?.name !== "hi0-computer") {
        throw new Error("Bad serverInfo: " + JSON.stringify(init));
      }
      const expectedTools = [
        "hi0_search",
        "hi0_execute",
        "hi0_screenshot",
        "human_takeover",
        "hi0_artifact_publish",
        "hi0_artifact_read",
        "hi0_artifact_check",
        "hi0_artifact_data",
      ];
      const list = await rpc(2, "tools/list");
      const actualTools = (list?.result?.tools ?? []).map((t) => t?.name);
      const missing = expectedTools.filter((name) => !actualTools.includes(name));
      const extra = actualTools.filter((name) => !expectedTools.includes(name));
      if (actualTools.length !== expectedTools.length || missing.length > 0 || extra.length > 0) {
        throw new Error(
          "Expected " + expectedTools.length + " external MCP tools (" + expectedTools.join(", ") + "), got " +
          actualTools.length + " (" + actualTools.join(", ") + ")" +
          (missing.length > 0 ? "; missing: " + missing.join(", ") : "") +
          (extra.length > 0 ? "; unexpected: " + extra.join(", ") : ""),
        );
      }
      console.log("MCP_E2E_OK tools=" + actualTools.length);
    } finally {
      rl.close();
      child.kill();
    }
  })().catch((err) => { console.error(err); process.exit(1); });
' "$BUNDLED_MCP" "http://127.0.0.1:${TEST_PORT}")"

if [[ "$MCP_OUT" != *"MCP_E2E_OK tools=8"* ]]; then
  dump_hi0_logs
  echo "Error: Bundled MCP stdio smoke test failed: $MCP_OUT" >&2
  exit 1
fi
echo "  OK: $MCP_OUT"

# 5. Clean Hub teardown on Hi0 exit
echo "[5/5] Verifying child node Hub shuts down cleanly when Hi0 exits..."
kill -TERM "$HI0_PID" 2>/dev/null || true

HI0_EXITED=0
TERM_DEADLINE=$(( $(date +%s) + 10 ))
while [[ "$(date +%s)" -lt "$TERM_DEADLINE" ]]; do
  if ! kill -0 "$HI0_PID" 2>/dev/null; then
    HI0_EXITED=1
    break
  fi
  sleep 0.2
done

if [[ "$HI0_EXITED" -ne 1 ]]; then
  dump_hi0_logs
  kill -KILL "$HI0_PID" 2>/dev/null || true
  wait "$HI0_PID" 2>/dev/null || true
  HI0_PID=""
  echo "Error: Hi0 process did not exit after SIGTERM" >&2
  exit 1
fi

HI0_EXIT_CODE=0
wait "$HI0_PID" || HI0_EXIT_CODE=$?
HI0_PID=""
if [[ "$HI0_EXIT_CODE" -ne 0 ]]; then
  dump_hi0_logs
  echo "Error: Hi0 exited with status $HI0_EXIT_CODE after SIGTERM (expected 0)" >&2
  exit 1
fi

if curl -fsS --max-time 1 "$STATUS_URL" >/dev/null 2>&1; then
  dump_hi0_logs
  echo "Error: Child Hub on port $TEST_PORT was still responding after Hi0 exited!" >&2
  exit 1
fi

SHELL_LOG="$DATA_DIR/logs/hi0-shell.log"
if [[ ! -f "$SHELL_LOG" ]] || ! grep -Fq "applicationWillTerminate" "$SHELL_LOG"; then
  dump_hi0_logs
  echo "Error: Expected applicationWillTerminate in $SHELL_LOG after SIGTERM" >&2
  exit 1
fi

echo "  OK: Hi0 exited cleanly (status 0) with synchronous Hub teardown"
echo "ALL MACOS E2E SMOKE CHECKS PASSED!"
