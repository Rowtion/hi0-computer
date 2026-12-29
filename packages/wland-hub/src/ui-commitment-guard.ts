import { createHash } from 'node:crypto';

type IrreversibleCommitmentKind = 'delete' | 'payment' | 'send';

export interface IrreversibleCommitmentMatch {
  kind: IrreversibleCommitmentKind;
  consequence: string;
}

const INFO_OR_NAV_EXCLUSION_RE =
  /\b(?:history|settings|preferences|policy|policies|method|methods|help|guide|faq|docs|filter|details|status)\b|设置|历史|记录|账单明细|支付方式|帮助|说明|指南|详情/i;

const PERMANENT_DELETE_RE =
  /\b(?:(?:permanently|irreversibly)\s+(?:delete|remove|erase|destroy)|(?:delete|remove)\s+(?:forever|permanently|my\s+account|this\s+account|account|workspace|repository|all\s+data)|empty\s+(?:the\s+)?(?:trash|recycle\s+bin)|format\s+(?:the\s+)?(?:disk|drive)| wipe\s+data)\b|永久删除|彻底删除|清空回收站|清空废纸篓|注销账[号户]|删除账[号户]|删除仓库|格式化磁盘/i;

const PAYMENT_COMMIT_RE =
  /\b(?:place\s+(?:your\s+|the\s+)?order|complete\s+(?:purchase|checkout|order)|confirm\s+(?:purchase|payment|order|booking|transfer)|pay\s+now|submit\s+(?:payment|order)|authorize\s+payment|transfer\s+money|buy\s+now\s+with\s+1-click)\b|立即支付|确认支付|确认付款|提交订单|立即付款|确认转账|确认下单/i;

const OUTBOUND_SEND_RE =
  /\b(?:send\s+(?:email|mail|money|wire|invitation|broadcast)|publish\s+(?:post|article|release|package|publicly))\b|发送邮件|群发邮件|立即发布|公开发布|确认发布/i;

/**
 * Classifies unambiguous high-consequence irreversible UI control labels
 * (permanent deletion, binding payment/order placement, or external email/public publishing)
 * while ignoring informational/navigation links and harmless local edits.
 */
export function classifyIrreversibleControlCommitment(
  rawLabel: string | null | undefined,
): IrreversibleCommitmentMatch | null {
  if (typeof rawLabel !== 'string') return null;
  const cleaned = rawLabel.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 120) return null;
  if (INFO_OR_NAV_EXCLUSION_RE.test(cleaned)) return null;

  if (PERMANENT_DELETE_RE.test(cleaned)) {
    return {
      kind: 'delete',
      consequence: 'This action may permanently erase data or an account.',
    };
  }
  if (PAYMENT_COMMIT_RE.test(cleaned)) {
    return {
      kind: 'payment',
      consequence: 'This action may spend money or place a binding order.',
    };
  }
  if (OUTBOUND_SEND_RE.test(cleaned)) {
    return {
      kind: 'send',
      consequence: 'This action may send external email or publish content publicly.',
    };
  }
  return null;
}

const ATSPI_SECRET_ROLE_RE = /\bpassword\b/i;
const SECRET_FIELD_LABEL_RE =
  /\b(?:password|passcode|passwd|pin\s*code|cvv|cvc|card\s*verification|security\s*code|credit\s*card\s*number)\b|密码|安全码|验证码|卡号/i;

/**
 * Checks whether an AT-SPI / observed accessibility node represents a protected password or card-secret input.
 */
export function isProtectedSecretControlNode(node: {
  role?: string | null;
  tag?: string | null;
  inputType?: string | null;
  name?: string | null;
}): { protected: boolean; kind?: 'password' | 'payment_card' } {
  const role = (node.role ?? '').trim().toLowerCase();
  const inputType = (node.inputType ?? '').trim().toLowerCase();
  const name = (node.name ?? '').trim();

  if (inputType === 'password' || ATSPI_SECRET_ROLE_RE.test(role)) {
    return { protected: true, kind: 'password' };
  }
  if (
    (role === 'textbox' ||
      role === 'entry' ||
      role === 'text' ||
      node.tag === 'input') &&
    /\b(?:cvv|cvc|card\s*number)\b|支付密码|登录密码|安全码/i.test(name)
  ) {
    return {
      protected: true,
      kind: /\b(?:cvv|cvc|card)\b|安全码/i.test(name) ? 'payment_card' : 'password',
    };
  }
  void SECRET_FIELD_LABEL_RE;
  return { protected: false };
}

/**
 * Shared in-page helper classifying whether a DOM element (descending into open shadow roots)
 * is a password or payment-card secret input field that AI must never populate directly.
 */
export const DOM_SECRET_FIELD_CHECK_HELPER = `
  const classifyDomSecretElement = (rawEl) => {
    let el = rawEl;
    for (let d = 0; d < 16 && el && el.shadowRoot && el.shadowRoot.activeElement; d += 1) {
      el = el.shadowRoot.activeElement;
    }
    if (!el || typeof el.tagName !== 'string') return { protected: false };
    const input =
      el.tagName.toUpperCase() === 'INPUT'
        ? el
        : (typeof el.closest === 'function' ? el.closest('input') : null);
    if (!input) return { protected: false };
    const type = String(input.getAttribute('type') || input.type || '').trim().toLowerCase();
    const ac = String(input.getAttribute('autocomplete') || '').trim().toLowerCase();
    const hint = [
      input.getAttribute('name'),
      input.getAttribute('id'),
      input.getAttribute('aria-label'),
      input.getAttribute('placeholder'),
    ].filter(Boolean).join(' ');
    if (type === 'password' || /(?:^|\\s)(?:current-password|new-password)(?:$|\\s)/.test(ac)) {
      return { protected: true, kind: 'password', label: String(hint || 'password').slice(0, 80) };
    }
    if (
      /(?:^|\\s)cc-(?:number|csc|exp|exp-month|exp-year)(?:$|\\s)/.test(ac) ||
      /\\b(?:cvv|cvc|card[_\\s-]*number)\\b/i.test(hint)
    ) {
      return { protected: true, kind: 'payment_card', label: String(hint || 'payment_card').slice(0, 80) };
    }
    return { protected: false };
  };
`;

export function buildCdpHelperKey(prefix: string, expression: string): string {
  const shortHash = createHash('sha256').update(expression).digest('hex').slice(0, 12);
  return `${prefix}_${shortHash}`;
}

/**
 * Parameterized zero-side-effect DOM helper checking whether `document.activeElement` (or an
 * element at `(pt.x, pt.y)`) — piercing open shadow roots AND same-origin `<iframe>`/`<frame>`
 * elements — is a password or payment-card secret input field.
 */
export const DETECT_DOM_SECRET_FIELD_EXPRESSION = `(pt) => {
  ${DOM_SECRET_FIELD_CHECK_HELPER}
  let el = null;
  if (pt) {
    let doc = document;
    let px = pt.x;
    let py = pt.y;
    for (let d = 0; d < 16 && doc; d += 1) {
      const hit =
        doc === document
          ? (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(px, py) : null)
          : (typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(px, py) : null);
      if (!hit || hit === el) break;
      el = hit;
      if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
      if (tag === 'IFRAME' || tag === 'FRAME') {
        try {
          if (el.contentDocument) {
            const rect = el.getBoundingClientRect();
            px -= rect.left;
            py -= rect.top;
            doc = el.contentDocument;
            continue;
          }
        } catch {}
      }
      break;
    }
  } else {
    el = document.activeElement;
    for (let d = 0; d < 16 && el; d += 1) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
      if (tag === 'IFRAME' || tag === 'FRAME') {
        try {
          if (el.contentDocument && el.contentDocument.activeElement) {
            el = el.contentDocument.activeElement;
            continue;
          }
        } catch {}
      }
      break;
    }
  }
  return classifyDomSecretElement(el);
}`;

export const DETECT_DOM_SECRET_FIELD_HELPER_KEY = buildCdpHelperKey(
  '__hi0DetectSecret',
  DETECT_DOM_SECRET_FIELD_EXPRESSION,
);

/**
 * Zero-side-effect DOM expression checking whether `document.activeElement` (or an element at `(x, y)`)
 * is a password or payment-card secret input field that AI must never populate directly.
 */
export function buildDetectDomSecretFieldExpr(coords?: { x: number; y: number }): string {
  const coordArg =
    coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)
      ? `{ x: ${Math.round(coords.x)}, y: ${Math.round(coords.y)} }`
      : 'null';
  return `(${DETECT_DOM_SECRET_FIELD_EXPRESSION})(${coordArg})`;
}

/**
 * Parameterized atomic in-page helper checking whether the currently focused element (including
 * open shadow roots and same-origin iframes) is a protected password or payment-card field, and
 * clearing its value plus dispatching an `input` event only when unprotected.
 */
export const CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION = `() => {
  ${DOM_SECRET_FIELD_CHECK_HELPER}
  let el = document.activeElement;
  for (let d = 0; d < 16 && el; d += 1) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (tag === 'IFRAME' || tag === 'FRAME') {
      try {
        if (el.contentDocument && el.contentDocument.activeElement) {
          el = el.contentDocument.activeElement;
          continue;
        }
      } catch {}
    }
    break;
  }
  const check = classifyDomSecretElement(el);
  if (check.protected) return check;
  if (el && 'value' in el) {
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return { protected: false };
}`;

export const CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY = buildCdpHelperKey(
  '__hi0ClearSecret',
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
);

/**
 * Atomic in-page expression checking whether the currently focused element (including open shadow
 * roots and same-origin iframes) is a protected password or payment-card field, and clearing its
 * value plus dispatching an `input` event only when unprotected.
 */
export function buildCheckSecretAndClearActiveFieldExpr(): string {
  return `(${CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION})()`;
}
