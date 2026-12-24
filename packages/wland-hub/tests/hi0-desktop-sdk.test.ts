import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DesktopCustomizationStore } from '@hi0/managed-agent';
import { InputArbiter } from '../src/arbiter.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import { getSdkQuickReference } from '../src/code-mode-sdk.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: 'python3',
    args: ['-u', '-c', runnerPyCode],
    env: process.env,
  };
}

test('hi0.desktop Python & JS SDK bridges inside hi0_execute grow, list, re-slot, remove, and clear live desktop widgets on host store', async () => {
  assert.match(getSdkQuickReference(), /hi0\.desktop\.list\/pin_ui\/pin_widget\/remove\/clear/);
  const recipeHits = searchCodeModeRecipes('desktop widget ricing intelligent-ui');
  assert.equal(recipeHits[0]?.id, 'desktop_intelligent_ui');

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-desktop-sdk-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const desktopStore = new DesktopCustomizationStore({ resolveRootDir: () => tmp });
    const notifications: number[] = [];
    const unsub = desktopStore.subscribe((next) => {
      notifications.push(next.widgets.length);
    });

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();
    const shellRuns = new ShellRunRegistry();
    const declaredOutputs = new DeclaredOutputsStore({ getSpaceDir: () => tmp });

    const runtime = createMcpRuntime({
      arbiter,
      workspaceDir: tmp,
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'test-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        ensureRunning: async () => ({
          runtime: 'apple-container',
          vmName: 'test-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        launchApp: async () => ({ ok: true, app: 'foot', pid: 100 }),
        reset: async () => ({
          runtime: 'apple-container',
          vmName: 'sdk-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        execShell: async () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          cwd: tmp,
          user: 'guiuser' as const,
        }),
      },
    });

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns,
      declaredOutputs,
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () => runtime,
      getDesktopCustomization: () => ({
        getDesktopCustomization: () => desktopStore.getState(),
        updateDesktopCustomization: (patch) => desktopStore.applyPatch(patch),
      }),
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: tmp,
        defaultSpaceDir: tmp,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    // 1. Python hi0_execute: Day-0 empty -> pin_ui -> pin_widget -> re-slot -> invalid pin_ui caught -> remove -> result
    const pyRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
initial = hi0.desktop.list()
assert initial["widgetCount"] == 0

hi0.desktop.pin_ui(
    "build-monitor",
    {
        "title": "Container Build Farm",
        "badge": "LIVE",
        "root": {
            "type": "stack",
            "children": [
                {"type": "slider", "stateKey": "jobs", "label": "Parallel Jobs", "min": 1, "max": 16, "defaultValue": 8},
                {"type": "metric", "label": "Est. Speedup", "expression": "jobs * 1.4", "unit": "x", "tone": "success"},
            ],
        },
    },
    slot="top-right",
    tone="dark",
)

hi0.desktop.pin_widget(
    "sys-telemetry",
    kind="system-stats",
    slot="top-left",
    tone="dark",
    title="Hi0 Wayland Kernel",
)

# Re-slot existing widget without losing its kind/title
hi0.desktop.pin_widget("sys-telemetry", slot="bottom-left")

# Invalid intelligent-ui payload must raise Hi0RpcError cleanly
caught_invalid = False
try:
    hi0.desktop.pin_widget("bad-ui", kind="intelligent-ui", ui={"not_a_node": True})
except hi0.Hi0RpcError as err:
    caught_invalid = (err.code == "INVALID_PARAMS")

after_two = hi0.desktop.list()
hi0.desktop.remove("sys-telemetry")
after_remove = hi0.desktop.list()

hi0.result({
    "initialCount": initial["widgetCount"],
    "twoCount": after_two["widgetCount"],
    "reslotted": [w["slot"] for w in after_two["widgets"] if w["id"] == "sys-telemetry"][0],
    "caughtInvalid": caught_invalid,
    "remainingIds": [w["id"] for w in after_remove["widgets"]],
})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );

    assert.equal(pyRes.ok, true, JSON.stringify(pyRes));
    const pyData = pyRes.data as { result?: Record<string, unknown> };
    assert.deepEqual(pyData.result, {
      initialCount: 0,
      twoCount: 2,
      reslotted: 'bottom-left',
      caughtInvalid: true,
      remainingIds: ['build-monitor'],
    });

    assert.equal(desktopStore.getState().widgets.length, 1);
    assert.equal(desktopStore.getState().widgets[0].id, 'build-monitor');
    assert.equal(desktopStore.getState().widgets[0].kind, 'intelligent-ui');
    assert.equal(desktopStore.getState().widgets[0].ui?.title, 'Container Build Farm');

    // 2. JavaScript hi0_execute: verify hi0.desktop.list() and hi0.desktop.clear() return to Day-0 purity
    const jsRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
const before = await hi0.desktop.list();
const cleared = await hi0.desktop.clear();
return { beforeCount: before.widgetCount, afterCount: cleared.widgetCount };
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(jsRes.ok, true, JSON.stringify(jsRes));
    const jsData = jsRes.data as { result?: Record<string, unknown> };
    assert.deepEqual(jsData.result, { beforeCount: 1, afterCount: 0 });
    assert.equal(desktopStore.getState().widgets.length, 0);
    assert.ok(
      notifications.length >= 4,
      'SSE store subscribers must be notified on every desktop mutation',
    );

    unsub();
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
