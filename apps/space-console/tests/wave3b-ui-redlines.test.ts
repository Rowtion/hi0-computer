import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPassiveReadOnlyHighlight,
  resolveHostBrowserPointerHighlight,
} from '../src/components/host-browser-helpers';
import type { LiveActivityHighlight } from '../src/types/activity';

function makeHighlight(overrides: Partial<LiveActivityHighlight>): LiveActivityHighlight {
  return {
    actionId: 'act-1',
    x: 320,
    y: 200,
    width: 120,
    height: 40,
    space: 'viewport_logical',
    kind: 'click',
    ...overrides,
  };
}

test('isPassiveReadOnlyHighlight suppresses passive read/observe highlights and allows active actions', () => {
  assert.equal(isPassiveReadOnlyHighlight(null), false);
  assert.equal(isPassiveReadOnlyHighlight(undefined), false);

  // Passive read/observe highlights MUST be suppressed (zero passive blue reading trail)
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'inspect', tool: 'ui_act' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'ui_observe' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'hi0_screenshot' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'read_page' })), true);
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', summary: 'Reading page…' })),
    true,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(
      makeHighlight({ kind: 'move', summaryI18n: { key: 'managed.activity.browsing' } }),
    ),
    true,
  );

  // Real interaction highlights MUST remain visible
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'click', tool: 'ui_act', summary: 'Click Deploy' })),
    false,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'type', tool: 'ui_act', summary: 'Type query' })),
    false,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'drag', tool: 'ui_act', summary: 'Drag slider' })),
    false,
  );
});

test('resolveHostBrowserPointerHighlight filters passive reading highlights but preserves active click targets', () => {
  const passive = makeHighlight({
    windowKey: '__hi0_browser__',
    tool: 'ui_observe',
    kind: 'inspect',
    from: { x: 40, y: 40 },
    to: { x: 800, y: 600 },
    summary: 'Reading page…',
  });
  const resolvedPassive = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: passive,
    targetsNonBrowserWayland: false,
    hostBrowserCursor: null,
  });
  assert.equal(resolvedPassive, null);

  const activeClick = makeHighlight({
    windowKey: '__hi0_browser__',
    tool: 'ui_act',
    kind: 'click',
    summary: 'Click Deploy Build',
  });
  const resolvedClick = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: activeClick,
    targetsNonBrowserWayland: false,
    hostBrowserCursor: null,
  });
  assert.equal(resolvedClick, activeClick);
});
