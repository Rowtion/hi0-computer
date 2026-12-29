#!/usr/bin/env node
/**
 * Hi0 Design System Automated Quality Gate (`pnpm design:check`)
 *
 * Verifies:
 *   1. All foreground/background pairs in tokens.json meet WCAG AA (>= 4.5:1 for text, >= 7.0:1 for terminal)
 *      and typography locales converge strictly to zh-Hans & en.
 *   2. Generated runtime targets (space-console CSS tokens & Foot light/dark configs) exist and match build-tokens.mjs byte-for-byte.
 *   3. First-party icons in AppIcon.tsx follow borderless Switch 2 sculpted grammar (no Hi0IconPlate base plate).
 *   4. Foot light/dark configs remain Foot 1.21-safe.
 *   5. Material Design 3 Matte MUST rules: zero `backdrop-filter: blur(...)` (`glassBlur: 0px`), zero `Sparkles` / literal `✨`.
 *   6. Bilingual i18n MUST rules: strictly `zh-Hans` & `en` locale directories with 1:1 namespace key parity.
 *   7. Dark-capable CSS foreground declarations (`color`, `--badge-foreground`, `--badge-color`) use `--hi0-accent-text` (or `--hi0-accent-on`), never fill-only `--hi0-accent`.
 *   8. Orphaned CSS selector gate: every `.hi0-*` class selector in `apps/space-console/src` CSS files (outside generated/vendor files and documented dynamic prefixes) is referenced in console sources or `index.html`.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileTokensTargets } from './build-tokens.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultPkgRoot = resolve(__dirname, '..');
const defaultRepoRoot = resolve(defaultPkgRoot, '..', '..');

function parseColor(color) {
  if (typeof color !== 'string') {
    throw new Error(`Unsupported color value: ${String(color)}`);
  }
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const clean = trimmed.slice(1);
    if (clean.length === 3) {
      return [
        parseInt(clean[0] + clean[0], 16),
        parseInt(clean[1] + clean[1], 16),
        parseInt(clean[2] + clean[2], 16),
        1,
      ];
    }
    if (clean.length === 6) {
      const n = parseInt(clean, 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
    }
    throw new Error(`Unsupported hex color: ${color}`);
  }

  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    let a = 1;
    if (rgbaMatch[4] !== undefined) {
      a = rgbaMatch[4].endsWith('%') ? Number(rgbaMatch[4].slice(0, -1)) / 100 : Number(rgbaMatch[4]);
    }
    if ([r, g, b, a].some((v) => Number.isNaN(v))) {
      throw new Error(`Invalid rgb/rgba color: ${color}`);
    }
    return [r, g, b, Math.min(1, Math.max(0, a))];
  }

  throw new Error(`Unsupported color format: ${color}`);
}

function compositeOver([fr, fg, fb, fa], [br, bg, bb]) {
  return [
    fr * fa + br * (1 - fa),
    fg * fa + bg * (1 - fa),
    fb * fa + bb * (1 - fa),
  ];
}

function relativeLuminance([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

export function contrastRatio(colorA, colorB, backdrop = null) {
  const fg = parseColor(colorA);
  const bg = parseColor(colorB);

  let bgRgb;
  if (bg[3] < 1) {
    if (!backdrop) {
      throw new Error(`Translucent background "${colorB}" requires a backdrop color for compositing`);
    }
    const base = parseColor(backdrop);
    if (base[3] < 1) {
      throw new Error(`Backdrop color "${backdrop}" must be opaque`);
    }
    bgRgb = compositeOver(bg, base);
  } else {
    bgRgb = [bg[0], bg[1], bg[2]];
  }

  const fgRgb = fg[3] < 1 ? compositeOver(fg, bgRgb) : [fg[0], fg[1], fg[2]];
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = resolve(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, exts, out);
    else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
  }
  return out;
}

const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;
const LOCALE_NAMESPACES = ['core', 'desktop', 'settings', 'apps'];
const RATCHET_BASELINE_REL = 'packages/design-system/ratchet-baseline.json';
const RATCHET_METRICS = [
  'rawButtons',
  'rawInputs',
  'rawSelects',
  'rawTextareas',
  'rawDialogs',
  'tsxColors',
  'hardcodedColors',
  'pixelRadii',
];

const RAW_BUTTON_RE = /<button\b/g;
const RAW_INPUT_RE = /<input\b/g;
const RAW_SELECT_RE = /<select\b/g;
const RAW_TEXTAREA_RE = /<textarea\b/g;
const RAW_DIALOG_RE = /(?<!\[)\brole\s*=\s*(?:["']dialog["']|\{\s*["']dialog["']\s*\})/g;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_HEX_COLOR_RE = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
const CSS_FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(/gi;
const CSS_PIXEL_RADIUS_RE =
  /\bborder-(?:(?:top|bottom)-(?:left|right)-)?radius\s*:[^;{}]*\b[1-9]\d*(?:\.\d+)?px\b/gi;

const TSX_COLOR_EXEMPT_PATHS = new Set([
  'apps/space-console/src/AppIcon.tsx',
  'apps/space-console/src/managed-agent/ProviderBrandIcon.tsx',
]);

function isRatchetExemptPath(relPath) {
  return (
    relPath === 'apps/space-console/src/styles/generated-tokens.css' ||
    relPath.startsWith('apps/space-console/src/ui/') ||
    relPath.startsWith('apps/space-console/src/components/arc/') ||
    relPath.startsWith('apps/space-console/src/vendor/arc/') ||
    relPath.startsWith('apps/space-console/src/components/liquid-glass/')
  );
}

function isTsxColorExemptPath(relPath) {
  return TSX_COLOR_EXEMPT_PATHS.has(relPath);
}

export function auditConsoleRatchet(repoRoot = defaultRepoRoot) {
  const consoleSrcRoot = resolve(repoRoot, 'apps/space-console/src');
  const files = {};
  if (!existsSync(consoleSrcRoot)) return files;

  const tsxFiles = walkFiles(consoleSrcRoot, ['.tsx']).sort();
  for (const full of tsxFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    if (isRatchetExemptPath(relPath)) continue;
    const src = readFileSync(full, 'utf8');
    const rawButtons = (src.match(RAW_BUTTON_RE) || []).length;
    const rawInputs = (src.match(RAW_INPUT_RE) || []).length;
    const rawSelects = (src.match(RAW_SELECT_RE) || []).length;
    const rawTextareas = (src.match(RAW_TEXTAREA_RE) || []).length;
    const rawDialogs = (src.match(RAW_DIALOG_RE) || []).length;
    const tsxColors = isTsxColorExemptPath(relPath)
      ? 0
      : (src.match(CSS_HEX_COLOR_RE) || []).length + (src.match(CSS_FUNC_COLOR_RE) || []).length;
    const entry = {};
    if (rawButtons > 0) entry.rawButtons = rawButtons;
    if (rawInputs > 0) entry.rawInputs = rawInputs;
    if (rawSelects > 0) entry.rawSelects = rawSelects;
    if (rawTextareas > 0) entry.rawTextareas = rawTextareas;
    if (rawDialogs > 0) entry.rawDialogs = rawDialogs;
    if (tsxColors > 0) entry.tsxColors = tsxColors;
    if (Object.keys(entry).length > 0) {
      files[relPath] = entry;
    }
  }

  const cssFiles = walkFiles(consoleSrcRoot, ['.css']).sort();
  for (const full of cssFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    if (isRatchetExemptPath(relPath)) continue;
    const stripped = readFileSync(full, 'utf8').replace(CSS_COMMENT_RE, '');
    const hexCount = (stripped.match(CSS_HEX_COLOR_RE) || []).length;
    const funcCount = (stripped.match(CSS_FUNC_COLOR_RE) || []).length;
    const hardcodedColors = hexCount + funcCount;
    const pixelRadii = (stripped.match(CSS_PIXEL_RADIUS_RE) || []).length;
    const entry = {};
    if (hardcodedColors > 0) entry.hardcodedColors = hardcodedColors;
    if (pixelRadii > 0) entry.pixelRadii = pixelRadii;
    if (Object.keys(entry).length > 0) {
      files[relPath] = entry;
    }
  }

  const sorted = {};
  for (const key of Object.keys(files).sort()) {
    sorted[key] = files[key];
  }
  return sorted;
}

const FOREGROUND_ACCENT_PROPS = new Set(['color', '--badge-foreground', '--badge-color']);
const PRIMARY_ALLOWED_ACCENT_RE = /^var\(\s*--hi0-accent-(?:text|on)(?![-a-zA-Z0-9_])/;
const DISALLOWED_ACCENT_RE = /var\(\s*--hi0-accent(?!-(?:text|on)(?![-a-zA-Z0-9_]))/;
const LIGHT_ONLY_SELECTOR_RE = /(?::root)?\[data-(?:hi0-)?theme\s*=\s*['"]light['"]\]/i;
const LIGHT_ONLY_MEDIA_RE = /^@media\b[^;]*\(\s*prefers-color-scheme\s*:\s*light\s*\)/i;

function stripCssCommentsPreserveLines(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function splitSelectorList(selector) {
  const parts = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < selector.length) {
        current += selector[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function isLightOnlyBlockStack(stack) {
  for (const block of stack) {
    if (block.isAtRule) {
      if (LIGHT_ONLY_MEDIA_RE.test(block.header)) return true;
      continue;
    }
    const selectors = splitSelectorList(block.header);
    if (selectors.length > 0 && selectors.every((sel) => LIGHT_ONLY_SELECTOR_RE.test(sel))) {
      return true;
    }
  }
  return false;
}

export function findAccentForegroundViolations(css) {
  const cleaned = stripCssCommentsPreserveLines(css);
  const violations = [];
  const stack = [];
  let tokenStart = 0;
  let parenDepth = 0;
  let quote = null;

  const inspectDeclaration = (raw, startIndex) => {
    if (stack.length === 0 || isLightOnlyBlockStack(stack)) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) return;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    if (!FOREGROUND_ACCENT_PROPS.has(prop)) return;
    const value = trimmed.slice(colonIdx + 1).trim();
    if (PRIMARY_ALLOWED_ACCENT_RE.test(value)) return;
    if (!DISALLOWED_ACCENT_RE.test(value)) return;

    const leadingWs = raw.length - raw.trimStart().length;
    const declOffset = startIndex + leadingWs;
    const line = cleaned.slice(0, declOffset).split('\n').length;
    const selector = stack
      .filter((b) => !b.isAtRule)
      .map((b) => b.header.replace(/\s+/g, ' '))
      .join(' > ');
    violations.push({ line, selector: selector || '<root>', property: prop, value });
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote) {
      if (ch === '\\' && i + 1 < cleaned.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '{' && parenDepth === 0) {
      const header = cleaned.slice(tokenStart, i).trim();
      stack.push({ header, isAtRule: header.startsWith('@') });
      tokenStart = i + 1;
    } else if (ch === '}' && parenDepth === 0) {
      inspectDeclaration(cleaned.slice(tokenStart, i), tokenStart);
      stack.pop();
      tokenStart = i + 1;
    } else if (ch === ';' && parenDepth === 0) {
      inspectDeclaration(cleaned.slice(tokenStart, i), tokenStart);
      tokenStart = i + 1;
    }
  }

  return violations;
}

export function findAccessibleNameViolations(src) {
  const violations = [];
  const tagRe = /<(IconButton|Button|button)(?=[\s/>])/g;

  const findTagEnd = (text, start) => {
    let braceDepth = 0;
    let quote = null;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\' && i + 1 < text.length) {
          i++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        return i;
      }
    }
    return -1;
  };

  const findClosingTag = (text, tagName, afterOpen) => {
    const nestedRe = new RegExp(`<(\\/)?${tagName}(?=[\\s/>])`, 'g');
    nestedRe.lastIndex = afterOpen;
    let depth = 1;
    let m;
    while ((m = nestedRe.exec(text)) !== null) {
      const isClose = Boolean(m[1]);
      if (isClose) {
        depth--;
        if (depth === 0) return m.index;
      } else {
        const end = findTagEnd(text, m.index + m[0].length);
        if (end !== -1 && text[end - 1] !== '/') {
          depth++;
        }
      }
    }
    return -1;
  };

  const extractJsxExprAttr = (attrs, attrName) => {
    const startRe = new RegExp(`\\b${attrName}\\s*=\\s*\\{`);
    const m = startRe.exec(attrs);
    if (!m) return null;
    const exprStart = m.index + m[0].length;
    const stack = ['brace'];
    let quote = null;
    for (let i = exprStart; i < attrs.length; i++) {
      const ch = attrs[i];
      const top = stack[stack.length - 1];
      if (quote) {
        if (ch === '\\' && i + 1 < attrs.length) {
          i++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (top === 'template') {
        if (ch === '\\' && i + 1 < attrs.length) {
          i++;
        } else if (ch === '`') {
          stack.pop();
        } else if (ch === '$' && attrs[i + 1] === '{') {
          stack.push('brace');
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '`') {
        stack.push('template');
      } else if (ch === '{') {
        stack.push('brace');
      } else if (ch === '}') {
        stack.pop();
        if (stack.length === 0) {
          return attrs.slice(exprStart, i).trim();
        }
      }
    }
    return null;
  };

  const extractAriaLabelValue = (attrs) => {
    const strMatch = attrs.match(/\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (strMatch) {
      return { kind: 'literal', value: strMatch[1] ?? strMatch[2] ?? '' };
    }
    const expr = extractJsxExprAttr(attrs, 'aria-label');
    if (expr !== null) {
      const exprLiteralMatch = expr.match(/^(?:"([^"]*)"|'([^']*)')$/);
      if (exprLiteralMatch) {
        return { kind: 'literal', value: exprLiteralMatch[1] ?? exprLiteralMatch[2] ?? '' };
      }
      const identMatch = expr.match(/^([A-Za-z_$][\w$]*)$/);
      if (identMatch) {
        return { kind: 'ident', value: identMatch[1] };
      }
      if (expr.startsWith('`') && expr.endsWith('`')) {
        return { kind: 'template', value: expr };
      }
      return { kind: 'expr', value: expr };
    }
    if (/\baria-label\s*=/.test(attrs)) {
      return { kind: 'expr', value: '' };
    }
    return null;
  };

  const stripHiddenElements = (inner) => {
    // Remove self-closing tags with aria-hidden="true" or aria-hidden={true} or aria-hidden
    let out = inner.replace(/<[A-Za-z][\w.]*(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*\baria-hidden(?:\s*=\s*(?:"true"|'true'|\{\s*true\s*\}))?(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*\/>/g, '');
    // Remove JSX comments
    out = out.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
    return out;
  };

  const isOnlyAriaHiddenIcons = (inner) => {
    if (!/\baria-hidden(?:\s*=\s*(?:"true"|'true'|\{\s*true\s*\}))?/.test(inner)) {
      return false;
    }
    const stripped = stripHiddenElements(inner)
      // Remove simple ternary punctuation wrapping icon-only branches: `{cond ? : }`
      .replace(/\{[^{}]*\?[^{}]*:[^{}]*\}/g, (expr) => {
        const cleaned = stripHiddenElements(expr);
        // If after stripping aria-hidden self-closing icons the ternary branches are empty, treat as icon-only
        return /^\{[^?]+\?\s*:\s*\}$/.test(cleaned.trim()) ? '' : cleaned;
      })
      .trim();
    return stripped === '';
  };

  let match;
  while ((match = tagRe.exec(src)) !== null) {
    const tagName = match[1];
    const openEnd = findTagEnd(src, match.index + match[0].length);
    if (openEnd === -1) continue;
    const selfClosing = src[openEnd - 1] === '/';
    const attrs = src.slice(match.index + match[0].length, selfClosing ? openEnd - 1 : openEnd);
    const line = src.slice(0, match.index).split('\n').length;

    const hasSpread = /\{\.\.\./.test(attrs);
    const hasAriaLabelledBy = /\baria-labelledby\s*=/.test(attrs);
    const ariaLabel = extractAriaLabelValue(attrs);
    const hasAccessibleName =
      hasAriaLabelledBy ||
      (ariaLabel !== null && (ariaLabel.kind !== 'literal' || ariaLabel.value.trim().length > 0));

    const isExplicitIconOnly =
      tagName === 'IconButton' ||
      /\biconOnly(?:\s*=\s*\{\s*true\s*\}|(?=\s|$|\/|>))/.test(attrs) ||
      /\bsize\s*=\s*(?:"icon"|'icon'|\{\s*["']icon["']\s*\})/.test(attrs);

    let inner = '';
    if (!selfClosing) {
      const closeIdx = findClosingTag(src, tagName, openEnd + 1);
      if (closeIdx !== -1) {
        inner = src.slice(openEnd + 1, closeIdx);
      }
    }

    if (!hasSpread && !hasAccessibleName) {
      if (isExplicitIconOnly) {
        violations.push({
          code: 'A11Y ICON BUTTON',
          line,
          message: `<${tagName}> is marked icon-only but omits aria-label or aria-labelledby.`,
        });
      } else if (inner && isOnlyAriaHiddenIcons(inner)) {
        violations.push({
          code: 'A11Y ICON BUTTON',
          line,
          message: `<${tagName}> renders only aria-hidden icon(s) without visible text, aria-label, or aria-labelledby.`,
        });
      }
    }

    // Check WCAG 2.5.3 Label in Name: aria-label must not hide/mismatch visible button text
    if (ariaLabel && inner && !isExplicitIconOnly && !/\bVisuallyHidden\b/.test(inner)) {
      const visibleMarkup = stripHiddenElements(inner);
      const extractI18nKeys = (text) =>
        [...text.matchAll(/\bt\(\s*(?:"([^"]+)"|'([^']+)')/g)].map((m) => m[1] ?? m[2]);
      const extractTernaryLiterals = (text) => {
        const literals = [];
        for (const m of text.matchAll(
          /\?\s*(?:"([^"]+)"|'([^']+)')\s*:\s*(?:"([^"]+)"|'([^']+)')/g,
        )) {
          literals.push(m[1] ?? m[2], m[3] ?? m[4]);
        }
        return literals;
      };
      if (ariaLabel.kind === 'literal' && ariaLabel.value.trim()) {
        // Only check when visible markup contains plain text and no dynamic `{...}` expressions
        if (!/\{/.test(visibleMarkup)) {
          const visibleText = visibleMarkup
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (
            visibleText.length >= 2 &&
            !ariaLabel.value.toLowerCase().includes(visibleText.toLowerCase())
          ) {
            violations.push({
              code: 'A11Y LABEL IN NAME',
              line,
              message: `<${tagName}> aria-label="${ariaLabel.value}" hides visible button text "${visibleText}" (WCAG 2.5.3).`,
            });
          }
        }
      } else if (ariaLabel.kind === 'ident') {
        const textOnly = visibleMarkup.replace(/<[^>]+>/g, ' ').trim();
        const visibleIdentMatch = textOnly.match(/^\{\s*([A-Za-z_$][\w$]*)\s*\}$/);
        if (visibleIdentMatch) {
          const visIdent = visibleIdentMatch[1];
          const aLow = ariaLabel.value.toLowerCase();
          const vLow = visIdent.toLowerCase();
          if (
            ariaLabel.value !== visIdent &&
            !aLow.includes(vLow) &&
            !vLow.includes(aLow) &&
            !aLow.endsWith('aria') &&
            !aLow.endsWith('arialabel')
          ) {
            violations.push({
              code: 'A11Y LABEL IN NAME',
              line,
              message: `<${tagName}> aria-label={${ariaLabel.value}} may hide visible label {${visIdent}} (WCAG 2.5.3).`,
            });
          }
        }
      } else if (
        (ariaLabel.kind === 'template' || ariaLabel.kind === 'expr') &&
        ariaLabel.value.trim()
      ) {
        const visibleTextMarkup = visibleMarkup.replace(/<[^>]+>/g, ' ');
        const visibleKeys = [...new Set(extractI18nKeys(visibleTextMarkup))];
        const ariaKeys = [...new Set(extractI18nKeys(ariaLabel.value))];
        const hasVisibleConditional = /\?[\s\S]*:/.test(visibleTextMarkup);
        const isKeyCovered = (visKey) =>
          ariaKeys.some(
            (ak) => ak === visKey || ak.toLowerCase().startsWith(visKey.toLowerCase()),
          );
        const missingKeys = visibleKeys.filter((k) => !isKeyCovered(k));

        if (
          missingKeys.length > 0 &&
          (ariaLabel.kind === 'template' || hasVisibleConditional || ariaKeys.length > 0)
        ) {
          const isSingleAriaKeyExpr =
            ariaLabel.kind === 'expr' &&
            !hasVisibleConditional &&
            ariaKeys.length === 1 &&
            ariaKeys.every((k) => /aria$/i.test(k));
          if (!isSingleAriaKeyExpr) {
            violations.push({
              code: 'A11Y LABEL IN NAME',
              line,
              message: `<${tagName}> aria-label expression omits visible i18n key(s) ${missingKeys.map((k) => `'${k}'`).join(', ')} (WCAG 2.5.3).`,
            });
          }
        } else if (hasVisibleConditional) {
          const ternaryLiterals = extractTernaryLiterals(visibleTextMarkup);
          const missingLiterals = ternaryLiterals.filter(
            (lit) =>
              lit.trim().length >= 2 && !ariaLabel.value.toLowerCase().includes(lit.toLowerCase()),
          );
          if (missingLiterals.length > 0) {
            violations.push({
              code: 'A11Y LABEL IN NAME',
              line,
              message: `<${tagName}> aria-label expression omits conditional visible label(s) ${missingLiterals.map((l) => `"${l}"`).join(', ')} (WCAG 2.5.3).`,
            });
          }
        } else if (ariaLabel.kind === 'template' && !/\{/.test(visibleTextMarkup)) {
          const visibleText = visibleTextMarkup.replace(/\s+/g, ' ').trim();
          if (
            visibleText.length >= 2 &&
            !ariaLabel.value.toLowerCase().includes(visibleText.toLowerCase())
          ) {
            violations.push({
              code: 'A11Y LABEL IN NAME',
              line,
              message: `<${tagName}> aria-label template hides visible button text "${visibleText}" (WCAG 2.5.3).`,
            });
          }
        }
      }
    }
  }

  return violations;
}

/**
 * Generated and vendor stylesheet paths exempt from orphaned `.hi0-*` selector checks.
 */
export const ORPHANED_SELECTOR_EXEMPT_PATHS = [
  'apps/space-console/src/styles/generated-tokens.css',
  'apps/space-console/src/vendor/arc/',
];

/**
 * Documented allowlist of `.hi0-*` class prefixes constructed dynamically via template literals
 * or runtime expressions in `apps/space-console/src/` (e.g. `` `hi0-win-resize--${edge}` ``).
 */
export const ORPHANED_SELECTOR_DYNAMIC_PREFIXES = [
  'hi0-dwidget-slot--',
  'hi0-iui--',
  'hi0-iui__text--',
  'hi0-macset__theme-preview--',
  'hi0-net-ledger__pill--',
  'hi0-run-ring__seg--',
  'hi0-spatial-deliverable--',
  'hi0-spirit-shell--',
  'hi0-suspense-fallback--',
  'hi0-win-ghost--',
  'hi0-win-resize--',
];

/**
 * Shared design-system utility classes defined in `global.css` for opt-in styling and regression tests.
 */
const ORPHANED_SELECTOR_UTILITY_CLASSES = new Set([
  'hi0-focus-ring',
  'hi0-focus-ring-within',
  'hi0-icon-hit-24--pseudo',
]);

/**
 * Pre-existing unreferenced `.hi0-*` classes in non-target stylesheets outside the five cleaned files.
 * Do not add new entries; remove entries as those stylesheets are cleaned up.
 */
const ORPHANED_SELECTOR_LEGACY_ALLOWLIST = {
  'apps/space-console/src/agent-island/activity-hierarchy.css': new Set([
    'hi0-hier__switcher',
    'hi0-hier__session-pill',
    'hi0-hier__dot',
    'hi0-hier__hero-icon',
    'hi0-hier__phase-status',
    'hi0-hier__phase-alert-dot',
  ]),
  'apps/space-console/src/artifacts/artifact-shell.css': new Set([
    'hi0-art-gallery-section',
    'hi0-art-gallery-head',
    'hi0-art-gallery-title',
    'hi0-art-cap-chips',
    'hi0-art-cap-chip',
    'hi0-art-code',
    'hi0-art-viewport-group',
    'hi0-art-share-error',
    'hi0-art-error-msg',
    'hi0-art-viewport-group--menu',
    'hi0-art-menu-subtrigger',
    'hi0-art-menu-subvalue',
  ]),
  'apps/space-console/src/artifacts/artifacts-library-window.css': new Set([
    'hi0-artlib-hover-btn--danger',
    'hi0-artlib-globe-btn--danger',
  ]),
  'apps/space-console/src/components/hi0-browser.css': new Set([
    'hi0-browser-spatial-card__zoom',
    'hi0-browser-tab',
    'hi0-browser-tab-close',
    'hi0-browser-layout-btn',
    'hi0-browser-canvas-hud__btn',
    'hi0-browser-canvas-hud__fit',
  ]),
  'apps/space-console/src/managed-agent/hi0-im-panel.css': new Set([
    'hi0-im__attachments-grid',
    'hi0-im__img-badge',
  ]),
  'apps/space-console/src/managed-agent/hi0-shell-rail.css': new Set([
    'hi0-m3-rail__subdivider',
    'hi0-m3-rail__slot',
    'hi0-m3-rail__marker',
    'hi0-m3-rail__marker-dot',
    'hi0-m3-rail__status-dot',
    'hi0-m3-rail__close',
  ]),
  'apps/space-console/src/managed-agent/intelligent-ui.css': new Set([
    'hi0-iui__icon',
  ]),
  'apps/space-console/src/managed-agent/live-voice-overlays.css': new Set([
    'hi0-spirit-voice-btn',
    'hi0-spirit-live-caption',
    'hi0-spirit-live-caption--dual',
    'hi0-spirit-live-caption__tracks',
    'hi0-spirit-live-caption__track',
    'hi0-spirit-live-caption__text',
    'hi0-spirit-live-caption__controls',
    'hi0-spirit-live-caption--orb',
    'hi0-spirit-live-caption--capsule',
    'hi0-spirit-live-caption--panel',
    'hi0-spirit-live-caption__dot',
    'hi0-spirit-live-caption__badge',
    'hi0-spirit-live-caption__model',
    'hi0-live-subtitles__stack',
    'hi0-live-subtitles__line--secondary',
    'hi0-spirit-orb-settings-trigger',
    'hi0-spirit-orb-position-trigger',
  ]),
  'apps/space-console/src/managed-agent/managed-stage.css': new Set([
    'hi0-mqcard__opt-desc',
    'hi0-spirit-dock__hover-stop',
    'hi0-spirit-orb-position-trigger',
    'hi0-spirit-orb-settings-trigger',
    'hi0-spirit-capsule__imgs',
    'hi0-spirit-duplex-switch',
    'hi0-spirit-duplex-switch--panel',
    'hi0-spirit-duplex-switch__btn',
    'hi0-spirit-panel__duplex-bar',
    'hi0-spirit-panel__duplex-hint',
    'hi0-spirit-sidecar',
    'hi0-spirit-sidecar--inline',
    'hi0-spirit-sidecar__head',
    'hi0-spirit-sidecar__badge',
    'hi0-spirit-sidecar__q',
    'hi0-spirit-sidecar__close',
    'hi0-spirit-sidecar__body',
    'hi0-spirit-sidecar__pending',
    'hi0-spirit-sidecar__err',
  ]),
};

function isOrphanedSelectorExemptPath(relPath) {
  return ORPHANED_SELECTOR_EXEMPT_PATHS.some((exempt) =>
    exempt.endsWith('/') ? relPath.startsWith(exempt) : relPath === exempt,
  );
}

/**
 * Extracts `.hi0-*` class selectors (with 1-indexed first line number) from CSS selector headers,
 * ignoring comments, `@keyframes` blocks, and property declarations.
 */
export function extractCssHi0Classes(css) {
  const cleaned = stripCssCommentsPreserveLines(css);
  const seen = new Map();
  const stack = [];
  let tokenStart = 0;
  let parenDepth = 0;
  let quote = null;
  let inKeyframes = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote) {
      if (ch === '\\' && i + 1 < cleaned.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '{' && parenDepth === 0) {
      const header = cleaned.slice(tokenStart, i);
      const trimmed = header.trim();
      const isKf = /^@(?:-[a-z]+-)?keyframes\b/i.test(trimmed);
      if (isKf) inKeyframes++;
      stack.push({ isKf });
      if (!trimmed.startsWith('@') && inKeyframes === 0) {
        for (const m of header.matchAll(/(?<![a-zA-Z0-9_-])\.(hi0-[a-zA-Z0-9_-]+)/g)) {
          const className = m[1];
          if (!seen.has(className)) {
            const line = cleaned.slice(0, tokenStart + m.index).split('\n').length;
            seen.set(className, line);
          }
        }
      }
      tokenStart = i + 1;
    } else if (ch === '}' && parenDepth === 0) {
      const popped = stack.pop();
      if (popped?.isKf) inKeyframes = Math.max(0, inKeyframes - 1);
      tokenStart = i + 1;
    } else if (ch === ';' && parenDepth === 0) {
      tokenStart = i + 1;
    }
  }

  return [...seen.entries()].map(([className, line]) => ({ className, line }));
}

export function findOrphanedCssSelectors(repoRoot = defaultRepoRoot, opts = {}) {
  const consoleSrcRoot = resolve(repoRoot, 'apps/space-console/src');
  if (!existsSync(consoleSrcRoot)) return [];

  const dynamicPrefixes = opts.dynamicPrefixes ?? ORPHANED_SELECTOR_DYNAMIC_PREFIXES;
  const legacyAllowlist = opts.legacyAllowlist ?? ORPHANED_SELECTOR_LEGACY_ALLOWLIST;

  const sourceFiles = walkFiles(consoleSrcRoot, ['.ts', '.tsx', '.js', '.jsx']);
  const indexHtmlPath = resolve(repoRoot, 'apps/space-console/index.html');
  if (existsSync(indexHtmlPath)) {
    sourceFiles.push(indexHtmlPath);
  }

  const referencedTokens = new Set();
  const tokenRe = /(?<![a-zA-Z0-9_-])hi0-[a-zA-Z0-9_-]+(?![a-zA-Z0-9_-])/g;
  for (const full of sourceFiles) {
    const src = readFileSync(full, 'utf8');
    for (const m of src.matchAll(tokenRe)) {
      referencedTokens.add(m[0]);
    }
  }

  const violations = [];
  for (const full of walkFiles(consoleSrcRoot, ['.css']).sort()) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    if (isOrphanedSelectorExemptPath(relPath)) continue;
    const css = readFileSync(full, 'utf8');
    const fileLegacy = legacyAllowlist[relPath];
    for (const { className, line } of extractCssHi0Classes(css)) {
      if (referencedTokens.has(className)) continue;
      if (dynamicPrefixes.some((prefix) => className.startsWith(prefix))) continue;
      if (
        relPath === 'apps/space-console/src/styles/global.css' &&
        ORPHANED_SELECTOR_UTILITY_CLASSES.has(className)
      ) {
        continue;
      }
      if (fileLegacy?.has(className)) continue;
      violations.push({ file: relPath, line, className });
    }
  }

  return violations;
}

export function runDesignSystemChecks(opts = {}) {
  const pkgRoot = opts.pkgRoot ?? defaultPkgRoot;
  const repoRoot = opts.repoRoot ?? defaultRepoRoot;
  const tokens =
    opts.tokens ?? JSON.parse(readFileSync(resolve(pkgRoot, 'tokens.json'), 'utf8'));
  const expectedTargets = opts.expectedTargets ?? compileTokensTargets();

  const failures = [];
  const warnings = [];

  // 1. Bilingual typography locale convergence + WCAG Contrast Verification across both themes
  const extraTokenLocales = Object.keys(tokens.typography?.locales ?? {}).filter(
    (loc) => loc !== 'zh-Hans' && loc !== 'en',
  );
  if (extraTokenLocales.length > 0) {
    failures.push(
      `[I18N TOKENS] tokens.json contains non-zh-Hans/en typography.locales: ${extraTokenLocales.join(', ')}`,
    );
  }

  for (const mode of ['light', 'dark']) {
    const t = tokens.themes[mode];
    const accentText = t.accent.text || t.accent.base;
    const checks = [
      // WCAG 2.2 SC 1.4.3 (Level AA >= 4.5:1) — Text contrast (Technique G18)
      ['ink.primary on surface.canvas', t.ink.primary, t.surface.canvas, 4.5],
      ['ink.primary on surface.card', t.ink.primary, t.surface.card, 4.5],
      ['ink.primary on surface.sidebar', t.ink.primary, t.surface.sidebar, 4.5],
      ['ink.secondary on surface.canvas', t.ink.secondary, t.surface.canvas, 4.5],
      ['ink.secondary on surface.card', t.ink.secondary, t.surface.card, 4.5],
      ['ink.tertiary on surface.canvas', t.ink.tertiary, t.surface.canvas, 4.5],
      ['ink.tertiary on surface.card', t.ink.tertiary, t.surface.card, 4.5],
      ['ink.tertiary on surface.sunken', t.ink.tertiary, t.surface.sunken, 4.5],
      ['ink.tertiary on surface.controlActive', t.ink.tertiary, t.surface.controlActive, 4.5],
      ['accent.on on accent.base', t.accent.on, t.accent.base, 4.5],
      ['accent.on on accent.hover', t.accent.on, t.accent.hover, 4.5],
      ['accent.text on surface.card', accentText, t.surface.card, 4.5],
      ['accent.text on surface.sunken', accentText, t.surface.sunken, 4.5],
      ['accent.text on surface.control', accentText, t.surface.control, 4.5],
      ['accent.text on accent.soft over surface.card', accentText, t.accent.soft, 4.5, t.surface.card],
      ['accent.text on accent.soft over surface.canvas', accentText, t.accent.soft, 4.5, t.surface.canvas],
      ['signal.warning on surface.card', t.signal.warning, t.surface.card, 4.5],
      ['signal.warning on signal.warningSoft over surface.card', t.signal.warning, t.signal.warningSoft, 4.5, t.surface.card],
      ['signal.warning on signal.warningSoft over surface.canvas', t.signal.warning, t.signal.warningSoft, 4.5, t.surface.canvas],
      ['signal.danger on surface.card', t.signal.danger, t.surface.card, 4.5],
      ['signal.danger on signal.dangerSoft over surface.card', t.signal.danger, t.signal.dangerSoft, 4.5, t.surface.card],
      ['signal.danger on signal.dangerSoft over surface.canvas', t.signal.danger, t.signal.dangerSoft, 4.5, t.surface.canvas],
      ['signal.success on surface.card', t.signal.success, t.surface.card, 4.5],
      ['signal.success on signal.successSoft over surface.card', t.signal.success, t.signal.successSoft, 4.5, t.surface.card],
      ['signal.success on signal.successSoft over surface.canvas', t.signal.success, t.signal.successSoft, 4.5, t.surface.canvas],
      ['terminal.foreground on terminal.background', t.terminal.foreground, t.terminal.background, 7.0],
      // WCAG 2.2 SC 1.4.11 (Level AA >= 3.0:1) — Non-text UI contrast (Techniques G195, G207, G209)
      ['focus.ring on surface.canvas', t.focus.ring, t.surface.canvas, 3.0],
      ['focus.ring on surface.chrome', t.focus.ring, t.surface.chrome, 3.0],
      ['focus.ring on surface.sidebar', t.focus.ring, t.surface.sidebar, 3.0],
      ['focus.ring on surface.sunken', t.focus.ring, t.surface.sunken, 3.0],
      ['focus.ring on surface.card', t.focus.ring, t.surface.card, 3.0],
      ['focus.ring on surface.control', t.focus.ring, t.surface.control, 3.0],
      ['focus.ring on surface.overlay', t.focus.ring, t.surface.overlay, 3.0],
      ['border.default on surface.card', t.border.default, t.surface.card, 3.0],
      ['border.default on surface.canvas', t.border.default, t.surface.canvas, 3.0],
      ['border.strong on surface.card', t.border.strong, t.surface.card, 3.0],
      ['border.strong on surface.canvas', t.border.strong, t.surface.canvas, 3.0],
      ['control.track on surface.card', t.control.track, t.surface.card, 3.0],
      ['control.track on surface.canvas', t.control.track, t.surface.canvas, 3.0],
      ['control.trackHover on surface.card', t.control.trackHover, t.surface.card, 3.0],
      ['control.trackHover on surface.canvas', t.control.trackHover, t.surface.canvas, 3.0],
      ['control.thumb on control.track', t.control.thumb, t.control.track, 3.0],
      ['control.thumb on control.trackHover', t.control.thumb, t.control.trackHover, 3.0],
      ['control.thumb on accent.base', t.control.thumb, t.accent.base, 3.0],
      ['control.thumb on accent.hover', t.control.thumb, t.accent.hover, 3.0],
      ['signal.calm on surface.card', t.signal.calm, t.surface.card, 3.0],
      ['signal.calm on surface.canvas', t.signal.calm, t.surface.canvas, 3.0],
      ...(t.handoff
        ? [
            ['handoff.barInk on handoff.barSurface', t.handoff.barInk, t.handoff.barSurface, 4.5],
            ['handoff.icon on handoff.barSurface', t.handoff.icon, t.handoff.barSurface, 4.5],
            ['handoff.targetInk on handoff.barSurface', t.handoff.targetInk, t.handoff.barSurface, 4.5],
            ['handoff.orbInk on handoff.barSurface', t.handoff.orbInk, t.handoff.barSurface, 4.5],
            ['handoff.secondaryInk on surface.card', t.handoff.secondaryInk, t.surface.card, 4.5],
          ]
        : []),
      ...(t.m3
        ? [
            ['m3.onPrimary on m3.primary', t.m3.onPrimary, t.m3.primary, 4.5],
            ['m3.onPrimaryContainer on m3.primaryContainer', t.m3.onPrimaryContainer, t.m3.primaryContainer, 4.5],
            ['m3.onSecondary on m3.secondary', t.m3.onSecondary, t.m3.secondary, 4.5],
            ['m3.onSecondaryContainer on m3.secondaryContainer', t.m3.onSecondaryContainer, t.m3.secondaryContainer, 4.5],
            ['m3.onTertiary on m3.tertiary', t.m3.onTertiary, t.m3.tertiary, 4.5],
            ['m3.onTertiaryContainer on m3.tertiaryContainer', t.m3.onTertiaryContainer, t.m3.tertiaryContainer, 4.5],
            ['m3.onError on m3.error', t.m3.onError, t.m3.error, 4.5],
            ['m3.onErrorContainer on m3.errorContainer', t.m3.onErrorContainer, t.m3.errorContainer, 4.5],
            ['m3.onSurface on m3.surface', t.m3.onSurface, t.m3.surface, 4.5],
            ['m3.onSurface on m3.surfaceContainerLowest', t.m3.onSurface, t.m3.surfaceContainerLowest, 4.5],
            ['m3.onSurface on m3.surfaceContainerLow', t.m3.onSurface, t.m3.surfaceContainerLow, 4.5],
            ['m3.onSurface on m3.surfaceContainer', t.m3.onSurface, t.m3.surfaceContainer, 4.5],
            ['m3.onSurface on m3.surfaceContainerHigh', t.m3.onSurface, t.m3.surfaceContainerHigh, 4.5],
            ['m3.onSurface on m3.surfaceContainerHighest', t.m3.onSurface, t.m3.surfaceContainerHighest, 4.5],
            ['m3.onSurfaceVariant on m3.surface', t.m3.onSurfaceVariant, t.m3.surface, 4.5],
            ['m3.onSurfaceVariant on m3.surfaceContainer', t.m3.onSurfaceVariant, t.m3.surfaceContainer, 4.5],
            ['m3.onSurfaceVariant on m3.surfaceContainerHigh', t.m3.onSurfaceVariant, t.m3.surfaceContainerHigh, 4.5],
            ['m3.onSurfaceVariant on m3.surfaceContainerHighest', t.m3.onSurfaceVariant, t.m3.surfaceContainerHighest, 4.5],
            ['m3.inverseOnSurface on m3.inverseSurface', t.m3.inverseOnSurface, t.m3.inverseSurface, 4.5],
            ['m3.outline on m3.surface', t.m3.outline, t.m3.surface, 3.0],
            ['m3.outline on m3.surfaceContainerLowest', t.m3.outline, t.m3.surfaceContainerLowest, 3.0],
            ['m3.outline on m3.surfaceContainer', t.m3.outline, t.m3.surfaceContainer, 3.0],
            // WCAG 2.2 SC 1.4.11 (Level AA >= 3.0:1) — focus.ring on M3 surfaces and containers
            ['focus.ring on m3.surface', t.focus.ring, t.m3.surface, 3.0],
            ['focus.ring on m3.surfaceDim', t.focus.ring, t.m3.surfaceDim, 3.0],
            ['focus.ring on m3.surfaceBright', t.focus.ring, t.m3.surfaceBright, 3.0],
            ['focus.ring on m3.surfaceContainerLowest', t.focus.ring, t.m3.surfaceContainerLowest, 3.0],
            ['focus.ring on m3.surfaceContainerLow', t.focus.ring, t.m3.surfaceContainerLow, 3.0],
            ['focus.ring on m3.surfaceContainer', t.focus.ring, t.m3.surfaceContainer, 3.0],
            ['focus.ring on m3.surfaceContainerHigh', t.focus.ring, t.m3.surfaceContainerHigh, 3.0],
            ['focus.ring on m3.surfaceContainerHighest', t.focus.ring, t.m3.surfaceContainerHighest, 3.0],
            ['focus.ring on m3.primaryContainer', t.focus.ring, t.m3.primaryContainer, 3.0],
            ['focus.ring on m3.secondaryContainer', t.focus.ring, t.m3.secondaryContainer, 3.0],
            ['focus.ring on m3.tertiaryContainer', t.focus.ring, t.m3.tertiaryContainer, 3.0],
            ['focus.ring on m3.errorContainer', t.focus.ring, t.m3.errorContainer, 3.0],
          ]
        : []),
    ];

    for (const [label, fg, bg, min, backdrop] of checks) {
      const ratio = contrastRatio(fg, bg, backdrop ?? null);
      if (ratio < min) {
        const pairDesc = backdrop ? `${fg} on ${bg} over ${backdrop}` : `${fg} on ${bg}`;
        failures.push(`[WCAG ${mode}] ${label} (${pairDesc}) = ${ratio.toFixed(2)}:1 < ${min}:1`);
      }
    }
  }

  if (tokens.scopes?.darkObsidian) {
    const ob = tokens.scopes.darkObsidian;
    const dark = tokens.themes.dark;
    const obChecks = [
      ['scopes.darkObsidian.shellInk on shellSurface', ob.shellInk, ob.shellSurface, 4.5],
      ['dark.ink.primary on darkObsidian.overlay', dark.ink.primary, ob.overlay, 4.5],
      ['dark.ink.secondary on darkObsidian.overlay', dark.ink.secondary, ob.overlay, 4.5],
      ['dark.ink.tertiary on darkObsidian.overlay', dark.ink.tertiary, ob.overlay, 4.5],
      ['scopes.darkObsidian.border on shellSurface', ob.border, ob.shellSurface, 3.0],
      ['scopes.darkObsidian.borderStrong on shellSurface', ob.borderStrong, ob.shellSurface, 3.0],
    ];
    for (const [label, fg, bg, min] of obChecks) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < min) {
        failures.push(`[WCAG dark-obsidian] ${label} (${fg} on ${bg}) = ${ratio.toFixed(2)}:1 < ${min}:1`);
      }
    }
  }

  // 1b. Enforce glassBlur: "0px" on standard UI cards while allowing the sanctioned OS frosted token
  // (`osSurfaceBlur: "blur(24px) saturate(155%)"`) exclusively for floating OS shell layers.
  if (typeof tokens.signature?.glassBlur === 'string' && tokens.signature.glassBlur !== '0px' && tokens.signature.glassBlur !== 'none') {
    failures.push(
      `[MATTE SURFACE] tokens.json signature.glassBlur="${tokens.signature.glassBlur}" must be "0px" or "none"`,
    );
  }

  // 2. Verify canonical DESIGN.md & generated artifacts exist and match build-tokens.mjs byte-for-byte
  if (repoRoot === defaultRepoRoot) {
    const pkgDesignMdPath = resolve(pkgRoot, 'DESIGN.md');
    const rootDesignMdPath = resolve(repoRoot, 'DESIGN.md');
    if (!existsSync(pkgDesignMdPath)) {
      failures.push('[MISSING DESIGN.MD] packages/design-system/DESIGN.md specification file is missing');
    } else {
      const designMd = readFileSync(pkgDesignMdPath, 'utf8');
      for (const heading of ['## Overview', '## Colors', '## Typography', '## Layout', '## Shapes', '## Components']) {
        if (!designMd.includes(heading)) {
          failures.push(`[DESIGN.MD SCHEMA] packages/design-system/DESIGN.md missing required section "${heading}"`);
        }
      }
      if (existsSync(rootDesignMdPath) && readFileSync(rootDesignMdPath, 'utf8') !== designMd) {
        failures.push('[DESIGN.MD DRIFT] Root DESIGN.md differs from packages/design-system/DESIGN.md');
      }
    }
  }
  const expectedOutputs = Object.keys(expectedTargets);
  for (const [rel, expectedContent] of Object.entries(expectedTargets)) {
    const full = resolve(repoRoot, rel);
    if (!existsSync(full)) {
      failures.push(`[MISSING ARTIFACT] ${rel} (run pnpm design:build)`);
    } else {
      const text = readFileSync(full, 'utf8');
      if (text !== expectedContent) {
        failures.push(
          `[BYTE DRIFT] ${rel} does not match tokens.json compiler output byte-for-byte (run pnpm design:build)`,
        );
      }
    }
  }

  // 3. Verify AppIcon.tsx uses borderless Switch 2 minimalist icon grammar (no forced base plate)
  const appIconPath = resolve(repoRoot, 'apps/space-console/src/AppIcon.tsx');
  if (existsSync(appIconPath)) {
    const src = readFileSync(appIconPath, 'utf8');
    if (src.includes('Hi0IconPlate')) {
      failures.push('[ICONS] apps/space-console/src/AppIcon.tsx must not wrap system icons in Hi0IconPlate');
    }
  }

  // 4. Verify Console generated tokens match tokens.json control heights
  const consoleTokensPath = resolve(repoRoot, 'apps/space-console/src/styles/generated-tokens.css');
  if (existsSync(consoleTokensPath)) {
    const consoleCss = readFileSync(consoleTokensPath, 'utf8');
    if (tokens.control?.targetMin) {
      const targetDecl = `--hi0-target-min: ${tokens.control.targetMin};`;
      if (!consoleCss.includes(targetDecl)) {
        failures.push(
          `[TOKENS DRIFT] apps/space-console/src/styles/generated-tokens.css missing "${targetDecl}" (run pnpm design:build)`,
        );
      }
    }
    for (const [k, v] of Object.entries(tokens.control?.height || {})) {
      const decl = `--control-height-${k}: ${v};`;
      if (!consoleCss.includes(decl)) {
        failures.push(
          `[TOKENS DRIFT] apps/space-console/src/styles/generated-tokens.css missing "${decl}" (run pnpm design:build)`,
        );
      }
    }
    const focusDecls = [
      `--hi0-focus-ring-width: ${tokens.focus.ringWidth};`,
      `--hi0-focus-ring-offset: ${tokens.focus.ringOffset};`,
      `--hi0-focus-ring: ${tokens.themes.light.focus.ring};`,
      `--hi0-focus-ring: ${tokens.themes.dark.focus.ring};`,
    ];
    for (const decl of focusDecls) {
      if (!consoleCss.includes(decl)) {
        failures.push(
          `[TOKENS DRIFT] apps/space-console/src/styles/generated-tokens.css missing "${decl}" (run pnpm design:build)`,
        );
      }
    }
  }

  // 5. Verify Foot light/dark configs remain Debian Trixie Foot 1.21.0 compatible ([colors] only; no [colors2] crash)
  for (const rel of ['container/configs/foot-light.ini', 'container/configs/foot-dark.ini']) {
    const full = resolve(repoRoot, rel);
    if (existsSync(full)) {
      const ini = readFileSync(full, 'utf8');
      if (!/^\[colors\]$/m.test(ini)) {
        failures.push(`[FOOT] ${rel} missing required [colors] section`);
      }
      if (/^\[colors2\]$/m.test(ini) || /^initial-color-theme\s*=/m.test(ini)) {
        failures.push(
          `[FOOT] ${rel} contains unsupported Foot 1.23+ directive ([colors2] / initial-color-theme) that breaks Debian Trixie Foot 1.21.0`,
        );
      }
    }
  }

  // 6. Verify Hi0 Official UI Primitives entry boundary, zero business coupling, no Sparkles / ✨ cliché, and HIG 2.0 CSS hygiene
  const consoleSrcRoot = resolve(repoRoot, 'apps/space-console/src');
  const uiEntryPath = resolve(consoleSrcRoot, 'ui/index.tsx');
  const requiredOfficialExports = [
    'Button',
    'IconButton',
    'DisclosureButton',
    'Badge',
    'Alert',
    'Input',
    'Select',
    'Textarea',
    'PasswordField',
    'Switch',
    'Checkbox',
    'SegmentedControl',
    'Tooltip',
    'Dialog',
    'DialogContent',
    'EmptyState',
    'motionTokens',
  ];

  if (existsSync(consoleSrcRoot)) {
    if (!existsSync(uiEntryPath)) {
      failures.push('[UI ENTRY] apps/space-console/src/ui/index.tsx is missing');
    } else {
      const entrySrc = readFileSync(uiEntryPath, 'utf8');
      for (const sym of requiredOfficialExports) {
        const exportRe = new RegExp(`export\\s+(?:(?:function|const)\\s+|\\{[^}]*)\\b${sym}\\b`);
        if (!exportRe.test(entrySrc)) {
          failures.push(`[UI ENTRY] apps/space-console/src/ui/index.tsx missing official export: ${sym}`);
        }
      }
    }

    if (!existsSync(resolve(consoleSrcRoot, 'vendor/arc/LICENSE'))) {
      failures.push('[LICENSE] apps/space-console/src/vendor/arc/LICENSE must be preserved for THIRD_PARTY_NOTICES.md');
    }
  }

  const consoleTsFiles = walkFiles(consoleSrcRoot, ['.ts', '.tsx']);
  const internalImportRe = /(?:import|export)[\s\S]*?from\s+['"]([^'"]*(?:components\/arc|vendor\/arc)[^'"]*)['"]/g;
  const businessCouplingRe = /from\s+['"][^'"]*(?:\/settings\/|\/security\/|\/space\/|\/native-apps\/|\/onboarding\/|\/i18n\b|\/App\b)[^'"]*['"]/;

  for (const full of consoleTsFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const src = readFileSync(full, 'utf8');
    const isUiInternal =
      relPath.startsWith('apps/space-console/src/ui/') ||
      relPath.startsWith('apps/space-console/src/components/arc/') ||
      relPath.startsWith('apps/space-console/src/vendor/arc/');

    if (!isUiInternal) {
      for (const match of src.matchAll(internalImportRe)) {
        failures.push(
          `[UI BOUNDARY] ${relPath} imports internal primitive path "${match[1]}". Import from "src/ui" instead.`,
        );
      }
    } else if (
      relPath.startsWith('apps/space-console/src/components/arc/') ||
      relPath.startsWith('apps/space-console/src/vendor/arc/')
    ) {
      if (businessCouplingRe.test(src)) {
        failures.push(`[UI ISOLATION] ${relPath} must not depend on product business modules`);
      }
    }

    if (/import\s*\{[^}]*\bSparkles\b|<Sparkles\b/.test(src)) {
      failures.push(`[ICON POLICY] ${relPath} uses banned AI cliché icon "Sparkles"`);
    }

    if (!isUiInternal && relPath.endsWith('.tsx')) {
      for (const v of findAccessibleNameViolations(src)) {
        failures.push(`[${v.code}] ${relPath}:${v.line} ${v.message}`);
      }
    }
  }

  // 7. Enforce zero `backdrop-filter: blur(...)` (`glassBlur: 0px` MUST) & zero literal `✨` (`\u2728`)
  const matteCheckFiles = [
    ...walkFiles(consoleSrcRoot, ['.css', '.ts', '.tsx']),
    ...walkFiles(resolve(repoRoot, 'packages/wland-hub/mcp-app-ui'), ['.ts']),
  ];
  for (const extraRel of ['packages/wland-hub/scripts/build-mcp-app.mjs']) {
    const extraFull = resolve(repoRoot, extraRel);
    if (existsSync(extraFull)) matteCheckFiles.push(extraFull);
  }

  // Forbid raw `backdrop-filter: blur(...)` literals; OS shell overlays use the sanctioned `--hi0-os-surface-blur` token.
  const backdropBlurRe = /(?:-webkit-)?backdrop-filter\s*:\s*[^;]*blur\s*\(/i;
  const nestedHasPerfRe = /:is\([^)]*:has\([^)]*\)\s*\)[^;{]*:has\(|:has\([^)]*:has\(/i;
  for (const full of matteCheckFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    if (relPath.startsWith('apps/space-console/src/components/liquid-glass/')) {
      continue;
    }
    const src = readFileSync(full, 'utf8');
    if (backdropBlurRe.test(src)) {
      failures.push(`[MATTE SURFACE] ${relPath} uses forbidden raw backdrop-filter: blur(...) (use --hi0-os-surface-blur for OS shell surfaces or glassBlur: 0px)`);
    }
    if (relPath.endsWith('.css') && nestedHasPerfRe.test(src)) {
      failures.push(`[CSS PERF] ${relPath} uses forbidden nested :is(:has()):has() / :has(:has()) selector`);
    }
    if (src.includes('\u2728')) {
      failures.push(`[ANTI-SLOP] ${relPath} contains forbidden AI sparkle character (✨)`);
    }
  }

  for (const full of walkFiles(resolve(consoleSrcRoot, 'i18n/locales'), ['.json'])) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const src = readFileSync(full, 'utf8');
    if (src.includes('\u2728')) {
      failures.push(`[ANTI-SLOP] ${relPath} contains forbidden AI sparkle character (✨)`);
    }
  }

  const primitiveCssFiles = [
    ...walkFiles(resolve(consoleSrcRoot, 'components/arc'), ['.css']),
    ...walkFiles(resolve(consoleSrcRoot, 'vendor/arc'), ['.css']),
  ];
  for (const full of primitiveCssFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const css = readFileSync(full, 'utf8');
    if (/background(?:-color)?\s*:\s*var\(--foreground\)/.test(css)) {
      failures.push(`[HIG 2.0 CSS] ${relPath} uses legacy inverted background: var(--foreground)`);
    }
    if (/--control-height-(?:sm|md|lg)\s*:\s*(?:2\.25rem|2\.75rem|3\.125rem|44px|50px)/.test(css)) {
      failures.push(`[HIG 2.0 CSS] ${relPath} declares legacy web touch control height`);
    }
  }

  // 7b. Enforce dark-capable foreground CSS declarations use --hi0-accent-text (not fill-only --hi0-accent)
  for (const full of walkFiles(consoleSrcRoot, ['.css'])) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const css = readFileSync(full, 'utf8');
    for (const v of findAccentForegroundViolations(css)) {
      failures.push(
        `[ACCENT CONTRAST] ${relPath}:${v.line} (${v.selector}) uses fill-only --hi0-accent on "${v.property}: ${v.value}". Use var(--hi0-accent-text) for dark-capable foreground text/icons.`,
      );
    }
  }

  // 7c. Enforce zero orphaned `.hi0-*` CSS class selectors across `apps/space-console/src/**/*.css`
  for (const v of findOrphanedCssSelectors(repoRoot, {
    dynamicPrefixes: opts.orphanedSelectorDynamicPrefixes,
    legacyAllowlist: opts.orphanedSelectorLegacyAllowlist,
  })) {
    failures.push(
      `[ORPHANED CSS] ${v.file}:${v.line} .${v.className} is not referenced in apps/space-console/src or index.html. Remove dead CSS or add an interpolated prefix to ORPHANED_SELECTOR_DYNAMIC_PREFIXES.`,
    );
  }

  // 8. Enforce Bilingual i18n (`zh-Hans` & `en` only) & 1:1 Namespace Key Parity
  const localesDir = resolve(consoleSrcRoot, 'i18n/locales');
  if (existsSync(localesDir)) {
    const localeDirs = readdirSync(localesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    if (localeDirs.join(',') !== 'en,zh-Hans') {
      failures.push(
        `[I18N CONVERGENCE] apps/space-console/src/i18n/locales must contain strictly ["en", "zh-Hans"], found: [${localeDirs.join(', ')}]`,
      );
    }
    for (const ns of LOCALE_NAMESPACES) {
      const zhPath = resolve(localesDir, 'zh-Hans', `${ns}.json`);
      const enPath = resolve(localesDir, 'en', `${ns}.json`);
      if (!existsSync(zhPath) || !existsSync(enPath)) {
        failures.push(`[I18N PARITY] missing locale namespace file for "${ns}"`);
        continue;
      }
      const zhDict = JSON.parse(readFileSync(zhPath, 'utf8'));
      const enDict = JSON.parse(readFileSync(enPath, 'utf8'));
      const zhKeys = Object.keys(zhDict);
      const enKeys = Object.keys(enDict);
      for (const k of zhKeys) {
        if (!(k in enDict)) {
          failures.push(`[I18N PARITY] en/${ns}.json missing key "${k}" present in zh-Hans/${ns}.json`);
        }
      }
      for (const k of enKeys) {
        if (k in zhDict) continue;
        const base = k.replace(PLURAL_SUFFIX_RE, '');
        if (!(base in zhDict || `${base}_other` in zhDict)) {
          failures.push(`[I18N PARITY] zh-Hans/${ns}.json missing key "${k}" present in en/${ns}.json`);
        }
      }
    }
  }

  // 9. Per-file baseline-ratchet audit for raw HTML controls and hardcoded CSS colors / pixel radii
  const baselinePath = resolve(repoRoot, RATCHET_BASELINE_REL);
  let baselineFiles = opts.ratchetBaseline ?? null;
  if (baselineFiles === null) {
    if (existsSync(baselinePath)) {
      const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
      baselineFiles = parsed.files ?? {};
    } else if (repoRoot === defaultRepoRoot) {
      failures.push(
        `[RATCHET MISSING] ${RATCHET_BASELINE_REL} is missing (run \`node packages/design-system/scripts/check-design-system.mjs --update-baseline\`)`,
      );
    }
  }

  if (baselineFiles !== null) {
    const actualFiles = auditConsoleRatchet(repoRoot);
    const allFiles = new Set([...Object.keys(baselineFiles), ...Object.keys(actualFiles)]);
    for (const file of [...allFiles].sort()) {
      const actual = actualFiles[file] ?? {};
      const allowed = baselineFiles[file] ?? {};
      for (const metric of RATCHET_METRICS) {
        const a = actual[metric] ?? 0;
        const b = allowed[metric] ?? 0;
        if (a > b) {
          failures.push(
            `[RATCHET EXCEEDED] ${file} (${metric}): found ${a}, baseline allows <= ${b}. Use official src/ui primitives and generated tokens.`,
          );
        } else if (a < b) {
          failures.push(
            `[RATCHET STALE] ${file} (${metric}): improved from ${b} to ${a}. Burn down ${RATCHET_BASELINE_REL} via \`node packages/design-system/scripts/check-design-system.mjs --update-baseline\`.`,
          );
        }
      }
    }
  }

  return { failures, warnings, expectedOutputsCount: expectedOutputs.length, version: tokens.meta.version };
}

const isCliEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCliEntry) {
  if (process.argv.includes('--update-baseline')) {
    const files = auditConsoleRatchet(defaultRepoRoot);
    const outPath = resolve(defaultRepoRoot, RATCHET_BASELINE_REL);
    const payload = {
      version: 1,
      description:
        'Per-file design-system bypass ratchet baseline for apps/space-console/src. Never increase counts; burn down as legacy files adopt src/ui primitives and generated tokens.',
      files,
    };
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `✓ Updated ${RATCHET_BASELINE_REL} (${Object.keys(files).length} files with recorded legacy bypass counts).`,
    );
    process.exit(0);
  }

  const { failures, warnings, expectedOutputsCount, version } = runDesignSystemChecks();
  if (warnings.length > 0) {
    for (const w of warnings) console.warn(`  ! ${w}`);
  }
  if (failures.length > 0) {
    console.error('Hi0 Design System check FAILED:');
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log(
    `✓ Hi0 Design System v${version}: WCAG AA contrast + ${expectedOutputsCount} zero-drift targets + matte glassBlur:0px + zh-Hans/en parity + UI boundary + ratchet baseline verified.`,
  );
}
