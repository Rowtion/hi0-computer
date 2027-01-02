import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

test('ESCAPE_PASS_THROUGH lets non-topmost SystemWindows yield Escape to the topmost open SystemWindow', async () => {
  const { createEscapeStack, ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH } = await import(
    '../src/lib/escape-stack'
  );
  const target = new EventTarget();
  const stack = createEscapeStack(target);
  const closed: string[] = [];
  let quickLookOpen = true;

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (quickLookOpen) return ESCAPE_PASS_THROUGH;
    closed.push('settings');
    unsubSettings();
    return true;
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    quickLookOpen = false;
    closed.push('quick-look');
    unsubQuickLook();
    return true;
  });

  const makeEsc = () => {
    const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
    Object.defineProperty(ev, 'key', { value: 'Escape' });
    return ev;
  };

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look']);

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look', 'settings']);
});
