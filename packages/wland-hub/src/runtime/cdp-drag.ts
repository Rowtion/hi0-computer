import type { Button } from 'wland/headless';
import type { CdpBatchCommand } from '../vm-driver.js';

export interface BuildCdpDragCommandsInput {
  x: number;
  y: number;
  endX?: number;
  endY?: number;
  button: Button;
}

/**
 * Builds the 7 to 15 `Input.dispatchMouseEvent` CDP commands for a pointer drag:
 * initial `mouseMoved`, `mousePressed`, 4..12 interpolated `mouseMoved` steps,
 * and final `mouseReleased`, preserving exact coordinates, button masks,
 * clickCount, and pointerType fields.
 */
export function buildCdpDragCommands(input: BuildCdpDragCommandsInput): CdpBatchCommand[] {
  const { x, y, endX, endY, button } = input;
  const ex = Math.round(endX ?? x);
  const ey = Math.round(endY ?? y);
  const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
  const dist = Math.hypot(ex - x, ey - y);
  const steps = Math.max(4, Math.min(12, Math.ceil(dist / 24)));

  const commands: CdpBatchCommand[] = [
    {
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseMoved', x, y, button: 'none', buttons: 0, pointerType: 'mouse' },
    },
    {
      method: 'Input.dispatchMouseEvent',
      params: {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: buttonsMask,
        clickCount: 1,
        pointerType: 'mouse',
      },
    },
  ];

  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    commands.push({
      method: 'Input.dispatchMouseEvent',
      params: {
        type: 'mouseMoved',
        x: Math.round(x + (ex - x) * t),
        y: Math.round(y + (ey - y) * t),
        button,
        buttons: buttonsMask,
        pointerType: 'mouse',
      },
    });
  }

  commands.push({
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mouseReleased',
      x: ex,
      y: ey,
      button,
      buttons: 0,
      clickCount: 1,
      pointerType: 'mouse',
    },
  });

  return commands;
}

/**
 * Builds a page evaluation expression that probes `(x, y)` through
 * `document.elementFromPoint`, open shadow roots, and DOM ancestors to detect
 * HTML5 draggable targets (`draggable === true`, `a[href]`, `img`, or `iframe`).
 */
export function buildCdpDraggableProbeExpression(x: number, y: number): string {
  const px = JSON.stringify(x);
  const py = JSON.stringify(y);
  return `(() => {
    const px = ${px};
    const py = ${py};
    let el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(px, py) : null;
    if (!el) return false;
    const seenRoots = new Set();
    while (el && el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
      seenRoots.add(el.shadowRoot);
      if (typeof el.shadowRoot.elementFromPoint !== 'function') break;
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
    }
    let cur = el;
    let depth = 0;
    while (cur && depth < 128) {
      depth += 1;
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (tag === 'IFRAME' || tag === 'IMG') return true;
      if (tag === 'A' && typeof cur.hasAttribute === 'function' && cur.hasAttribute('href')) return true;
      if (cur.draggable === true) return true;
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        cur = root && root.host && root.host !== cur ? root.host : null;
      }
    }
    return false;
  })()`;
}
