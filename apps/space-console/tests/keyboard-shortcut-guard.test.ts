import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldYieldGlobalShortcut } from '../src/lib/keyboard-shortcut-guard';

test('shouldYieldGlobalShortcut yields on defaultPrevented, IME composition, editable elements, captured containers, and dialogs', () => {
  const plainTarget = { tagName: 'DIV', getAttribute: () => null, closest: () => null };
  const emptyDoc = { activeElement: plainTarget, querySelector: () => null };

  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: plainTarget as unknown as EventTarget },
      { doc: emptyDoc },
    ),
    false,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: true, isComposing: false, target: plainTarget as unknown as EventTarget },
      { doc: emptyDoc },
    ),
    true,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: true, target: plainTarget as unknown as EventTarget },
      { doc: emptyDoc },
    ),
    true,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: plainTarget as unknown as EventTarget },
      { modalActive: true, doc: emptyDoc },
    ),
    true,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      {
        defaultPrevented: false,
        isComposing: false,
        target: { tagName: 'INPUT', getAttribute: () => null, closest: () => null } as unknown as EventTarget,
      },
      { doc: emptyDoc },
    ),
    true,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      {
        defaultPrevented: false,
        isComposing: false,
        target: {
          tagName: 'DIV',
          getAttribute: (k: string) => (k === 'data-keyboard-captured' ? 'true' : null),
          closest: () => null,
        } as unknown as EventTarget,
      },
      { doc: emptyDoc },
    ),
    true,
  );
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: plainTarget as unknown as EventTarget },
      {
        doc: {
          activeElement: plainTarget,
          querySelector: (sel: string) => (sel.includes('dialog') ? {} : null),
        },
      },
    ),
    true,
  );
});
