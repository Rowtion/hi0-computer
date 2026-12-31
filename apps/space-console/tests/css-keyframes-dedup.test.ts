import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(__dirname, '../src');

interface KeyframeStop {
  selectors: string[];
  declarations: Array<{ property: string; value: string }>;
}

interface ParsedKeyframe {
  name: string;
  stops: KeyframeStop[];
}

function collectCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCssFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.css')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function normalizeStopSelector(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'from') return '0%';
  if (trimmed === 'to') return '100%';
  return trimmed;
}

function parseDeclarations(block: string): Array<{ property: string; value: string }> {
  const declarations: Array<{ property: string; value: string }> = [];
  for (const part of block.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) continue;
    const property = trimmed.slice(0, colonIndex).trim().toLowerCase();
    const value = trimmed
      .slice(colonIndex + 1)
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .toLowerCase();
    declarations.push({ property, value });
  }
  return declarations;
}

function parseKeyframeStops(body: string): KeyframeStop[] {
  const stops: KeyframeStop[] = [];
  const stopPattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = stopPattern.exec(body)) !== null) {
    const selectors = match[1]
      .split(',')
      .map(normalizeStopSelector)
      .filter(Boolean);
    const declarations = parseDeclarations(match[2]);
    if (selectors.length > 0) {
      stops.push({ selectors, declarations });
    }
  }
  return stops;
}

function extractKeyframes(css: string): ParsedKeyframe[] {
  const cleaned = stripCssComments(css);
  const results: ParsedKeyframe[] = [];
  const headerPattern = /@(?:-webkit-)?keyframes\s+([^\s{]+)\s*\{/gi;
  let match: RegExpExecArray | null;

  while ((match = headerPattern.exec(cleaned)) !== null) {
    const name = match[1].trim();
    let depth = 1;
    let index = headerPattern.lastIndex;
    while (index < cleaned.length && depth > 0) {
      const ch = cleaned[index];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      index += 1;
    }
    const body = cleaned.slice(headerPattern.lastIndex, index - 1);
    results.push({ name, stops: parseKeyframeStops(body) });
    headerPattern.lastIndex = index;
  }

  return results;
}

function isZeroRotate(value: string): boolean {
  return value === 'rotate(0deg)' || value === 'rotate(0)' || value === 'rotate(0turn)';
}

function isFullRotate(value: string): boolean {
  return value === 'rotate(360deg)' || value === 'rotate(1turn)';
}

function isSpin360Keyframe(stops: KeyframeStop[]): boolean {
  if (stops.length === 0 || stops.length > 2) return false;
  let hasFullTurn = false;

  for (const stop of stops) {
    if (stop.selectors.length !== 1 || stop.declarations.length !== 1) return false;
    const [selector] = stop.selectors;
    const [decl] = stop.declarations;
    if (decl.property !== 'transform') return false;

    if (selector === '100%' && isFullRotate(decl.value)) {
      hasFullTurn = true;
    } else if (selector === '0%' && isZeroRotate(decl.value)) {
      // Optional 0deg starting stop
    } else {
      return false;
    }
  }

  return hasFullTurn;
}

function isOpacityValue(value: string, expected: number): boolean {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return false;
  return Number(value) === expected;
}

function isOpacityFadeInKeyframe(stops: KeyframeStop[]): boolean {
  if (stops.length !== 2) return false;
  let hasZero = false;
  let hasOne = false;

  for (const stop of stops) {
    if (stop.selectors.length !== 1 || stop.declarations.length !== 1) return false;
    const [selector] = stop.selectors;
    const [decl] = stop.declarations;
    if (decl.property !== 'opacity') return false;

    if (selector === '0%' && isOpacityValue(decl.value, 0)) {
      hasZero = true;
    } else if (selector === '100%' && isOpacityValue(decl.value, 1)) {
      hasOne = true;
    } else {
      return false;
    }
  }

  return hasZero && hasOne;
}

function classifyCssKeyframes(css: string): { spins: string[]; fadeIns: string[] } {
  const spins: string[] = [];
  const fadeIns: string[] = [];

  for (const kf of extractKeyframes(css)) {
    if (isSpin360Keyframe(kf.stops)) {
      spins.push(kf.name);
    }
    if (isOpacityFadeInKeyframe(kf.stops)) {
      fadeIns.push(kf.name);
    }
  }

  return { spins, fadeIns };
}

test('styles/global.css is the single source of truth for 360-degree spin and opacity 0-to-1 fade-in @keyframes', () => {
  const cssFiles = collectCssFiles(srcRoot);
  assert.ok(cssFiles.length > 0, 'Expected CSS files under apps/space-console/src');

  const spinHits: string[] = [];
  const fadeInHits: string[] = [];

  for (const filePath of cssFiles) {
    const relPath = relative(srcRoot, filePath).replace(/\\/g, '/');
    const content = readFileSync(filePath, 'utf8');
    const { spins, fadeIns } = classifyCssKeyframes(content);

    for (const name of spins) {
      spinHits.push(`${relPath}:@keyframes ${name}`);
    }
    for (const name of fadeIns) {
      fadeInHits.push(`${relPath}:@keyframes ${name}`);
    }
  }

  assert.deepEqual(
    spinHits,
    ['styles/global.css:@keyframes hi0-spin'],
    `Duplicate or misplaced 360-degree spin @keyframes found: ${spinHits.join(', ')}`,
  );
  assert.deepEqual(
    fadeInHits,
    ['styles/global.css:@keyframes hi0-fade-in'],
    `Duplicate or misplaced opacity 0-to-1 fade-in @keyframes found: ${fadeInHits.join(', ')}`,
  );
});

test('keyframe classifier flags duplicate spin and fade-in blocks and ignores distinct animations', () => {
  const duplicateCss = `
    @keyframes dup-spin-to { to { transform: rotate(360deg); } }
    @keyframes dup-spin-from-to { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes dup-spin-pct { 0% { transform: rotate(0); } 100% { transform: rotate(1turn); } }
    @keyframes dup-fade-words { from { opacity: 0; } to { opacity: 1; } }
    @keyframes dup-fade-pct { 0% { opacity: 0; } 100% { opacity: 1; } }
    @keyframes overlay-in { from { opacity: 0; } }
    @keyframes fade-with-scale { from { opacity: 0; transform: scale(.94); } to { opacity: 1; transform: scale(1); } }
    @keyframes rim-spin { to { --hi0-island-angle: 360deg; } }
    @keyframes pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
  `;

  const result = classifyCssKeyframes(duplicateCss);
  assert.deepEqual(result.spins, ['dup-spin-to', 'dup-spin-from-to', 'dup-spin-pct']);
  assert.deepEqual(result.fadeIns, ['dup-fade-words', 'dup-fade-pct']);
});
