import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ControlState, McpToolName, ToolResponse } from '@hi0/protocol';
import { DEMO_SCENARIOS, DemoDirector } from '../src/demo-director.js';
import { createHubServer } from '../src/server.js';

function createMockDirector(options?: { triggerTakeoverOnPrompt?: boolean }) {
  const calls: Array<{ tool: McpToolName; input: Record<string, unknown> }> = [];
  let control: { state: ControlState; epoch: number; locked: boolean } = {
    state: 'HUMAN_TAKEOVER',
    epoch: 1,
    locked: false,
  };
  let yieldedCount = 0;
  let takeoverTriggered = false;
  const seenStatuses = new Set<string>();

  const director = new DemoDirector({
    fastMode: true,
    getControlSnapshot: () => control,
    handbackToAgent: () => {
      control = {
        ...control,
        state: 'AGENT_CONTROL',
        locked: false,
        epoch: control.epoch + 1,
      };
    },
    yieldToHumanIdle: () => {
      yieldedCount += 1;
      control = {
        ...control,
        state: 'HUMAN_TAKEOVER',
        locked: false,
        epoch: control.epoch + 1,
      };
    },
    onStateChange: (snap) => {
      seenStatuses.add(snap.status);
      if (
        options?.triggerTakeoverOnPrompt &&
        !takeoverTriggered &&
        (snap.status === 'takeover_prompt' || (snap.status === 'running' && snap.stepIndex >= 2))
      ) {
        takeoverTriggered = true;
        control = {
          ...control,
          state: 'HUMAN_TAKEOVER',
          locked: true,
          epoch: control.epoch + 1,
        };
        setTimeout(() => {
          control = {
            ...control,
            state: 'AGENT_CONTROL',
            locked: false,
            epoch: control.epoch + 1,
          };
        }, 60);
      }
    },
    runTool: async (tool, input): Promise<ToolResponse<unknown>> => {
      calls.push({ tool, input });
      if (tool === 'app_list') {
        return {
          ok: true,
          epoch: control.epoch,
          controlState: control.state,
          data: {
            windows: [
              {
                windowId: 'win-1',
                appId: 'chromium',
                title: 'Draw & Guess',
                bounds: { x: 80, y: 40, width: 1000, height: 680 },
              },
              {
                windowId: 'win-2',
                appId: 'org.gimp.GIMP',
                title: 'rainbow-cat.png - GIMP',
                bounds: { x: 80, y: 40, width: 1000, height: 680 },
              },
              {
                windowId: 'win-3',
                appId: 'libreoffice-writer',
                title: 'Untitled 1 - LibreOffice Writer',
                bounds: { x: 80, y: 40, width: 1000, height: 680 },
              },
              {
                windowId: 'win-4',
                appId: 'libreoffice-calc',
                title: 'WeeklySales.xlsx - LibreOffice Calc',
                bounds: { x: 80, y: 40, width: 1000, height: 680 },
              },
              {
                windowId: 'win-5',
                appId: 'code',
                title: 'greeting.ts - hi0-demo-app - Visual Studio Code',
                bounds: { x: 80, y: 40, width: 1000, height: 680 },
              },
            ],
          },
        };
      }
      if (tool === 'ui_observe') {
        return {
          ok: true,
          epoch: control.epoch,
          controlState: control.state,
          data: {
            nodes: [
              { ref: '@e1', role: 'canvas', name: 'board', bounds: { x: 140, y: 120, width: 820, height: 480 } },
              { ref: '@e2', role: 'button', name: 'Blue', bounds: { x: 160, y: 620, width: 24, height: 24 } },
              { ref: '@e3', role: 'menu', name: 'Colors', bounds: { x: 200, y: 60, width: 50, height: 24 } },
              { ref: '@e4', role: 'menuitem', name: 'Brightness-Contrast...', bounds: { x: 200, y: 120, width: 160, height: 24 } },
              { ref: '@e5', role: 'spinbutton', name: 'Brightness', bounds: { x: 400, y: 200, width: 80, height: 24 } },
              { ref: '@e6', role: 'button', name: 'OK', bounds: { x: 450, y: 300, width: 64, height: 28 } },
              { ref: '@e7', role: 'menu', name: 'Insert', bounds: { x: 180, y: 60, width: 50, height: 24 } },
              { ref: '@e8', role: 'menuitem', name: 'Chart...', bounds: { x: 180, y: 140, width: 90, height: 24 } },
              { ref: '@e9', role: 'button', name: 'Finish', bounds: { x: 500, y: 420, width: 70, height: 28 } },
              { ref: '@e10', role: 'menu', name: 'Image', bounds: { x: 150, y: 60, width: 50, height: 24 } },
              { ref: '@e11', role: 'menu', name: 'Transform', bounds: { x: 150, y: 120, width: 90, height: 24 } },
              { ref: '@e12', role: 'menuitem', name: 'Flip Horizontally', bounds: { x: 240, y: 120, width: 120, height: 24 } },
              { ref: '@e13', role: 'button', name: 'Run Live Check', bounds: { x: 240, y: 360, width: 140, height: 40 } },
            ],
          },
        };
      }
      return { ok: true, epoch: control.epoch, controlState: control.state, data: { ok: true } };
    },
  });

  return { director, calls, seenStatuses, getYielded: () => yieldedCount };
}

async function waitForCompletion(director: DemoDirector, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = director.getSnapshot();
    if (snap.status === 'completed' || snap.status === 'error') return snap;
    await new Promise((r) => setTimeout(r, 15));
  }
  return director.getSnapshot();
}

test('DemoDirector executes all 4 flagship scenarios cleanly and yields control back to human', async () => {
  const { director, calls, getYielded } = createMockDirector();
  for (const s of DEMO_SCENARIOS) {
    await director.start(s.id);
    const done = await waitForCompletion(director);
    assert.equal(done.status, 'completed', `scenario ${s.id} should complete cleanly (${done.error ?? ''})`);
    assert.ok(done.completedIds.includes(s.id));
  }
  assert.equal(director.getSnapshot().completedIds.length, 4);
  assert.ok(getYielded() >= 4);
  assert.ok(calls.some((c) => c.tool === 'app_launch' && String(c.input.app).includes('excalidraw.com')));
  assert.ok(calls.some((c) => c.tool === 'ui_pointer' && c.input.action === 'drag'));
  assert.ok(calls.some((c) => c.tool === 'ui_pointer' && c.input.action === 'stroke'));
  assert.ok(calls.some((c) => c.tool === 'app_launch' && c.input.app === 'gimp'));
  assert.ok(calls.some((c) => c.tool === 'app_launch' && c.input.app === 'libreoffice-calc'));
  assert.ok(calls.some((c) => c.tool === 'app_launch' && c.input.app === 'vscode'));
  assert.ok(calls.some((c) => c.tool === 'app_launch' && String(c.input.app).includes('hi0-demo-app/index.html')));
});

test('DemoDirector handles mid-scenario human takeover and resumes seamlessly after handback', async () => {
  const { director, seenStatuses, getYielded } = createMockDirector({
    triggerTakeoverOnPrompt: true,
  });
  await director.start('vscode-takeover');
  const done = await waitForCompletion(director, 5000);
  assert.equal(done.status, 'completed', done.error ?? '');
  assert.ok(seenStatuses.has('human_takeover'));
  assert.ok(getYielded() >= 1);
});

test('DemoDirector.stop() cancels an in-flight tool immediately and never resumes', async () => {
  let control: { state: ControlState; epoch: number; locked: boolean } = {
    state: 'HUMAN_TAKEOVER',
    epoch: 1,
    locked: false,
  };
  let yielded = 0;
  const callsAfterStop: McpToolName[] = [];
  let stopped = false;
  let resolveSlowTool: (() => void) | null = null;

  const director = new DemoDirector({
    fastMode: true,
    getControlSnapshot: () => control,
    handbackToAgent: () => {
      control = { ...control, state: 'AGENT_CONTROL', locked: false, epoch: control.epoch + 1 };
    },
    yieldToHumanIdle: () => {
      yielded += 1;
      control = { ...control, state: 'HUMAN_TAKEOVER', locked: false, epoch: control.epoch + 1 };
    },
    runTool: async (tool): Promise<ToolResponse<unknown>> => {
      if (stopped) callsAfterStop.push(tool);
      if (tool === 'app_launch') {
        await new Promise<void>((r) => {
          resolveSlowTool = r;
        });
      }
      return { ok: true, epoch: control.epoch, controlState: control.state, data: { windows: [] } };
    },
  });

  await director.start('draw-relay');
  await new Promise((r) => setTimeout(r, 30));
  stopped = true;
  const stoppedSnap = director.stop();
  assert.equal(stoppedSnap.status, 'idle');
  assert.ok(yielded >= 1);

  // Even when the previously in-flight tool resolves later, the stopped replay must NEVER resume!
  (resolveSlowTool as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(director.getSnapshot().status, 'idle');
  assert.deepEqual(callsAfterStop, []);
});

test('Hub HTTP endpoints expose /api/demo/scenarios strictly in demoMode', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-demo-dir-'));
  const demoHub = await createHubServer({
    port: 0,
    baseDataDir: join(baseDir, 'demo'),
    workspaceDir: join(baseDir, 'demo-ws'),
    demoMode: true,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
  });
  const normalHub = await createHubServer({
    port: 0,
    baseDataDir: join(baseDir, 'normal'),
    workspaceDir: join(baseDir, 'normal-ws'),
    demoMode: false,
  });
  try {
    const demoAuth = { 'X-Hi0-Session-Token': demoHub.sessionToken };
    const normalAuth = { 'X-Hi0-Session-Token': normalHub.sessionToken };

    const okRes = await fetch(`${demoHub.url}/api/demo/scenarios`, { headers: demoAuth });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { ok: boolean; scenarios: Array<{ id: string }> };
    assert.equal(body.ok, true);
    assert.deepEqual(
      body.scenarios.map((s) => s.id),
      ['draw-relay', 'gimp-to-writer', 'calc-to-writer', 'vscode-takeover'],
    );

    // Starting a scenario when HUMAN_TAKEOVER is held by local-console must handback cleanly (never 500)
    const runRes = await fetch(`${demoHub.url}/api/demo/scenarios/draw-relay/run`, {
      method: 'POST',
      headers: demoAuth,
    });
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as { ok: boolean; status: string };
    assert.equal(runBody.ok, true);
    assert.equal(runBody.status, 'running');
    await fetch(`${demoHub.url}/api/demo/scenarios/stop`, { method: 'POST', headers: demoAuth });

    const badRes = await fetch(`${demoHub.url}/api/demo/scenarios/nope/run`, {
      method: 'POST',
      headers: demoAuth,
    });
    assert.equal(badRes.status, 400);

    const blockedRes = await fetch(`${normalHub.url}/api/demo/scenarios`, { headers: normalAuth });
    assert.equal(blockedRes.status, 403);
  } finally {
    await demoHub.close();
    await normalHub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
