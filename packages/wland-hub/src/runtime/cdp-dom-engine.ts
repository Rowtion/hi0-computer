import { buildCdpHelperKey, DOM_SECRET_FIELD_CHECK_HELPER } from '../ui-commitment-guard.js';

const DOM_DEEP_TRAVERSAL_SNIPPET = `
  const MAX_TRAVERSE_DEPTH = 8;
  const getFrameContentOffset = (frameEl) => {
    try {
      const r = frameEl.getBoundingClientRect();
      const win = (frameEl.ownerDocument && frameEl.ownerDocument.defaultView) || window;
      const cs = win.getComputedStyle(frameEl);
      return {
        x: r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0),
        y: r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0),
      };
    } catch {
      return { x: 0, y: 0 };
    }
  };
  const getAncestorFrames = (el) => {
    const frames = [];
    let curDoc = el && el.ownerDocument;
    let guard = 0;
    while (curDoc && curDoc !== document && guard < MAX_TRAVERSE_DEPTH) {
      guard += 1;
      let frameEl = null;
      try {
        const win = curDoc.defaultView;
        frameEl = win && win.frameElement ? win.frameElement : null;
      } catch {
        break;
      }
      if (!frameEl) break;
      frames.unshift(frameEl);
      curDoc = frameEl.ownerDocument;
    }
    return frames;
  };
  const getViewportOffsetForElement = (el) => {
    let ox = 0;
    let oy = 0;
    for (const f of getAncestorFrames(el)) {
      const fo = getFrameContentOffset(f);
      ox += fo.x;
      oy += fo.y;
    }
    return { x: ox, y: oy };
  };
  const deepContains = (ancestor, node) => {
    if (!ancestor || !node) return false;
    if (ancestor === node) return true;
    try {
      if (typeof ancestor.contains === 'function' && ancestor.contains(node)) return true;
    } catch {}
    let cur = node;
    let guard = 0;
    while (cur && guard < 64) {
      guard += 1;
      if (cur === ancestor) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur.host) {
        cur = cur.host;
      } else {
        break;
      }
    }
    return false;
  };
  const deepElementFromPoint = (topX, topY) => {
    let root = document;
    let x = topX;
    let y = topY;
    let last = null;
    for (let depth = 0; depth < 16; depth++) {
      let hit = null;
      try {
        hit = typeof root.elementFromPoint === 'function' ? root.elementFromPoint(x, y) : null;
      } catch {
        break;
      }
      if (!hit || hit === last) return hit || last;
      last = hit;
      if (hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
        try {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (inner && inner !== hit) {
            root = hit.shadowRoot;
            continue;
          }
        } catch {}
      }
      const ht = hit.tagName ? hit.tagName.toUpperCase() : '';
      if (ht === 'IFRAME' || ht === 'FRAME') {
        try {
          const fdoc = hit.contentDocument;
          if (fdoc) {
            const fo = getFrameContentOffset(hit);
            x -= fo.x;
            y -= fo.y;
            root = fdoc;
            continue;
          }
        } catch {}
      }
      return hit;
    }
    return last;
  };
  const deepQueryAllWithScopes = (rootDoc, selector, maxScanned = 6000) => {
    const out = [];
    const scopes = [];
    const seenEls = new Set();
    const seenRoots = new Set();
    let scanned = 0;
    const visit = (root, ox, oy, depth) => {
      if (!root || depth > MAX_TRAVERSE_DEPTH || seenRoots.has(root) || scanned >= maxScanned) return;
      seenRoots.add(root);
      scopes.push({ root, offsetX: ox, offsetY: oy });
      try {
        const matched = root.querySelectorAll(selector);
        for (const el of matched) {
          if (!seenEls.has(el)) {
            seenEls.add(el);
            out.push({ el, offsetX: ox, offsetY: oy });
          }
        }
      } catch {}
      let all = [];
      try {
        all = root.querySelectorAll('*');
      } catch {
        return;
      }
      for (const el of all) {
        scanned += 1;
        if (scanned >= maxScanned) break;
        if (el.shadowRoot) {
          visit(el.shadowRoot, ox, oy, depth + 1);
        }
        const t = el.tagName ? el.tagName.toUpperCase() : '';
        if (t === 'IFRAME' || t === 'FRAME') {
          try {
            const fdoc = el.contentDocument;
            if (fdoc) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                const fo = getFrameContentOffset(el);
                visit(fdoc, ox + fo.x, oy + fo.y, depth + 1);
              }
            }
          } catch {}
        }
      }
    };
    visit(rootDoc, 0, 0, 0);
    return { entries: out, scopes };
  };
  const deepQueryAllWithOffsets = (rootDoc, selector, maxScanned = 6000) =>
    deepQueryAllWithScopes(rootDoc, selector, maxScanned).entries;
`;

const DOM_IDENTITY_HELPERS_SNIPPET = `
  const cleanText = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const resolveRootQueryScope = (el) => {
    try {
      const rn = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      if (rn && typeof rn.querySelector === 'function') return rn;
    } catch {}
    return el.ownerDocument || document;
  };
  const resolveDomRole = (el, tag, inputType) =>
    el.getAttribute('role') ||
    (tag === 'a'
      ? 'link'
      : tag === 'button'
        ? 'button'
        : tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')
          ? inputType
          : tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset')
            ? 'button'
            : tag === 'canvas' || tag === 'svg'
              ? 'chart'
              : tag.startsWith('h')
                ? 'heading'
                : tag);
  const resolveAccessibleName = (el, tag) => {
    const scope = resolveRootQueryScope(el);
    const doc = el.ownerDocument || document;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref =
          (typeof scope.getElementById === 'function' ? scope.getElementById(id) : null) ||
          (typeof doc.getElementById === 'function' ? doc.getElementById(id) : null);
        return ref ? cleanText(ref.innerText || ref.textContent) : '';
      }).filter(Boolean);
      if (parts.length > 0) return parts.join(' ').slice(0, 120);
    }
    const ariaLabel = cleanText(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel.slice(0, 120);
    if ('labels' in el && el.labels && el.labels.length > 0) {
      const lbl = Array.from(el.labels).map((l) => cleanText(l.innerText || l.textContent)).filter(Boolean).join(' ');
      if (lbl) return lbl.slice(0, 120);
    }
    const wrappingLabel = el.closest && el.closest('label');
    if (wrappingLabel) {
      const lbl = cleanText(wrappingLabel.innerText || wrappingLabel.textContent);
      if (lbl) return lbl.slice(0, 120);
    }
    const placeholder = cleanText(el.getAttribute('placeholder'));
    if (placeholder) return placeholder.slice(0, 120);
    const title = cleanText(el.getAttribute('title'));
    if (title) return title.slice(0, 120);
    const alt = cleanText(el.getAttribute('alt'));
    if (alt) return alt.slice(0, 120);
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if ((t === 'submit' || t === 'button' || t === 'reset') && el.value) {
        return cleanText(el.value).slice(0, 120);
      }
    }
    const inner = cleanText(el.innerText || el.textContent);
    if (inner) return inner.slice(0, 120);
    const attrName = cleanText(el.getAttribute('name'));
    if (attrName) return attrName.slice(0, 120);
    const id = cleanText(el.id);
    if (id) return id.slice(0, 120);
    if (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button') {
      const dialogAncestor =
        el.closest &&
        el.closest('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal"],[class*="popup"],[class*="popover"],[class*="tutorial"],[class*="welcome"],[class*="overlay"]');
      const dHeading = dialogAncestor && dialogAncestor.querySelector('h1,h2,h3,h4,[class*="title"]');
      const dTitle = dHeading ? cleanText(dHeading.innerText || dHeading.textContent).slice(0, 48) : '';
      const dialogSuffix = dialogAncestor ? (dTitle ? (' in "' + dTitle + '"') : ' in dialog') : '';

      const testId = cleanText(el.getAttribute('data-testid') || el.getAttribute('data-action') || el.getAttribute('data-dismiss'));
      if (testId) return (testId + dialogSuffix).slice(0, 120);
      const childSvg = el.querySelector && el.querySelector('svg');
      if (childSvg) {
        const svgTitle = childSvg.querySelector && childSvg.querySelector('title');
        const svgHint = cleanText(
          (svgTitle && svgTitle.textContent) ||
          childSvg.getAttribute('aria-label') ||
          childSvg.getAttribute('data-icon') ||
          childSvg.getAttribute('data-lucide') ||
          (typeof childSvg.getAttribute('class') === 'string' ? childSvg.getAttribute('class') : '')
        );
        if (svgHint) {
          const iconToken = svgHint.match(/(?:^|[\s_-])(close|dismiss|cancel|cross|times|x-mark|x|menu|hamburger|settings?|gear|cog|search|back|arrow-left|next|prev|undo|redo|reset|refresh|reload|help|info|play|pause|mute|volume|share|copy|edit|delete|trash|plus|add|minus|check|chevron-[a-z]+)(?:$|[\s_-])/i);
          if (iconToken && iconToken[1]) {
            const rawTok = iconToken[1].toLowerCase();
            const normTok = /^(?:x|x-mark|cross|times|dismiss)$/.test(rawTok) ? 'close' : rawTok;
            return (normTok + ' icon button' + dialogSuffix).slice(0, 120);
          }
        }
      }
      const ownCls = cleanText(typeof el.className === 'string' ? el.className : '');
      const clsToken = ownCls.match(/(?:^|[\s_-])(close|dismiss|cancel|menu|settings?|search|back|undo|redo|reset|refresh|help|play|pause|mute|share|delete)(?:$|[\s_-])/i);
      if (clsToken && clsToken[1]) return (clsToken[1].toLowerCase() + ' button' + dialogSuffix).slice(0, 120);
      if (dialogAncestor) {
        const dr = dialogAncestor.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        const nearTopRight =
          dr.width > 40 &&
          dr.height > 40 &&
          er.right >= dr.right - Math.max(80, dr.width * 0.25) &&
          er.top <= dr.top + Math.max(80, dr.height * 0.3);
        if (nearTopRight) {
          return ('close icon button' + dialogSuffix).slice(0, 120);
        }
        return ('icon button' + dialogSuffix).slice(0, 120);
      }
      if (childSvg) return 'icon button';
    }
    if (tag === 'canvas' || tag === 'svg') {
      const container = el.closest && el.closest('.chart, .section, section, figure, [class*="chart"], [id*="chart"], div');
      if (container) {
        const heading =
          container.querySelector('h1,h2,h3,h4,figcaption,legend,.chart-title') ||
          (container.previousElementSibling && /^(H[1-6]|P|DIV|SPAN|LABEL)$/.test(container.previousElementSibling.tagName)
            ? container.previousElementSibling
            : null);
        const hText = heading ? cleanText(heading.innerText || heading.textContent) : '';
        if (hText) return (hText.slice(0, 90) + ' ' + tag).trim();
        const cid = cleanText(container.id || container.getAttribute('class'));
        if (cid) return (cid.slice(0, 90) + ' ' + tag).trim();
      }
      const cls = cleanText(el.getAttribute('class'));
      if (cls) return (cls.slice(0, 90) + ' ' + tag).trim();
    }
    return '';
  };
`;

export const OBSERVE_EXPRESSION = `(snapId, maxNodes, rawQuery, includeTextSample = true) => {
  const limit = Math.max(1, Math.min(Number(maxNodes) || 60, 120));
  const queryNeedle = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
  const queryTokens = queryNeedle ? queryNeedle.split(/\\s+/).filter(Boolean) : [];
  const selector = 'a[href],button,input,textarea,select,option,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="option"],[role="tab"],[role="menuitem"],[role="menubar"],[role="treeitem"],[role="row"],[role="listitem"],[role="combobox"],[role="switch"],[role="gridcell"],[role="status"],[role="alert"],[role="heading"],[role="dialog"],[aria-live],h1,h2,h3,canvas,svg';
${DOM_DEEP_TRAVERSAL_SNIPPET}
  const { entries, scopes } = deepQueryAllWithScopes(document, selector);
  if (queryNeedle) {
    if (queryTokens.length > 0) {
      let anchorToken = queryTokens[0];
      for (let ti = 1; ti < queryTokens.length; ti++) {
        if (queryTokens[ti].length > anchorToken.length) {
          anchorToken = queryTokens[ti];
        }
      }
      const anchorRe = new RegExp(anchorToken.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'), 'i');
      let seenEls = null;
      let extraMatches = 0;
      for (const scope of scopes) {
        if (extraMatches >= 12) break;
        const walkRoot = scope.root.body || scope.root.documentElement || scope.root;
        if (!walkRoot) continue;
        const scopeTextRaw = walkRoot.textContent;
        if (typeof scopeTextRaw === 'string') {
          const scopeText = scopeTextRaw.toLowerCase();
          if (!scopeText || !queryTokens.every((tok) => scopeText.includes(tok))) continue;
        }
        if (!seenEls) {
          seenEls = new Set();
          for (let ei = 0; ei < entries.length; ei++) {
            seenEls.add(entries[ei].el);
          }
        }
        let candidates = [];
        try {
          candidates = scope.root.querySelectorAll('p,span,div,li,td,th,label,h4,h5,h6');
        } catch {
          continue;
        }
        for (const candidate of candidates) {
          if (extraMatches >= 12) break;
          if (seenEls.has(candidate)) continue;
          const childCount =
            typeof candidate.childElementCount === 'number'
              ? candidate.childElementCount
              : candidate.children
                ? candidate.children.length
                : 0;
          if (childCount > 2) continue;
          const raw = candidate.textContent;
          if (typeof raw !== 'string' || !raw || !anchorRe.test(raw)) continue;
          if (queryTokens.length > 1) {
            const rawLower = raw.toLowerCase();
            if (!queryTokens.every((tok) => rawLower.includes(tok))) continue;
          }
          const innerTextVal = candidate.innerText;
          const rawVisible = typeof innerTextVal === 'string' ? innerTextVal : raw;
          const txt = rawVisible.replace(/\\s+/g, ' ').trim();
          if (!txt || txt.length > 180) continue;
          if (txt.toLowerCase().includes(queryNeedle)) {
            entries.push({ el: candidate, offsetX: scope.offsetX, offsetY: scope.offsetY });
            seenEls.add(candidate);
            extraMatches += 1;
          }
        }
      }
    }
  }
  const reg = (window.__hi0Refs = window.__hi0Refs || {});
  // Keep only the latest snapshot map so stale refs cannot resolve to old DOM handles
  for (const k of Object.keys(reg)) {
    delete reg[k];
  }
  const snapMap = (reg[snapId] = {});
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
${DOM_IDENTITY_HELPERS_SNIPPET}

  const nodes = [];
  const chartRectIndexByKey = new Map();
  const queryMatchesRedacted = queryNeedle
    ? '[redacted]'.includes(queryNeedle) || queryNeedle.includes('redacted')
    : false;
  const sensitiveNameRe =
    /(^|[\\s_\\-./:])(pass(word|wd|code|phrase)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|cvv|cvc|otp|totp|pin)($|[\\s_\\-./:])/i;
  let slotAncestors = null;
  let shadowRootsWithSlots = null;
  let labelDescendants = null;
  let svgPxRe = null;
  if (queryNeedle) {
    slotAncestors = new Set();
    shadowRootsWithSlots = new Set();
    labelDescendants = new Set();
    svgPxRe = /^\\s*(\\d+(?:\\.\\d+)?)\\s*(?:px)?\\s*$/i;
    const hasShadowRootCtor = typeof ShadowRoot === 'function';
    for (const scope of scopes) {
      const root = scope.root;
      if (!root || typeof root.querySelectorAll !== 'function') continue;
      const isShadowScope = hasShadowRootCtor ? root instanceof ShadowRoot : Boolean(root.host);
      if (isShadowScope) {
        let slots = [];
        try {
          slots = root.querySelectorAll('slot');
        } catch {}
        if (slots.length > 0) {
          shadowRootsWithSlots.add(root);
          for (const slot of slots) {
            let p = slot.parentElement;
            while (p && !slotAncestors.has(p)) {
              slotAncestors.add(p);
              p = p.parentElement;
            }
          }
        }
      }
      let labels = [];
      try {
        labels = root.querySelectorAll('label');
      } catch {}
      if (labels.length > 0) {
        for (const lbl of labels) {
          if (typeof lbl.querySelectorAll !== 'function') continue;
          let descendants = [];
          try {
            descendants = lbl.querySelectorAll('*');
          } catch {}
          for (const d of descendants) {
            labelDescendants.add(d);
          }
        }
      }
    }
  }
  for (const entry of entries) {
    if (nodes.length >= limit) break;
    const el = entry.el;
    const ox = entry.offsetX;
    const oy = entry.offsetY;
    const tag = el.tagName.toLowerCase();
    if (tag === 'option') continue;
    let inputType;
    let role;
    if (queryNeedle) {
      // Explicit-size SVG icon fast-path: skip SVGs whose numeric pixel HTML width/height
      // attributes are strictly below the 80x50 chart threshold when no inline style exists.
      // Narrow boundary: an external CSS stylesheet overriding small explicit HTML width/height
      // attributes on a chart <svg> to >=80x50 without an inline style will be skipped here.
      if (tag === 'svg' && !el.hasAttribute('style')) {
        const wAttr = el.getAttribute('width');
        const hAttr = el.getAttribute('height');
        if (wAttr && hAttr) {
          const wm = svgPxRe.exec(wAttr);
          const hm = svgPxRe.exec(hAttr);
          if (wm && hm) {
            const sw = parseFloat(wm[1]);
            const sh = parseFloat(hm[1]);
            if (sw > 0 && sh > 0 && (sw < 80 || sh < 50)) continue;
          }
        }
      }
      inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
      role = resolveDomRole(el, tag, inputType);
      const rawAriaLabel = el.getAttribute('aria-label');
      const hasAriaLabel = Boolean(rawAriaLabel && rawAriaLabel.trim());
      const bypassPreFilter =
        tag === 'canvas' ||
        tag === 'svg' ||
        queryMatchesRedacted ||
        Boolean(el.getAttribute('aria-labelledby')) ||
        (!hasAriaLabel && 'labels' in el && Boolean(el.labels && el.labels.length > 0)) ||
        (!hasAriaLabel && labelDescendants.has(el)) ||
        slotAncestors.has(el) ||
        (Boolean(el.shadowRoot) && shadowRootsWithSlots.has(el.shadowRoot));
      if (!bypassPreFilter) {
        let quickHayRaw = role || '';
        if (rawAriaLabel) quickHayRaw += ' ' + rawAriaLabel;
        const quickPlaceholder = el.getAttribute('placeholder');
        if (quickPlaceholder) quickHayRaw += ' ' + quickPlaceholder;
        const quickTitle = el.getAttribute('title');
        if (quickTitle) quickHayRaw += ' ' + quickTitle;
        const quickAlt = el.getAttribute('alt');
        if (quickAlt) quickHayRaw += ' ' + quickAlt;
        const quickAttrName = el.getAttribute('name');
        if (quickAttrName) quickHayRaw += ' ' + quickAttrName;
        if (el.id) quickHayRaw += ' ' + el.id;
        if (tag === 'a') {
          if (typeof el.href === 'string' && el.href) quickHayRaw += ' ' + el.href;
          const quickHrefAttr = el.getAttribute('href');
          if (quickHrefAttr) quickHayRaw += ' ' + quickHrefAttr;
        }
        if ('value' in el && typeof el.value === 'string' && el.value) quickHayRaw += ' ' + el.value;
        if (el.textContent) quickHayRaw += ' ' + el.textContent;
        const quickHay = quickHayRaw.toLowerCase();
        if (!queryTokens.every((tok) => quickHay.includes(tok))) continue;
      }
    }
    const rawRect = el.getBoundingClientRect();
    let rect = {
      left: rawRect.left + ox,
      top: rawRect.top + oy,
      right: rawRect.right + ox,
      bottom: rawRect.bottom + oy,
      width: rawRect.width,
      height: rawRect.height,
    };
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (
      (tag === 'canvas' || tag === 'svg') &&
      (rect.width < 80 || rect.height < 50 || rect.right <= -500 || rect.bottom <= -500 || rect.left < -2000 || rect.top < -2000)
    ) {
      continue;
    }
    const elWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const style = elWin.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    if (inputType === undefined && tag === 'input') {
      inputType = (el.getAttribute('type') || 'text').toLowerCase();
    }
    if (tag === 'input' && (inputType === 'radio' || inputType === 'checkbox')) {
      const scope = resolveRootQueryScope(el);
      const lbl =
        (typeof el.closest === 'function' && el.closest('label')) ||
        (el.id ? scope.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
      if (lbl) {
        const rawLr = lbl.getBoundingClientRect();
        const lr = {
          left: rawLr.left + ox,
          top: rawLr.top + oy,
          right: rawLr.right + ox,
          bottom: rawLr.bottom + oy,
          width: rawLr.width,
          height: rawLr.height,
        };
        const rawCx = Math.round(rect.left + rect.width / 2);
        const rawCy = Math.round(rect.top + rect.height / 2);
        const hit =
          rawCx >= 0 && rawCy >= 0 && rawCx <= vw && rawCy <= vh
            ? deepElementFromPoint(rawCx, rawCy)
            : null;
        const occluded = Boolean(hit && hit !== el && !deepContains(el, hit) && !deepContains(lbl, hit));
        const hiddenOrCustom =
          parseFloat(style.opacity || '1') === 0 || rect.width <= 2 || rect.height <= 2 || occluded;
        if (hiddenOrCustom && lr.width > 4 && lr.height > 4) {
          rect = lr;
        }
      }
    }
    const chartKey =
      tag === 'canvas' || tag === 'svg'
        ? tag + ':' + Math.round(rect.left / 4) + ':' + Math.round(rect.top / 4) + ':' + Math.round(rect.width / 4) + ':' + Math.round(rect.height / 4)
        : null;
    const existingChartIdx = chartKey ? chartRectIndexByKey.get(chartKey) : undefined;
    const nodeId = existingChartIdx !== undefined ? 'n' + (existingChartIdx + 1) : 'n' + (nodes.length + 1);
    snapMap[nodeId] = el;
    if (role === undefined) {
      role = resolveDomRole(el, tag, inputType);
    }
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const inViewport = cx >= 0 && cy >= 0 && cx <= vw && cy <= vh;
    const ariaChecked = el.getAttribute('aria-checked');
    const checked =
      tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')
        ? Boolean(el.checked)
        : ariaChecked === 'true'
          ? true
          : ariaChecked === 'false'
            ? false
            : undefined;
    const ariaSelected = el.getAttribute('aria-selected');
    const selected =
      ariaSelected === 'true' ? true : ariaSelected === 'false' ? false : undefined;
    const disabled =
      Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' ? true : undefined;
    const attrName = el.getAttribute('name') || undefined;
    const accessibleName = resolveAccessibleName(el, tag);
    const acVal = (el.getAttribute('autocomplete') || '').toLowerCase();
    const acList = acVal ? acVal.split(/\\s+/) : [];
    const dataSecret =
      el.hasAttribute('data-hi0-secret') ||
      (el.getAttribute('data-secret') || '').toLowerCase() === 'true';
    const isEditableField =
      (tag === 'input' &&
        inputType !== 'button' &&
        inputType !== 'submit' &&
        inputType !== 'reset' &&
        inputType !== 'checkbox' &&
        inputType !== 'radio' &&
        inputType !== 'file' &&
        inputType !== 'hidden') ||
      tag === 'textarea' ||
      role === 'textbox' ||
      role === 'searchbox';
    const isSensitive =
      dataSecret ||
      inputType === 'password' ||
      acList.some((tok) =>
        tok === 'current-password' ||
        tok === 'new-password' ||
        tok === 'one-time-code' ||
        tok === 'cc-number' ||
        tok === 'cc-csc'
      ) ||
      (isEditableField &&
        [attrName, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), accessibleName]
          .filter(Boolean)
          .some((s) => sensitiveNameRe.test(String(s))));
    const rawValue = 'value' in el && typeof el.value === 'string' ? el.value : undefined;
    const node = {
      tag,
      role,
      name: accessibleName,
      text: isSensitive || tag === 'canvas' || tag === 'svg' ? '' : cleanText(el.innerText || el.textContent).slice(0, 120),
      href: tag === 'a' && typeof el.href === 'string' && el.href ? el.href : undefined,
      value: isSensitive
        ? rawValue && rawValue.length > 0
          ? '[redacted]'
          : inputType === 'password'
            ? '[redacted]'
            : undefined
        : rawValue !== undefined
          ? rawValue.slice(0, 120)
          : undefined,
      ...(isSensitive ? { redacted: true } : {}),
      ...(inputType ? { inputType } : {}),
      ...(attrName ? { attrName } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(selected !== undefined ? { selected } : {}),
      ...(disabled ? { disabled } : {}),
      inViewport,
      x: cx,
      y: cy,
      ...(tag === 'canvas' || tag === 'svg' ? { left: Math.round(rect.left), top: Math.round(rect.top) } : {}),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    if (queryNeedle) {
      const hay = [node.role, node.name, node.text, node.value, node.attrName, node.href]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(queryNeedle)) {
        delete snapMap[nodeId];
        continue;
      }
    }
    if (existingChartIdx !== undefined) {
      nodes[existingChartIdx] = node;
    } else {
      if (chartKey) chartRectIndexByKey.set(chartKey, nodes.length);
      nodes.push(node);
    }
  }

  const collectRedactedBodyText = (rootEl) => {
    if (!rootEl) return '';
    try {
      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
      const parts = [];
      let totalLen = 0;
      const visitedRoots = new Set();
      const walkRoot = (root, depth) => {
        if (!root || depth > MAX_TRAVERSE_DEPTH || visitedRoots.has(root) || totalLen >= 4200) return;
        visitedRoots.add(root);
        let cur = root.firstChild;
        while (cur && totalLen < 4200) {
          const nt = cur.nodeType;
          if (nt === 1) {
            const tag = cur.tagName;
            if (
              !skipTags.has(tag) &&
              !cur.hasAttribute('data-hi0-secret') &&
              cur.getAttribute('data-secret') !== 'true'
            ) {
              if (cur.shadowRoot) {
                walkRoot(cur.shadowRoot, depth + 1);
              }
              if (tag === 'IFRAME' || tag === 'FRAME') {
                try {
                  const fdoc = cur.contentDocument;
                  const fbody = fdoc && (fdoc.body || fdoc.documentElement);
                  if (fbody) walkRoot(fbody, depth + 1);
                } catch {}
              }
              if (totalLen >= 4200) break;
              const child = cur.firstChild;
              if (child) {
                cur = child;
                continue;
              }
            }
          } else if (nt === 3) {
            const val = cur.nodeValue;
            if (val) {
              const s = val.replace(/\\s+/g, ' ').trim();
              if (s) {
                parts.push(s);
                totalLen += s.length + 1;
                if (totalLen >= 4200) break;
              }
            }
          }
          while (cur && cur !== root) {
            const next = cur.nextSibling;
            if (next) {
              cur = next;
              break;
            }
            cur = cur.parentNode;
          }
          if (!cur || cur === root) break;
        }
      };
      walkRoot(rootEl, 0);
      return parts.join(' ');
    } catch {
      return '';
    }
  };
  const wantTextSample = includeTextSample !== false;
  const rawBodyText =
    wantTextSample || nodes.length === 0
      ? collectRedactedBodyText(document.body || document.documentElement)
      : '';
  const bodyTextSample = rawBodyText.trim().slice(0, 4000);
  if (nodes.length === 0 && bodyTextSample) {
    const contentEl = document.querySelector('pre, main, article') || document.body || document.documentElement;
    if (contentEl) {
      const r = contentEl.getBoundingClientRect();
      snapMap['n1'] = contentEl;
      nodes.push({
        tag: contentEl.tagName ? contentEl.tagName.toLowerCase() : 'body',
        role: 'document',
        name: document.title || location.pathname || 'document',
        text: bodyTextSample.slice(0, 400),
        inViewport: true,
        x: Math.max(0, Math.round(r.left + Math.min(r.width, vw) / 2)),
        y: Math.max(0, Math.round(r.top + Math.min(r.height, vh) / 2)),
        width: Math.round(r.width),
        height: Math.round(r.height),
      });
    }
  }

  return {
    url: location.href,
    title: document.title || '',
    ...(wantTextSample ? { textSample: bodyTextSample } : {}),
    viewport: { width: vw, height: vh },
    nodes,
  };
}`;

export function buildObserveHelperKey(expression: string): string {
  return buildCdpHelperKey('__hi0Observe', expression);
}

export const OBSERVE_HELPER_KEY = buildObserveHelperKey(OBSERVE_EXPRESSION);

export const BATCH_ASSERT_PROBE_EXPRESSION = `(opts) => {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const out = {};
  if (cfg.needUrl) {
    out.url = location.href;
  }
  if (cfg.needTitle) {
    out.title = document.title || '';
  }
  if (cfg.needDialog) {
    const dialogs = document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
    );
    for (let i = 0; i < dialogs.length; i += 1) {
      const dlg = dialogs[i];
      if (!dlg || !dlg.isConnected) continue;
      const win = (dlg.ownerDocument && dlg.ownerDocument.defaultView) || window;
      const cs = win.getComputedStyle(dlg);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) {
        continue;
      }
      const r = dlg.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      let label = dlg.getAttribute('aria-label') || '';
      if (!label) {
        const labelledBy = dlg.getAttribute('aria-labelledby');
        if (labelledBy) {
          const doc = dlg.ownerDocument || document;
          const parts = labelledBy
            .split(/\\s+/)
            .map((id) => {
              const refEl = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
              return refEl ? String(refEl.innerText || refEl.textContent || '') : '';
            })
            .filter(Boolean);
          if (parts.length > 0) label = parts.join(' ');
        }
      }
      if (!label) {
        const heading = dlg.querySelector('h1, h2, h3, h4, [class*="title"]');
        if (heading) label = String(heading.innerText || heading.textContent || '');
      }
      if (!label) {
        label = String(dlg.innerText || dlg.textContent || '');
      }
      const clean = String(label).replace(/\\s+/g, ' ').trim().slice(0, 64);
      out.activeDialog = clean || 'modal';
      break;
    }
  }
  if (cfg.ref && typeof cfg.ref === 'object' && cfg.ref.snapId && cfg.ref.nodeId) {
    const reg = window.__hi0Refs;
    const el = reg && reg[cfg.ref.snapId] && reg[cfg.ref.snapId][cfg.ref.nodeId];
    let refPresent = false;
    if (el && el.isConnected) {
      let connected = true;
      let curDoc = el.ownerDocument;
      let guard = 0;
      while (curDoc && curDoc !== document && guard < 8) {
        guard += 1;
        try {
          const f = curDoc.defaultView && curDoc.defaultView.frameElement;
          if (!f || !f.isConnected) {
            connected = false;
            break;
          }
          curDoc = f.ownerDocument;
        } catch {
          connected = false;
          break;
        }
      }
      if (connected) {
        const elWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const cs = elWin.getComputedStyle(el);
        if (cs.display !== 'none' && cs.visibility !== 'hidden') {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            refPresent = true;
          }
        }
      }
    }
    out.refPresent = refPresent;
  }
  return out;
}`;

export const BATCH_ASSERT_PROBE_HELPER_KEY = buildCdpHelperKey(
  '__hi0BatchAssertProbe',
  BATCH_ASSERT_PROBE_EXPRESSION,
);

export const SCROLL_REF_INTO_VIEW_EXPRESSION = `async (snapId, nodeId, expectedRole, expectedName) => {
  const el = window.__hi0Refs && window.__hi0Refs[snapId] && window.__hi0Refs[snapId][nodeId];
  if (!el || !el.isConnected) return null;
${DOM_DEEP_TRAVERSAL_SNIPPET}
  const ancestorFrames = getAncestorFrames(el);
  if (ancestorFrames.some((f) => !f.isConnected)) return null;
  let target = el;
  const tag = (el.tagName || '').toLowerCase();
  const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
${DOM_IDENTITY_HELPERS_SNIPPET}
${DOM_SECRET_FIELD_CHECK_HELPER}
  const liveRole = resolveDomRole(el, tag, inputType);
  if (typeof expectedRole === 'string' && expectedRole) {
    if (liveRole && liveRole.toLowerCase() !== expectedRole.toLowerCase()) {
      return { mismatch: true, expectedRole, actualRole: liveRole };
    }
    const checkNameRoles = new Set(['button', 'link', 'tab', 'menuitem', 'option', 'switch', 'checkbox', 'radio']);
    if (typeof expectedName === 'string' && expectedName.trim() && checkNameRoles.has(liveRole.toLowerCase())) {
      const liveName = resolveAccessibleName(el, tag);
      const expClean = cleanText(expectedName);
      if (liveName && liveName.toLowerCase() !== expClean.toLowerCase()) {
        return { mismatch: true, expectedRole, actualRole: liveRole, expectedName: expClean, actualName: liveName };
      }
    }
  }
  const elWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  if (tag === 'input' && (el.type === 'radio' || el.type === 'checkbox')) {
    const st = elWin.getComputedStyle(el);
    const er = el.getBoundingClientRect();
    const curOff = getViewportOffsetForElement(el);
    const scope = resolveRootQueryScope(el);
    const lbl =
      (typeof el.closest === 'function' && el.closest('label')) ||
      (el.id ? scope.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
    if (lbl) {
      const lr = lbl.getBoundingClientRect();
      const rawCx = Math.round(er.left + curOff.x + er.width / 2);
      const rawCy = Math.round(er.top + curOff.y + er.height / 2);
      const rawHit =
        rawCx >= 0 && rawCy >= 0 && rawCx <= (window.innerWidth || 0) && rawCy <= (window.innerHeight || 0)
          ? deepElementFromPoint(rawCx, rawCy)
          : null;
      const occluded = Boolean(rawHit && rawHit !== el && !deepContains(el, rawHit) && !deepContains(lbl, rawHit));
      if (
        (parseFloat(st.opacity || '1') === 0 || er.width <= 2 || er.height <= 2 || st.pointerEvents === 'none' || occluded) &&
        lr.width > 4 &&
        lr.height > 4
      ) {
        target = lbl;
      }
    }
  }
  const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  let off = getViewportOffsetForElement(target);
  let r = target.getBoundingClientRect();
  let vw = window.innerWidth || 0;
  let vh = window.innerHeight || 0;
  let cx = Math.round(r.left + off.x + r.width / 2);
  let cy = Math.round(r.top + off.y + r.height / 2);
  let inViewport = r.width > 0 && r.height > 0 && cx >= 0 && cy >= 0 && cx <= vw && cy <= vh;
  let hit = inViewport ? deepElementFromPoint(cx, cy) : null;
  let hitMatches = !hit || hit === target || deepContains(target, hit) || deepContains(hit, target) || hit === el;
  const alreadyVisible =
    ancestorFrames.length === 0 &&
    inViewport &&
    hitMatches &&
    r.left + off.x >= 0 &&
    r.top + off.y >= 0 &&
    r.right + off.x <= vw &&
    r.bottom + off.y <= vh;
  if (!alreadyVisible) {
    for (const frameEl of ancestorFrames) {
      if (typeof frameEl.scrollIntoView === 'function') {
        frameEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    }
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    await waitFrame();
    off = getViewportOffsetForElement(target);
    r = target.getBoundingClientRect();
    vw = window.innerWidth || 0;
    vh = window.innerHeight || 0;
    cx = Math.round(r.left + off.x + r.width / 2);
    cy = Math.round(r.top + off.y + r.height / 2);
    if (cy < 0 || cy > vh || cx < 0 || cx > vw) {
      window.scrollBy({ left: cx - vw / 2, top: cy - vh / 2, behavior: 'instant' });
      await waitFrame();
      off = getViewportOffsetForElement(target);
      r = target.getBoundingClientRect();
      cx = Math.round(r.left + off.x + r.width / 2);
      cy = Math.round(r.top + off.y + r.height / 2);
    }
    inViewport = r.width > 0 && r.height > 0 && cx >= 0 && cy >= 0 && cx <= vw && cy <= vh;
    hit = inViewport ? deepElementFromPoint(cx, cy) : null;
    hitMatches = !hit || hit === target || deepContains(target, hit) || deepContains(hit, target) || hit === el;
  }
  const ariaAutocomplete = String(el.getAttribute('aria-autocomplete') || '').trim().toLowerCase();
  const isCombobox =
    String(liveRole || '').trim().toLowerCase() === 'combobox' ||
    (Boolean(ariaAutocomplete) && ariaAutocomplete !== 'none') ||
    Boolean(String(el.getAttribute('aria-controls') || '').trim()) ||
    Boolean(String(el.getAttribute('aria-owns') || '').trim()) ||
    String(el.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'listbox' ||
    Boolean(String(el.getAttribute('list') || '').trim());
  const hitProtected = Boolean(classifyDomSecretElement(hit).protected || classifyDomSecretElement(el).protected);
  const url = (window.location && window.location.href) || '';
  const title = (document && document.title) || '';
  return { x: cx, y: cy, inViewport, hitMatches, viewport: { width: vw, height: vh }, isCombobox, hitProtected, url, title };
}`;

export const SCROLL_REF_INTO_VIEW_HELPER_KEY = buildCdpHelperKey(
  '__hi0ScrollRef',
  SCROLL_REF_INTO_VIEW_EXPRESSION,
);

export const PAGE_SUMMARY_EXPRESSION = `() => ({
  url: location.href,
  title: document.title,
  width: window.innerWidth,
  height: window.innerHeight,
})`;

export const CDP_POST_ACTION_SETTLE_EXPRESSION = `(isComboboxFill) => new Promise((resolve) => {
  const maxMs = isComboboxFill ? 180 : 60;
  let frames = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    resolve({
      url: location.href,
      title: document.title || '',
      width: window.innerWidth,
      height: window.innerHeight,
    });
  };
  const timer = setTimeout(finish, maxMs);
  const check = () => {
    if (done) return;
    frames += 1;
    if (frames >= 2) {
      if (!isComboboxFill) {
        clearTimeout(timer);
        finish();
        return;
      }
      const active = document.activeElement;
      const ids = ((active && (active.getAttribute('aria-controls') || active.getAttribute('aria-owns'))) || '')
        .split(/\\s+/)
        .filter(Boolean);
      const roots = ids.length ? ids.map((id) => document.getElementById(id)).filter(Boolean) : [document];
      const hasOption = roots.some((root) =>
        Array.from(root.querySelectorAll('[role="option"]')).some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
        }),
      );
      if (hasOption) {
        clearTimeout(timer);
        finish();
        return;
      }
    }
    requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
})`;

export const CDP_POST_ACTION_SETTLE_HELPER_KEY = buildCdpHelperKey(
  '__hi0PostSettle',
  CDP_POST_ACTION_SETTLE_EXPRESSION,
);

export const CDP_NAVIGATE_SETTLE_EXPRESSION = `(maxMs) => new Promise((resolve) => {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    resolve({
      url: location.href,
      title: document.title || '',
      width: window.innerWidth,
      height: window.innerHeight,
    });
  };
  const timer = setTimeout(finish, Math.max(40, Math.min(400, Number(maxMs) || 250)));
  const onReady = () => {
    requestAnimationFrame(() => {
      clearTimeout(timer);
      finish();
    });
  };
  if (document.readyState !== 'loading') {
    onReady();
  } else {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
    window.addEventListener('load', onReady, { once: true });
  }
})`;

export const CDP_NAVIGATE_SETTLE_HELPER_KEY = buildCdpHelperKey(
  '__hi0NavSettle',
  CDP_NAVIGATE_SETTLE_EXPRESSION,
);

/**
 * Validate a CSS selector before passing it to `ui_wait` / `document.querySelector`.
 * Blocks attribute selectors targeting `value` (including CSS escape / namespace bypasses)
 * because frameworks like React mirror controlled password input values into the DOM `value`
 * attribute, which would otherwise allow a char-by-char password-oracle attack.
 */
export function validateWaitSelector(raw: string): { ok: true } | { ok: false; reason: string } {
  const selector = raw.trim();
  if (!selector) return { ok: true };
  if (selector.length > 512) {
    return { ok: false, reason: 'CSS selector exceeds maximum length (512 characters).' };
  }
  if (/[\x00-\x1f\x7f]/.test(selector)) {
    return { ok: false, reason: 'CSS selector contains forbidden control characters.' };
  }

  const decodeCssIdent = (input: string): string =>
    input.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\(.)/g, (_m, hex: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return '';
      }
      return ch ?? '';
    });

  // Pass 1: strip CSS comments outside quoted strings (CSS Syntax L3 discards comments
  // during tokenization without inserting whitespace, so e.g. `[*/*x*/|value^="a"]`
  // becomes `[*|value^="a"]`).
  let stripped = '';
  {
    let k = 0;
    let q: '"' | "'" | null = null;
    while (k < selector.length) {
      const ch = selector[k];
      if (q) {
        if (ch === '\\' && k + 1 < selector.length) {
          stripped += selector.slice(k, k + 2);
          k += 2;
          continue;
        }
        if (ch === q) q = null;
        stripped += ch;
        k += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        stripped += ch;
        k += 1;
        continue;
      }
      if (ch === '/' && selector[k + 1] === '*') {
        const end = selector.indexOf('*/', k + 2);
        if (end === -1) return { ok: false, reason: 'Unterminated CSS comment in selector.' };
        k = end + 2;
        continue;
      }
      if (ch === '\\' && k + 1 < selector.length) {
        stripped += selector.slice(k, k + 2);
        k += 2;
        continue;
      }
      stripped += ch;
      k += 1;
    }
  }

  // Pass 2: scan `[ ... ]` attribute selector blocks on comment-free selector.
  let i = 0;
  let quote: '"' | "'" | null = null;
  const n = stripped.length;
  while (i < n) {
    const ch = stripped[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === '[') {
      // Collect attribute name up to operator or closing bracket.
      let j = i + 1;
      let rawAttr = '';
      while (j < n) {
        const c = stripped[j];
        if (c === '\\' && j + 1 < n) {
          const hexMatch = /^\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/.exec(stripped.slice(j));
          if (hexMatch) {
            rawAttr += hexMatch[0];
            j += hexMatch[0].length;
          } else {
            rawAttr += stripped.slice(j, j + 2);
            j += 2;
          }
          continue;
        }
        if (c === ']' || c === '=' || c === '~' || c === '^' || c === '$' || c === '*') {
          // Handle namespace wildcard `*|attr` cleanly: `*` followed immediately by `|` is namespace, not `*=`
          if (c === '*' && stripped[j + 1] === '|') {
            rawAttr += '*|';
            j += 2;
            continue;
          }
          break;
        }
        if (c === '|') {
          // `|=` is dash-match operator; standalone `|` is namespace separator
          if (stripped[j + 1] === '=') break;
          rawAttr += '|';
          j += 1;
          continue;
        }
        rawAttr += c;
        j += 1;
      }
      const attrTrimmed = rawAttr.trim();
      const pipeIdx = attrTrimmed.lastIndexOf('|');
      const localAttr = pipeIdx >= 0 ? attrTrimmed.slice(pipeIdx + 1).trim() : attrTrimmed;
      const decodedAttr = decodeCssIdent(localAttr).trim().toLowerCase();
      if (decodedAttr === 'value') {
        return {
          ok: false,
          reason:
            "CSS selector may not test the 'value' attribute (blocked to prevent password/input value probing).",
        };
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { ok: true };
}

export const CDP_WAIT_CONDITION_EXPRESSION = `(needleText, selector, urlContains, maxMs) => new Promise((resolve) => {
  const budget = Math.max(40, Math.min(4000, Number(maxMs) || 1000));
  const THROTTLE_MS = 25;
  const FALLBACK_POLL_MS = 500;
  const FALLBACK_SCAN_BUDGET = 1500;
  const MAX_DEPTH = 8;
  const SHOW_ELEMENT = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;
  const VISIBILITY_ATTRS = ['style', 'class', 'hidden', 'open', 'inert', 'content-visibility', 'aria-hidden', 'data-state', 'data-open', 'data-hidden'];
  const hasDomPredicate = Boolean(selector || needleText);
  const OBSERVER_OPTS = selector
    ? { childList: true, subtree: true, characterData: Boolean(needleText), attributes: true }
    : { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: VISIBILITY_ATTRS };
  const needleHasWs = Boolean(needleText) && /\\s/.test(needleText);
  const needleTokens = needleHasWs ? needleText.trim().split(/\\s+/).filter(Boolean) : null;

  let done = false;
  let observing = false;
  let rootsInitialized = false;
  let docInitialTextClean = false;
  let fallbackTick = 0;
  let pollTimer = null;
  let fallbackPollTimer = null;
  let deadlineTimer = null;
  let throttleTimer = null;
  let rafId = null;
  let listenersAttached = false;
  let selectorValidated = !selector;
  let dirty = false;
  let lastCheckAt = 0;
  let lastUrl = '';

  const rootRegistry = new Map();
  const knownFrames = new Map();

  const tryGetContentDoc = (frameEl) => {
    try {
      return frameEl && frameEl.contentDocument ? frameEl.contentDocument : null;
    } catch {
      return null;
    }
  };

  const attachRootObserver = (root, entry) => {
    if (!hasDomPredicate || !observing || done || entry.observer || typeof MutationObserver !== 'function') return;
    try {
      const target = root === document
        ? (document.documentElement || document.body || document)
        : (root.documentElement || root.body || root);
      if (!target) return;
      const mo = new MutationObserver((records) => onMutations(records, root));
      mo.observe(target, OBSERVER_OPTS);
      entry.observer = mo;
    } catch {}
  };

  const registerRoot = (root, depth, ownerEl, isFrameDoc, isShadow) => {
    if (!root || depth > MAX_DEPTH) return false;
    let entry = rootRegistry.get(root);
    let isNew = false;
    if (!entry) {
      entry = {
        depth,
        observer: null,
        ownerEl: ownerEl || null,
        isFrameDoc: Boolean(isFrameDoc),
        isShadow: Boolean(isShadow),
        textDirty: root === document ? !docInitialTextClean : true,
        walker: null,
      };
      rootRegistry.set(root, entry);
      isNew = true;
    } else if (depth < entry.depth) {
      entry.depth = depth;
    }
    if (observing && !entry.observer) {
      attachRootObserver(root, entry);
    }
    return isNew;
  };

  const markAllRootsTextDirty = () => {
    docInitialTextClean = false;
    for (const entry of rootRegistry.values()) {
      entry.textDirty = true;
    }
  };

  const attachFrameListener = (frameEl, frameEntry) => {
    if (!hasDomPredicate || !observing || done || frameEntry.listener) return;
    const onLoad = () => {
      if (done) return;
      const doc = tryGetContentDoc(frameEl);
      for (const [root, entry] of rootRegistry) {
        if (entry.isFrameDoc && entry.ownerEl === frameEl && root !== doc) {
          if (entry.observer) {
            try { entry.observer.disconnect(); } catch {}
            entry.observer = null;
          }
          entry.walker = null;
          rootRegistry.delete(root);
        }
      }
      if (doc && frameEntry.depth < MAX_DEPTH) {
        scanRoot(doc, frameEntry.depth + 1, frameEl, true, false, false);
      }
      runCheck();
    };
    try {
      frameEl.addEventListener('load', onLoad);
      frameEntry.listener = onLoad;
    } catch {}
  };

  const registerFrame = (frameEl, depth, forceRescan) => {
    if (!frameEl || depth >= MAX_DEPTH) return;
    let frameEntry = knownFrames.get(frameEl);
    if (!frameEntry) {
      frameEntry = { depth, listener: null };
      knownFrames.set(frameEl, frameEntry);
    } else if (depth < frameEntry.depth) {
      frameEntry.depth = depth;
    }
    if (observing && !frameEntry.listener) {
      attachFrameListener(frameEl, frameEntry);
    }
    const doc = tryGetContentDoc(frameEl);
    if (doc) {
      scanRoot(doc, depth + 1, frameEl, true, false, forceRescan);
    }
  };

  const inspectElement = (el, depth, forceRescan) => {
    if (!el || depth >= MAX_DEPTH) return;
    if (el.shadowRoot) {
      scanRoot(el.shadowRoot, depth + 1, el, false, true, forceRescan);
    }
    const t = el.tagName ? el.tagName.toUpperCase() : '';
    if (t === 'IFRAME' || t === 'FRAME') {
      registerFrame(el, depth, forceRescan);
    }
  };

  const scanRoot = (root, depth, ownerEl, isFrameDoc, isShadow, forceRescan) => {
    if (!root || depth > MAX_DEPTH) return;
    const isNew = registerRoot(root, depth, ownerEl, isFrameDoc, isShadow);
    if ((!isNew && !forceRescan) || depth >= MAX_DEPTH) return;
    let nodes;
    try {
      nodes = root.querySelectorAll('*');
    } catch {
      return;
    }
    for (let i = 0; i < nodes.length; i += 1) {
      inspectElement(nodes[i], depth, forceRescan);
    }
  };

  const scanElementSubtree = (rootEl, depth) => {
    if (!rootEl || rootEl.nodeType !== 1 || depth >= MAX_DEPTH) return;
    const stack = [rootEl];
    while (stack.length > 0) {
      const el = stack.pop();
      inspectElement(el, depth, false);
      const kids = el.children;
      if (kids && kids.length > 0) {
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          stack.push(kids[i]);
        }
      }
    }
  };

  const fallbackScanRoots = () => {
    for (const [frameEl, frameEntry] of knownFrames) {
      const doc = tryGetContentDoc(frameEl);
      if (doc && frameEntry.depth < MAX_DEPTH && !rootRegistry.has(doc)) {
        scanRoot(doc, frameEntry.depth + 1, frameEl, true, false, false);
      }
    }
    const entries = Array.from(rootRegistry.entries());
    let remaining = FALLBACK_SCAN_BUDGET;
    for (let i = 0; i < entries.length && remaining > 0; i += 1) {
      const [root, entry] = entries[i];
      if (!rootRegistry.has(root) || entry.depth >= MAX_DEPTH) continue;
      const walkRoot = root.documentElement || root.body || root;
      if (!walkRoot) continue;
      const ownerDoc = root.nodeType === 9 ? root : (root.ownerDocument || document);
      if (!ownerDoc || typeof ownerDoc.createTreeWalker !== 'function') continue;
      const rootsLeft = entries.length - i;
      let slice = Math.max(1, Math.floor(remaining / rootsLeft));
      try {
        if (entry.walker) {
          const cur = entry.walker.currentNode;
          if (!cur || (cur !== walkRoot && !cur.isConnected)) {
            entry.walker = null;
          }
        }
        if (!entry.walker) {
          entry.walker = ownerDoc.createTreeWalker(walkRoot, SHOW_ELEMENT);
          if (walkRoot.nodeType === 1) {
            inspectElement(walkRoot, entry.depth, false);
            slice -= 1;
            remaining -= 1;
          }
        }
        while (slice > 0 && remaining > 0) {
          const nextEl = entry.walker.nextNode();
          if (!nextEl) {
            entry.walker = null;
            break;
          }
          inspectElement(nextEl, entry.depth, false);
          slice -= 1;
          remaining -= 1;
        }
      } catch {
        entry.walker = null;
      }
    }
  };

  const pruneDetached = () => {
    if (rootRegistry.size <= 1 && knownFrames.size === 0) return;
    let changed = true;
    let guard = 0;
    while (changed && guard <= MAX_DEPTH + 1) {
      changed = false;
      guard += 1;
      for (const [frameEl, frameEntry] of knownFrames) {
        let connected = false;
        try {
          if (frameEl.isConnected) {
            const ownerDoc = frameEl.ownerDocument;
            connected = ownerDoc === document || rootRegistry.has(ownerDoc);
          }
        } catch {}
        if (!connected) {
          if (frameEntry.listener) {
            try { frameEl.removeEventListener('load', frameEntry.listener); } catch {}
            frameEntry.listener = null;
          }
          knownFrames.delete(frameEl);
          changed = true;
        }
      }
      for (const [root, entry] of rootRegistry) {
        if (root === document) continue;
        let connected = false;
        try {
          if (entry.isFrameDoc) {
            connected = Boolean(
              entry.ownerEl &&
              entry.ownerEl.isConnected &&
              knownFrames.has(entry.ownerEl) &&
              tryGetContentDoc(entry.ownerEl) === root
            );
          } else if (entry.isShadow) {
            if (entry.ownerEl && entry.ownerEl.isConnected) {
              const hostRoot = typeof entry.ownerEl.getRootNode === 'function'
                ? entry.ownerEl.getRootNode()
                : entry.ownerEl.ownerDocument;
              connected = hostRoot === document || rootRegistry.has(hostRoot);
            }
          }
        } catch {}
        if (!connected) {
          if (entry.observer) {
            try { entry.observer.disconnect(); } catch {}
            entry.observer = null;
          }
          entry.walker = null;
          rootRegistry.delete(root);
          changed = true;
        }
      }
    }
  };

  const collectNestedRoots = (forceRescan) => {
    scanRoot(document, 0, null, false, false, forceRescan);
    rootsInitialized = true;
  };

  const ensureRootsInitialized = () => {
    if (!rootsInitialized) collectNestedRoots(true);
  };

  const deepHasSelector = (sel) => {
    if (document.querySelector(sel)) return true;
    ensureRootsInitialized();
    for (const root of rootRegistry.keys()) {
      if (root === document) continue;
      try {
        if (root.querySelector(sel)) return true;
      } catch {}
    }
    return false;
  };

  const textContentCanMatch = (rawText, needle) => {
    if (!rawText) return false;
    if (rawText.includes(needle)) return true;
    if (!needleHasWs) return false;
    if (!needleTokens || needleTokens.length === 0) return true;
    let pos = 0;
    for (let i = 0; i < needleTokens.length; i += 1) {
      const idx = rawText.indexOf(needleTokens[i], pos);
      if (idx === -1) return false;
      pos = idx + needleTokens[i].length;
    }
    return true;
  };

  const rootHasText = (root, needle) => {
    const entry = rootRegistry.get(root);
    if (entry && !entry.textDirty) return false;
    let matched = false;
    try {
      if (root.body) {
        const rawText = root.body.textContent;
        if (typeof rawText === 'string' && !textContentCanMatch(rawText, needle)) {
          matched = false;
        } else {
          matched = (root.body.innerText || '').includes(needle);
        }
      } else {
        matched = (root.textContent || '').includes(needle);
      }
    } catch {
      matched = false;
    }
    if (!matched) {
      if (entry) {
        entry.textDirty = false;
      } else if (root === document) {
        docInitialTextClean = true;
      }
    }
    return matched;
  };

  const deepHasText = (needle) => {
    if (rootHasText(document, needle)) return true;
    ensureRootsInitialized();
    for (const root of rootRegistry.keys()) {
      if (root === document) continue;
      if (rootHasText(root, needle)) return true;
    }
    return false;
  };

  const clearScheduled = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };

  const check = () => {
    lastCheckAt = Date.now();
    dirty = false;
    const url = location.href || '';
    lastUrl = url;
    const title = document.title || '';
    const urlOk = !urlContains || url.includes(urlContains);
    if (!urlOk) {
      if (selector && !selectorValidated) {
        try {
          document.querySelector(selector);
          selectorValidated = true;
        } catch (err) {
          return { matched: false, invalidSelector: true, error: String((err && err.message) || err), url, title };
        }
      }
      return null;
    }
    let hasSelector = true;
    if (selector) {
      try {
        hasSelector = deepHasSelector(selector);
        selectorValidated = true;
      } catch (err) {
        return { matched: false, invalidSelector: true, error: String((err && err.message) || err), url, title };
      }
      if (!hasSelector) return null;
    }
    if (needleText && !deepHasText(needleText)) {
      return null;
    }
    return { matched: true, url, title, hasSelector };
  };

  const finish = (hit) => {
    if (done) return;
    done = true;
    observing = false;
    clearScheduled();
    for (const entry of rootRegistry.values()) {
      if (entry.observer) {
        try { entry.observer.disconnect(); } catch {}
        entry.observer = null;
      }
      entry.walker = null;
    }
    rootRegistry.clear();
    for (const [frameEl, frameEntry] of knownFrames) {
      if (frameEntry.listener) {
        try { frameEl.removeEventListener('load', frameEntry.listener); } catch {}
        frameEntry.listener = null;
      }
    }
    knownFrames.clear();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (fallbackPollTimer !== null) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (listenersAttached) {
      window.removeEventListener('popstate', onUrlChange);
      window.removeEventListener('hashchange', onUrlChange);
      listenersAttached = false;
    }
    resolve(hit || { matched: false, url: location.href || '', title: document.title || '' });
  };

  const runCheck = () => {
    clearScheduled();
    if (done) return;
    const hit = check();
    if (hit) finish(hit);
  };

  const scheduleCheck = () => {
    if (done || rafId !== null || throttleTimer !== null) return;
    const elapsed = Date.now() - lastCheckAt;
    if (elapsed >= THROTTLE_MS) {
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(runCheck);
      }
      throttleTimer = setTimeout(runCheck, THROTTLE_MS);
    } else {
      throttleTimer = setTimeout(runCheck, THROTTLE_MS - elapsed);
    }
  };

  const onMutations = (records, sourceRoot) => {
    if (done) return;
    const sourceEntry = rootRegistry.get(sourceRoot);
    const parentDepth = sourceEntry ? sourceEntry.depth : 0;
    let sawRemoved = false;
    let shouldSchedule = Boolean(selector);
    if (Array.isArray(records)) {
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i];
        if (!rec) continue;
        if (rec.type === 'childList') {
          if (sourceEntry) sourceEntry.textDirty = true;
          shouldSchedule = true;
          if (rec.removedNodes && rec.removedNodes.length > 0) {
            sawRemoved = true;
          }
          if (parentDepth < MAX_DEPTH && rec.addedNodes && rec.addedNodes.length > 0) {
            for (let j = 0; j < rec.addedNodes.length; j += 1) {
              const added = rec.addedNodes[j];
              if (added && added.nodeType === 1) {
                scanElementSubtree(added, parentDepth);
              }
            }
          }
        } else if (rec.type === 'characterData') {
          if (sourceEntry) sourceEntry.textDirty = true;
          shouldSchedule = true;
        } else if (rec.type === 'attributes') {
          if (needleText && sourceEntry && !sourceEntry.textDirty) {
            const target = rec.target;
            if (
              target === sourceRoot.documentElement ||
              target === sourceRoot.body ||
              target === document.documentElement ||
              target === document.body
            ) {
              sourceEntry.textDirty = true;
              shouldSchedule = true;
            } else if (target && target.nodeType === 1) {
              let targetText = '';
              try {
                targetText = target.textContent || '';
              } catch {}
              if (textContentCanMatch(targetText, needleText)) {
                sourceEntry.textDirty = true;
                shouldSchedule = true;
              }
            }
          }
        }
      }
    }
    if (sawRemoved) pruneDetached();
    if (shouldSchedule) {
      dirty = true;
      scheduleCheck();
    }
  };

  const onUrlChange = () => {
    runCheck();
  };

  const onPoll = () => {
    if (done) return;
    if (!hasDomPredicate) {
      if (urlContains) {
        const currentUrl = location.href || '';
        if (currentUrl !== lastUrl && currentUrl.includes(urlContains)) {
          runCheck();
        }
      }
      return;
    }
    const docEntry = rootRegistry.get(document);
    if (!docEntry || !docEntry.observer) {
      pruneDetached();
      collectNestedRoots(true);
      markAllRootsTextDirty();
      runCheck();
      return;
    }
    if (urlContains) {
      const currentUrl = location.href || '';
      if (currentUrl !== lastUrl && currentUrl.includes(urlContains)) {
        runCheck();
        return;
      }
    }
    if (dirty && rafId === null && throttleTimer === null) {
      runCheck();
    }
  };

  const onFallbackPoll = () => {
    if (done) return;
    fallbackTick += 1;
    pruneDetached();
    fallbackScanRoots();
    if (budget < 1200 || fallbackTick % 2 === 0) {
      markAllRootsTextDirty();
    }
    runCheck();
  };

  const immediate = check();
  if (immediate) {
    finish(immediate);
    return;
  }

  observing = true;
  window.addEventListener('popstate', onUrlChange);
  window.addEventListener('hashchange', onUrlChange);
  listenersAttached = true;
  if (hasDomPredicate) {
    registerRoot(document, 0, null, false, false);
    for (const [root, entry] of rootRegistry) {
      attachRootObserver(root, entry);
    }
    for (const [frameEl, frameEntry] of knownFrames) {
      attachFrameListener(frameEl, frameEntry);
    }
  }

  const hasDocObserver = hasDomPredicate && Boolean(rootRegistry.get(document) && rootRegistry.get(document).observer);
  deadlineTimer = setTimeout(() => {
    markAllRootsTextDirty();
    finish(check());
  }, budget);
  if (urlContains || (hasDomPredicate && !hasDocObserver)) {
    pollTimer = setInterval(onPoll, 60);
  }
  if (hasDocObserver && hasDomPredicate && budget > FALLBACK_POLL_MS) {
    fallbackPollTimer = setInterval(onFallbackPoll, FALLBACK_POLL_MS);
  }
})`;

export const CDP_WAIT_CONDITION_HELPER_KEY = buildCdpHelperKey(
  '__hi0WaitCond',
  CDP_WAIT_CONDITION_EXPRESSION,
);

export const SENSITIVE_RECTS_PROBE_EXPRESSION = `(fullPage) => {
  const dpr = window.devicePixelRatio || 1;
  const re = /(^|[\\s_\\-./:])(pass(word|wd|code|phrase)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|cvv|cvc|otp|totp|pin)($|[\\s_\\-./:])/i;
  const acSet = new Set(['current-password','new-password','one-time-code','cc-number','cc-csc']);
  const rects = [];
  const useFullPage = Boolean(fullPage);
  const sx = useFullPage ? (window.scrollX || 0) : 0;
  const sy = useFullPage ? (window.scrollY || 0) : 0;
  const MAX_TRAVERSE_DEPTH = 8;
  const MAX_SCANNED = 6000;
  const SELECTOR = 'input:not([type="button" i]):not([type="submit" i]):not([type="reset" i]):not([type="checkbox" i]):not([type="radio" i]):not([type="file" i]):not([type="hidden" i]),textarea,[data-hi0-secret],[data-secret="true" i]';
  const seenEls = new Set();
  const seenRoots = new Set();
  let scanned = 0;
  const showElement = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;
  const isSensitive = (el) => {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const t = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (tag === 'input' && (t === 'button' || t === 'submit' || t === 'reset' || t === 'checkbox' || t === 'radio' || t === 'file' || t === 'hidden')) return false;
    if (t === 'password' || el.hasAttribute('data-hi0-secret') || (el.getAttribute('data-secret') || '').toLowerCase() === 'true') return true;
    const acAttr = el.getAttribute('autocomplete');
    if (acAttr) {
      const acTokens = acAttr.toLowerCase().split(/\\s+/);
      for (let i = 0; i < acTokens.length; i++) {
        if (acSet.has(acTokens[i])) return true;
      }
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && re.test(String(nameAttr))) return true;
    const idAttr = el.id;
    if (idAttr && re.test(String(idAttr))) return true;
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && re.test(String(ariaLabel))) return true;
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && re.test(String(placeholder))) return true;
    return false;
  };
  const visit = (root, ox, oy, depth) => {
    if (!root || depth > MAX_TRAVERSE_DEPTH || seenRoots.has(root) || scanned >= MAX_SCANNED) return;
    seenRoots.add(root);
    try {
      const matched = root.querySelectorAll(SELECTOR);
      for (const el of matched) {
        if (seenEls.has(el)) continue;
        seenEls.add(el);
        if (!isSensitive(el)) continue;
        const elWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const style = elWin.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        rects.push({ x: (r.left + ox + sx) * dpr, y: (r.top + oy + sy) * dpr, width: r.width * dpr, height: r.height * dpr });
      }
    } catch {}
    if (depth >= MAX_TRAVERSE_DEPTH) return;
    const ownerDoc = root.ownerDocument || root;
    if (!ownerDoc || typeof ownerDoc.createTreeWalker !== 'function') return;
    let walker = null;
    try {
      walker = ownerDoc.createTreeWalker(root, showElement);
    } catch {
      return;
    }
    let node = walker.nextNode();
    while (node) {
      scanned += 1;
      if (scanned >= MAX_SCANNED) break;
      if (node.shadowRoot) {
        visit(node.shadowRoot, ox, oy, depth + 1);
      }
      const tagName = node.tagName ? node.tagName.toUpperCase() : '';
      if (tagName === 'IFRAME' || tagName === 'FRAME') {
        try {
          const fdoc = node.contentDocument;
          if (fdoc) {
            const r = node.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              const win = (node.ownerDocument && node.ownerDocument.defaultView) || window;
              const cs = win.getComputedStyle(node);
              const fx = r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
              const fy = r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
              visit(fdoc, ox + fx, oy + fy, depth + 1);
            }
          }
        } catch {}
      }
      if (scanned >= MAX_SCANNED) break;
      node = walker.nextNode();
    }
  };
  visit(document, 0, 0, 0);
  return { width: window.innerWidth || 0, height: window.innerHeight || 0, dpr, sensitiveRects: rects };
}`;

export const SENSITIVE_RECTS_PROBE_HELPER_KEY = buildCdpHelperKey(
  '__hi0SensitiveRects',
  SENSITIVE_RECTS_PROBE_EXPRESSION,
);

/**
 * Lightweight, read-only DOM state fingerprint probe for unwatched hi0_execute checkpoints.
 * Runs in a single bounded CDP Runtime.evaluate call and returns < 1 KiB of non-sensitive
 * structural signals (or `{ unavailable: true }` for canvas/video-dominant or non-DOM surfaces).
 * Raw form values, password inputs, and sensitive field contents are strictly excluded.
 */
export const DOM_STATE_FINGERPRINT_PROBE_EXPRESSION = `() => {
  try {
    if (typeof document === 'undefined' || !document || !document.documentElement) {
      return { unavailable: true, reason: 'no_document' };
    }
    const vw = Math.round(Number(window.innerWidth) || 0);
    const vh = Math.round(Number(window.innerHeight) || 0);
    const vpArea = vw * vh;
    if (vpArea <= 0) {
      return { unavailable: true, reason: 'empty_viewport' };
    }
    const contentType = String(document.contentType || '').toLowerCase();
    if (
      contentType === 'application/pdf' ||
      contentType.startsWith('image/') ||
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/')
    ) {
      return { unavailable: true, reason: 'non_dom_surface' };
    }
    if (
      document.body &&
      document.body.children &&
      document.body.children.length === 1 &&
      document.body.children[0].tagName === 'EMBED'
    ) {
      return { unavailable: true, reason: 'embed_surface' };
    }

    const mediaEls = document.querySelectorAll('canvas, video');
    const maxMediaScan = Math.min(mediaEls.length, 16);
    let maxSurfaceArea = 0;
    let totalSurfaceArea = 0;
    for (let i = 0; i < maxMediaScan; i += 1) {
      const el = mediaEls[i];
      try {
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        const area = ix * iy;
        if (area > maxSurfaceArea) maxSurfaceArea = area;
        totalSurfaceArea += area;
      } catch {}
    }
    if (maxSurfaceArea / vpArea >= 0.25 || Math.min(totalSurfaceArea, vpArea) / vpArea >= 0.35) {
      return { unavailable: true, reason: 'canvas_or_video_dominant' };
    }

    const fnv1a = (str, seed) => {
      let h = seed >>> 0;
      for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      return h >>> 0;
    };

    const sensitiveRe = /(^|[\\s_\\-./:])(pass(word|wd|code|phrase)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|cvv|cvc|otp|totp|pin)($|[\\s_\\-./:])/i;
    const sensitiveAc = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc']);
    const isSensitiveEl = (el) => {
      if (!el || typeof el.getAttribute !== 'function') return true;
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const t = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
      if (t === 'password' || el.hasAttribute('data-hi0-secret') || String(el.getAttribute('data-secret') || '').toLowerCase() === 'true') {
        return true;
      }
      const ac = el.getAttribute('autocomplete');
      if (ac) {
        const toks = String(ac).toLowerCase().split(/\\s+/);
        for (let i = 0; i < toks.length; i += 1) {
          if (sensitiveAc.has(toks[i])) return true;
        }
      }
      const attrs = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')];
      for (let i = 0; i < attrs.length; i += 1) {
        if (attrs[i] && sensitiveRe.test(String(attrs[i]))) return true;
      }
      return false;
    };

    let active = document.activeElement;
    let shadowDepth = 0;
    while (active && active.shadowRoot && active.shadowRoot.activeElement && shadowDepth < 6) {
      active = active.shadowRoot.activeElement;
      shadowDepth += 1;
    }
    let focus = null;
    if (active && active.tagName) {
      const fTag = String(active.tagName).toLowerCase();
      const fType = fTag === 'input' ? String(active.getAttribute('type') || 'text').toLowerCase() : '';
      const fRole = String(active.getAttribute('role') || '').slice(0, 32);
      let fRect = [0, 0, 0, 0];
      try {
        const fr = active.getBoundingClientRect();
        fRect = [
          Math.round(Number(fr.left) || 0),
          Math.round(Number(fr.top) || 0),
          Math.round(Number(fr.width) || 0),
          Math.round(Number(fr.height) || 0),
        ];
      } catch {}
      focus = {
        tag: fTag,
        ...(fType ? { type: fType } : {}),
        ...(fRole ? { role: fRole } : {}),
        rect: fRect,
      };
      if ((fTag === 'input' || fTag === 'textarea') && !isSensitiveEl(active)) {
        const val = typeof active.value === 'string' ? active.value : '';
        focus.valLen = val.length;
      }
    }

    const modalEls = document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    const maxModalScan = Math.min(modalEls.length, 16);
    let visibleModalCount = 0;
    const modalRects = [];
    for (let i = 0; i < maxModalScan; i += 1) {
      const m = modalEls[i];
      try {
        const cs = window.getComputedStyle(m);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
          continue;
        }
        const mr = m.getBoundingClientRect();
        if (mr.width <= 0 || mr.height <= 0) continue;
        visibleModalCount += 1;
        if (modalRects.length < 4) {
          modalRects.push([
            Math.round(Number(mr.left) || 0),
            Math.round(Number(mr.top) || 0),
            Math.round(Number(mr.width) || 0),
            Math.round(Number(mr.height) || 0),
          ]);
        }
      } catch {}
    }

    let textNodes = 0;
    let textLen = 0;
    let textHash = 2166136261;
    const rootNode = document.body || document.documentElement;
    if (rootNode && typeof document.createTreeWalker === 'function') {
      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'INPUT', 'TEXTAREA']);
      const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
      const walker = document.createTreeWalker(rootNode, showText);
      let scannedNodes = 0;
      let scannedChars = 0;
      let node = walker.nextNode();
      while (node && scannedNodes < 256 && scannedChars < 4096) {
        scannedNodes += 1;
        const parentTag = node.parentElement && node.parentElement.tagName ? node.parentElement.tagName.toUpperCase() : '';
        if (!skipTags.has(parentTag)) {
          const raw = typeof node.nodeValue === 'string' ? node.nodeValue.trim() : '';
          if (raw.length > 0) {
            textNodes += 1;
            textLen += raw.length;
            const remain = 4096 - scannedChars;
            const slice = raw.length > remain ? raw.slice(0, remain) : raw;
            scannedChars += slice.length;
            textHash = fnv1a(slice, textHash ^ raw.length);
          }
        }
        node = walker.nextNode();
      }
    }

    let activeStates = 0;
    try {
      activeStates = document.querySelectorAll(
        'input[type="checkbox"]:checked, input[type="radio"]:checked, [aria-expanded="true"], [aria-selected="true"], [aria-pressed="true"]',
      ).length;
    } catch {}

    const titleStr = String(document.title || '');
    return {
      unavailable: false,
      url: String(window.location && window.location.href ? window.location.href : '').slice(0, 512),
      hash: String(window.location && window.location.hash ? window.location.hash : '').slice(0, 128),
      titleLen: titleStr.length,
      titleHash: fnv1a(titleStr.slice(0, 256), 2166136261),
      vp: [vw, vh],
      scroll: [
        Math.round(Number(window.scrollX) || 0),
        Math.round(Number(window.scrollY) || 0),
        Math.round(Number(document.documentElement.scrollWidth) || 0),
        Math.round(Number(document.documentElement.scrollHeight) || 0),
      ],
      focus,
      modals: { count: visibleModalCount, rects: modalRects },
      elCount: document.getElementsByTagName('*').length,
      bodyChildren: document.body && document.body.children ? document.body.children.length : 0,
      activeStates,
      text: { nodes: textNodes, len: textLen, hash: textHash },
    };
  } catch {
    return { unavailable: true, reason: 'probe_error' };
  }
}`;

export const DOM_STATE_FINGERPRINT_PROBE_HELPER_KEY = buildCdpHelperKey(
  '__hi0DomFingerprint',
  DOM_STATE_FINGERPRINT_PROBE_EXPRESSION,
);

/**
 * Isolated-world visual-coordinate-to-DOM semantic grounding helper.
 * Given logical viewport `(rawX, rawY)` from the live video stream or screenshot,
 * pierces open shadow roots and same-origin iframes to snap onto compact interactive
 * DOM controls (filtering out `<canvas>` / `<video>` so drawing & canvas games stay pixel-exact),
 * returning exact control center, bounding box, accessible name, and password/card secret status.
 */
export const VISUAL_POINT_GROUND_EXPRESSION = `(rawX, rawY, snapRadius = 12) => {
  ${DOM_DEEP_TRAVERSAL_SNIPPET}
  ${DOM_SECRET_FIELD_CHECK_HELPER}
  const pageMeta = {
    url: (window.location && window.location.href) || '',
    title: (document && document.title) || '',
    viewport: {
      width: window.innerWidth || 0,
      height: window.innerHeight || 0,
    },
  };
  const INTERACTIVE_SEL =
    'button, a[href], input, textarea, select, summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="combobox"], [role="textbox"], [role="searchbox"], [tabindex]:not([tabindex="-1"])';
  const hitDeepPoint = (px, py) => {
    let doc = document;
    let lx = px;
    let ly = py;
    let ox = 0;
    let oy = 0;
    let el = null;
    for (let depth = 0; depth < MAX_TRAVERSE_DEPTH && doc; depth += 1) {
      const hit = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(lx, ly) : null;
      if (!hit || hit === el) break;
      el = hit;
      if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
        const inner = el.shadowRoot.elementFromPoint(lx, ly);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
      if (tag === 'IFRAME' || tag === 'FRAME') {
        try {
          if (el.contentDocument) {
            const off = getFrameContentOffset(el);
            ox += off.x;
            oy += off.y;
            lx -= off.x;
            ly -= off.y;
            doc = el.contentDocument;
            continue;
          }
        } catch {}
      }
      break;
    }
    return { el, ox, oy };
  };
  const extractAccessibleName = (ctrl) => {
    const raw =
      ctrl.getAttribute?.('aria-label') ||
      ctrl.getAttribute?.('title') ||
      ctrl.getAttribute?.('placeholder') ||
      ctrl.getAttribute?.('alt') ||
      (typeof ctrl.innerText === 'string' && ctrl.innerText.trim() ? ctrl.innerText : '') ||
      (typeof ctrl.textContent === 'string' && ctrl.textContent.trim() ? ctrl.textContent : '') ||
      (ctrl.tagName === 'INPUT' ? ctrl.getAttribute?.('value') || '' : '');
    return String(raw || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  };
  const inspectHit = (px, py) => {
    const { el, ox, oy } = hitDeepPoint(px, py);
    if (!el || typeof el.tagName !== 'string') return { kind: 'miss', hitProtected: false };
    const elProtected = Boolean(classifyDomSecretElement(el).protected);
    const tag = el.tagName.toUpperCase();
    const ctrl = typeof el.closest === 'function' ? el.closest(INTERACTIVE_SEL) : null;
    if (!ctrl) {
      if (tag === 'CANVAS' || tag === 'VIDEO') {
        return { kind: 'canvas', tag: tag.toLowerCase(), hitProtected: elProtected };
      }
      return { kind: 'miss', hitProtected: elProtected };
    }
    const ctrlTag = ctrl.tagName.toLowerCase();
    if (ctrlTag === 'canvas' || ctrlTag === 'video') {
      return { kind: 'canvas', tag: ctrlTag, hitProtected: elProtected };
    }
    const win = (ctrl.ownerDocument && ctrl.ownerDocument.defaultView) || window;
    const cs = win.getComputedStyle(ctrl);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity || '1') <= 0.04) {
      return { kind: 'miss', hitProtected: Boolean(elProtected || classifyDomSecretElement(ctrl).protected) };
    }
    const r = ctrl.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.width > 480 || r.height > 180) {
      return { kind: 'miss', hitProtected: Boolean(elProtected || classifyDomSecretElement(ctrl).protected) };
    }
    const left = Math.round(r.left + ox);
    const top = Math.round(r.top + oy);
    const width = Math.round(r.width);
    const height = Math.round(r.height);
    const role = (ctrl.getAttribute?.('role') || ctrlTag).toLowerCase();
    const inputType =
      ctrlTag === 'input'
        ? String(ctrl.getAttribute?.('type') || ctrl.type || 'text').toLowerCase()
        : undefined;
    const hitProtected = Boolean(elProtected || classifyDomSecretElement(ctrl).protected);
    return {
      kind: 'control',
      tag: ctrlTag,
      role,
      name: extractAccessibleName(ctrl),
      cx: Math.round(left + width / 2),
      cy: Math.round(top + height / 2),
      left,
      top,
      width,
      height,
      ...(inputType ? { inputType } : {}),
      ...(hitProtected ? { protectedSecret: true } : {}),
      hitProtected,
    };
  };
  const direct = inspectHit(rawX, rawY);
  if (direct.kind === 'control' || direct.kind === 'canvas') {
    return { ...direct, inside: true, ...pageMeta };
  }
  const r = Math.max(0, Math.min(20, Math.round(Number(snapRadius) || 0)));
  if (r <= 0) return { ...direct, ...pageMeta };
  const offsets = [
    [r, 0], [-r, 0], [0, r], [0, -r],
    [Math.round(r * 0.7), Math.round(r * 0.7)],
    [-Math.round(r * 0.7), Math.round(r * 0.7)],
    [Math.round(r * 0.7), -Math.round(r * 0.7)],
    [-Math.round(r * 0.7), -Math.round(r * 0.7)],
  ];
  let best = null;
  let bestDist = Infinity;
  for (const [dx, dy] of offsets) {
    const cand = inspectHit(rawX + dx, rawY + dy);
    if (cand.kind === 'control') {
      const dist = Math.hypot(cand.cx - rawX, cand.cy - rawY);
      if (dist < bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
  }
  return best ? { ...best, inside: false, ...pageMeta } : { ...direct, ...pageMeta };
}`;

export const VISUAL_POINT_GROUND_HELPER_KEY = buildCdpHelperKey(
  '__hi0VisualPointGround',
  VISUAL_POINT_GROUND_EXPRESSION,
);

export const KEY_CODE_MAP: Record<string, { code: string; key: string; keyCode: number }> = {
  Enter: { code: 'Enter', key: 'Enter', keyCode: 13 },
  Return: { code: 'Enter', key: 'Enter', keyCode: 13 },
  Tab: { code: 'Tab', key: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', key: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', key: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', key: 'Delete', keyCode: 46 },
  Space: { code: 'Space', key: ' ', keyCode: 32 },
  Home: { code: 'Home', key: 'Home', keyCode: 36 },
  End: { code: 'End', key: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', key: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', key: 'PageDown', keyCode: 34 },
  ArrowUp: { code: 'ArrowUp', key: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', key: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', key: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', key: 'ArrowRight', keyCode: 39 },
};
