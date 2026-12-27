import assert from 'node:assert/strict';
import test from 'node:test';
import { attachGlassPointerListeners } from '../src/components/liquid-glass/glass-layer';

type PointerListener = (event: PointerEvent) => void;

class MockPointerTarget {
  private listeners = new Map<string, Set<PointerListener>>();
  addCount = 0;
  removeCount = 0;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    this.addCount += 1;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as PointerListener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    this.removeCount += 1;
    this.listeners.get(type)?.delete(listener as PointerListener);
  }

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  dispatch(type: string, event: Partial<PointerEvent> = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event as PointerEvent);
    }
  }
}

function createHarness(opts: { swell: boolean; disabled?: boolean }) {
  const target = new MockPointerTarget();
  let disabled = opts.disabled ?? false;
  let pressed = false;
  let hovered = false;
  let wakeCalls = 0;
  let dirtyCalls = 0;

  const detach = attachGlassPointerListeners({
    target: target as unknown as Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>,
    swell: opts.swell,
    isDisabled: () => disabled,
    getPressed: () => pressed,
    setPressed: (value) => {
      pressed = value;
    },
    getHovered: () => hovered,
    setHovered: (value) => {
      hovered = value;
    },
    onWake: () => {
      wakeCalls += 1;
    },
    onDirty: () => {
      dirtyCalls += 1;
    },
  });

  return {
    target,
    detach,
    setDisabled(next: boolean) {
      disabled = next;
    },
    get pressed() {
      return pressed;
    },
    get hovered() {
      return hovered;
    },
    get wakeCalls() {
      return wakeCalls;
    },
    get dirtyCalls() {
      return dirtyCalls;
    },
    resetCounts() {
      wakeCalls = 0;
      dirtyCalls = 0;
    },
  };
}

test('swell={false} skips pointer listener registration and never wakes or dirties on pointer events', () => {
  const h = createHarness({ swell: false });

  assert.equal(h.target.addCount, 0, 'No pointer listeners should be attached when swell is false');
  assert.equal(h.target.listenerCount(), 0);

  h.target.dispatch('pointerenter', { pointerType: 'mouse' });
  h.target.dispatch('pointerdown', { pointerType: 'mouse' });
  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  h.target.dispatch('pointercancel', { pointerType: 'mouse' });
  h.target.dispatch('pointerleave', { pointerType: 'mouse' });

  assert.equal(h.pressed, false);
  assert.equal(h.hovered, false);
  assert.equal(h.wakeCalls, 0);
  assert.equal(h.dirtyCalls, 0);

  h.detach();
  assert.equal(h.target.removeCount, 0, 'Detaching when swell is false should not remove unattached listeners');
});

test('disabled swell={true} controls do not wake or dirty on pointerleave, pointerup, or pointercancel', () => {
  const h = createHarness({ swell: true, disabled: true });

  assert.equal(h.target.listenerCount(), 5);

  h.target.dispatch('pointerenter', { pointerType: 'mouse' });
  h.target.dispatch('pointerdown', { pointerType: 'mouse' });
  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  h.target.dispatch('pointercancel', { pointerType: 'mouse' });
  h.target.dispatch('pointerleave', { pointerType: 'mouse' });

  assert.equal(h.pressed, false);
  assert.equal(h.hovered, false);
  assert.equal(h.wakeCalls, 0, 'Disabled control must not wake engine on pointerup/pointercancel');
  assert.equal(h.dirtyCalls, 0, 'Disabled control must not dirty view on pointerleave');

  h.detach();
  assert.equal(h.target.listenerCount(), 0);
});

test('unhovered/unpressed swell={true} controls ignore pointerleave, pointerup, and pointercancel', () => {
  const h = createHarness({ swell: true });

  // Direct exit/release without prior enter/down
  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  h.target.dispatch('pointercancel', { pointerType: 'mouse' });
  h.target.dispatch('pointerleave', { pointerType: 'mouse' });

  // Non-mouse pointerenter (touch/pen) does not set hovered, so pointerleave must not dirty
  h.target.dispatch('pointerenter', { pointerType: 'touch' });
  h.target.dispatch('pointerleave', { pointerType: 'touch' });
  h.target.dispatch('pointerenter', { pointerType: 'pen' });
  h.target.dispatch('pointerleave', { pointerType: 'pen' });

  assert.equal(h.pressed, false);
  assert.equal(h.hovered, false);
  assert.equal(h.wakeCalls, 0);
  assert.equal(h.dirtyCalls, 0);

  h.detach();
});

test('active hover and press on swell={true} controls clear state and wake/dirty, even if disabled mid-interaction', () => {
  const h = createHarness({ swell: true });

  // 1. Mouse hover -> leave clears hovered and calls dirty once
  h.target.dispatch('pointerenter', { pointerType: 'mouse' });
  assert.equal(h.hovered, true);
  assert.equal(h.dirtyCalls, 1);

  h.target.dispatch('pointerleave', { pointerType: 'mouse' });
  assert.equal(h.hovered, false);
  assert.equal(h.dirtyCalls, 2);

  // Redundant second leave is a no-op
  h.target.dispatch('pointerleave', { pointerType: 'mouse' });
  assert.equal(h.dirtyCalls, 2);

  // 2. Press -> pointerup clears pressed and calls wake once
  h.resetCounts();
  h.target.dispatch('pointerdown', { pointerType: 'mouse' });
  assert.equal(h.pressed, true);
  assert.equal(h.wakeCalls, 1);

  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  assert.equal(h.pressed, false);
  assert.equal(h.wakeCalls, 2);

  // Redundant pointerup / pointercancel are no-ops
  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  h.target.dispatch('pointercancel', { pointerType: 'mouse' });
  assert.equal(h.wakeCalls, 2);

  // 3. Press -> pointercancel clears pressed and calls wake once
  h.resetCounts();
  h.target.dispatch('pointerdown', { pointerType: 'touch' });
  assert.equal(h.pressed, true);
  assert.equal(h.wakeCalls, 1);

  h.target.dispatch('pointercancel', { pointerType: 'touch' });
  assert.equal(h.pressed, false);
  assert.equal(h.wakeCalls, 2);

  // 4. Touch press (hovered=false, pressed=true) -> pointerleave clears pressed and calls dirty
  h.resetCounts();
  h.target.dispatch('pointerdown', { pointerType: 'touch' });
  assert.equal(h.pressed, true);
  assert.equal(h.hovered, false);

  h.target.dispatch('pointerleave', { pointerType: 'touch' });
  assert.equal(h.pressed, false);
  assert.equal(h.hovered, false);
  assert.equal(h.dirtyCalls, 1);

  // 5. Control becomes disabled while hovered and pressed: release and leave still clear active state
  h.resetCounts();
  h.target.dispatch('pointerenter', { pointerType: 'mouse' });
  h.target.dispatch('pointerdown', { pointerType: 'mouse' });
  assert.equal(h.hovered, true);
  assert.equal(h.pressed, true);

  h.setDisabled(true);
  h.resetCounts();

  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  assert.equal(h.pressed, false, 'pointerup must clear active press even after control becomes disabled');
  assert.equal(h.wakeCalls, 1);

  h.target.dispatch('pointerleave', { pointerType: 'mouse' });
  assert.equal(h.hovered, false, 'pointerleave must clear active hover even after control becomes disabled');
  assert.equal(h.dirtyCalls, 1);

  // Subsequent events while disabled and inactive remain no-ops
  h.target.dispatch('pointerup', { pointerType: 'mouse' });
  h.target.dispatch('pointerleave', { pointerType: 'mouse' });
  assert.equal(h.wakeCalls, 1);
  assert.equal(h.dirtyCalls, 1);

  // 6. Detach removes all five listeners
  h.detach();
  assert.equal(h.target.listenerCount(), 0);
  assert.equal(h.target.removeCount, 5);
});
