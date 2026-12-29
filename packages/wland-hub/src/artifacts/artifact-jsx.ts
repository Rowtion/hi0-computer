import { createHash } from 'node:crypto';
import { extname, basename } from 'node:path';
import vm from 'node:vm';
import {
  getArtifactImportMapJson,
  HI0_ARTIFACT_LIBS_PREFIX,
  readRawSucraseSource,
} from './artifact-libs.js';

const MAX_TRANSPILABLE_SCRIPT_BYTES = 2 * 1024 * 1024;
const JSX_COMPILE_TIMEOUT_MS = 4_000;
const JSX_CACHE_MAX_ENTRIES = 256;
const JSX_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const JSX_CACHE_MAX_SINGLE_BYTES = 8 * 1024 * 1024;

const OFFLINE_IMPORT_GLOBALS: Readonly<Record<string, string>> = {
  react: 'React',
  'react-dom': 'ReactDOM',
  'react-dom/client': 'ReactDOM',
  'lucide-react': 'LucideReact',
  lucide: 'lucide',
  recharts: 'Recharts',
  papaparse: 'Papa',
  lodash: '_',
  d3: 'd3',
  three: 'THREE',
  'chart.js': 'Chart',
  'chart.js/auto': 'Chart',
  katex: 'katex',
  marked: 'marked',
  mermaid: 'mermaid',
  pele: 'pele',
};

const OFFLINE_IMPORT_RE =
  /^[ \t]*import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']\s*;?[ \t]*$/gm;
const EXPORT_DEFAULT_RE = /^[ \t]*export[ \t]+default[ \t]+/m;
const NAMED_EXPORT_RE = /^[ \t]*export[ \t]+((?:async[ \t]+)?(?:function|const|let|var|class)\b)/gm;
const AS_ALIAS_RE = /\b([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\b/g;

interface CacheEntry {
  code?: string;
  error?: string;
  size: number;
}

const TRANSFORM_EXPRESSION =
  'Sucrase.transform(__src, { transforms: __transforms, jsxRuntime: "classic", production: true }).code';

interface SucraseVmState {
  sandbox: Record<string, unknown>;
  ctx: vm.Context;
}

const compileCache = new Map<string, CacheEntry>();
let compileCacheBytes = 0;
let cachedSucraseScript: vm.Script | null = null;
let cachedTransformScript: vm.Script | null = null;
let cachedSucraseVm: SucraseVmState | null = null;

function getSucraseScript(): vm.Script {
  if (cachedSucraseScript) return cachedSucraseScript;
  const src = readRawSucraseSource();
  if (!src) {
    throw new Error('Offline Sucrase compiler asset (jsx.js.gz) is unavailable.');
  }
  cachedSucraseScript = new vm.Script(src, { filename: 'hi0-sucrase.js' });
  return cachedSucraseScript;
}

function getTransformScript(): vm.Script {
  if (cachedTransformScript) return cachedTransformScript;
  cachedTransformScript = new vm.Script(TRANSFORM_EXPRESSION, {
    filename: 'hi0-sucrase-transform.js',
  });
  return cachedTransformScript;
}

function getSucraseVm(): SucraseVmState {
  if (cachedSucraseVm) return cachedSucraseVm;
  const sucraseScript = getSucraseScript();
  const sandbox: Record<string, unknown> = Object.create(null);
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  sucraseScript.runInContext(ctx, { timeout: JSX_COMPILE_TIMEOUT_MS });
  if (
    sandbox.Sucrase !== null &&
    (typeof sandbox.Sucrase === 'object' || typeof sandbox.Sucrase === 'function')
  ) {
    Object.freeze(sandbox.Sucrase);
    Object.defineProperty(sandbox, 'Sucrase', {
      value: sandbox.Sucrase,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
  cachedSucraseVm = { sandbox, ctx };
  return cachedSucraseVm;
}

function resetSucraseVm(): void {
  cachedSucraseVm = null;
}

export function isTranspilableArtifactScript(filename: string): boolean {
  const low = filename.trim().toLowerCase();
  if (low.endsWith('.d.ts')) return false;
  const ext = extname(low);
  return ext === '.tsx' || ext === '.jsx' || ext === '.ts';
}

function rewriteOfflineModuleImports(code: string): string {
  return code.replace(OFFLINE_IMPORT_RE, (match, rawClause: string, rawSpec: string) => {
    const spec = rawSpec.trim();
    const glob = OFFLINE_IMPORT_GLOBALS[spec];
    if (!glob) return match;
    const clause = rawClause.trim();
    const expr = `(globalThis.${glob} || {})`;
    const declKw = (local: string) => (local === glob && glob === 'pele' ? 'var ' : 'const ');

    if (clause.startsWith('*')) {
      const parts = clause.split(/\s+/);
      if (parts.length === 3 && parts[1] === 'as' && parts[2]) {
        return `${declKw(parts[2])}${parts[2]} = ${expr};`;
      }
    }

    const braceIdx = clause.indexOf('{');
    if (braceIdx >= 0) {
      const endBrace = clause.lastIndexOf('}');
      if (endBrace > braceIdx) {
        const before = clause.slice(0, braceIdx).replace(/,\s*$/, '').trim();
        const inside = clause.slice(braceIdx + 1, endBrace).trim();
        const out: string[] = [];
        if (before) {
          out.push(`${declKw(before)}${before} = ${expr};`);
        }
        if (inside) {
          const mapped = inside.replace(AS_ALIAS_RE, '$1: $2');
          out.push(`const { ${mapped} } = ${expr};`);
        }
        return out.join(' ');
      }
    }
    return `${declKw(clause)}${clause} = ${expr};`;
  });
}

function storeCache(key: string, entry: CacheEntry): void {
  if (entry.size > JSX_CACHE_MAX_SINGLE_BYTES) return;
  const prev = compileCache.get(key);
  if (prev) {
    compileCacheBytes -= prev.size;
    compileCache.delete(key);
  }
  while (
    compileCache.size >= JSX_CACHE_MAX_ENTRIES ||
    compileCacheBytes + entry.size > JSX_CACHE_MAX_BYTES
  ) {
    const oldest = compileCache.keys().next().value;
    if (!oldest) break;
    const dropped = compileCache.get(oldest);
    compileCache.delete(oldest);
    if (dropped) compileCacheBytes -= dropped.size;
  }
  compileCache.set(key, entry);
  compileCacheBytes += entry.size;
}

export type TransformArtifactScriptResult =
  | { ok: true; code: string }
  | { ok: false; error: string };

/**
 * Compiles `.tsx`, `.jsx`, or `.ts` source into browser JavaScript via embedded pure-JS Sucrase
 * running inside an isolated `node:vm` context with strict timeout and SHA-256 LRU caching.
 */
export function transformArtifactScript(
  filename: string,
  source: string,
): TransformArtifactScriptResult {
  const byteLen = Buffer.byteLength(source, 'utf8');
  if (byteLen > MAX_TRANSPILABLE_SCRIPT_BYTES) {
    return {
      ok: false,
      error: `Script "${filename}" exceeds ${MAX_TRANSPILABLE_SCRIPT_BYTES >> 20} MiB transpilation limit.`,
    };
  }

  const ext = extname(filename.trim()).toLowerCase();
  const transforms: string[] = ext === '.ts' ? ['typescript'] : ['typescript', 'jsx'];
  const cacheKey = createHash('sha256').update(`${ext}\0${source}`).digest('hex');
  const hit = compileCache.get(cacheKey);
  if (hit) {
    compileCache.delete(cacheKey);
    compileCache.set(cacheKey, hit);
    return hit.error ? { ok: false, error: hit.error } : { ok: true, code: hit.code ?? '' };
  }

  let vmState: SucraseVmState | null = null;
  try {
    const rewritten = rewriteOfflineModuleImports(source);
    vmState = getSucraseVm();
    vmState.sandbox.__src = rewritten;
    vmState.sandbox.__transforms = transforms;
    const compiled = getTransformScript().runInContext(vmState.ctx, {
      timeout: JSX_COMPILE_TIMEOUT_MS,
    });
    if (typeof compiled !== 'string') {
      resetSucraseVm();
    }
    const code = typeof compiled === 'string' ? compiled : '';
    if (!code && source.trim().length > 0) {
      resetSucraseVm();
      const err = `JSX/TSX compiler returned empty output for ${filename}.`;
      storeCache(cacheKey, { error: err, size: err.length });
      return { ok: false, error: err };
    }
    storeCache(cacheKey, { code, size: Buffer.byteLength(code, 'utf8') });
    return { ok: true, code };
  } catch (err) {
    resetSucraseVm();
    const msg = `JSX/TSX compile error in ${filename}: ${err instanceof Error ? err.message : String(err)}`;
    storeCache(cacheKey, { error: msg, size: msg.length });
    return { ok: false, error: msg };
  } finally {
    if (vmState) {
      delete vmState.sandbox.__src;
      delete vmState.sandbox.__transforms;
    }
  }
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface WrapStandaloneReactArtifactOptions {
  filename: string;
  source: string;
  title?: string;
  theme?: 'dark' | 'light';
  libsPrefix?: string;
}

/**
 * Wraps a standalone React `.tsx` / `.jsx` component into a complete zero-CDN HTML5 artifact
 * wired with React 18, ReactDOM, Twind (Tailwind v3), Lucide icons, offline OFL fonts,
 * ErrorBoundary, and any additional offline libraries referenced in `source`.
 */
export function wrapStandaloneReactArtifact(
  options: WrapStandaloneReactArtifactOptions,
): { ok: true; html: string } | { ok: false; error: string } {
  const prefix = options.libsPrefix ?? HI0_ARTIFACT_LIBS_PREFIX;
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;

  const adapted = options.source
    .replace(EXPORT_DEFAULT_RE, 'globalThis.__Hi0App = ')
    .replace(NAMED_EXPORT_RE, '$1');

  const compiled = transformArtifactScript(options.filename, adapted);
  if (!compiled.ok) return compiled;

  const safeJs = compiled.code
    .replace(/<\/(script)/gi, '<\\/$1')
    .replace(/<!--/g, '\\x3c!--');

  const derivedTitle =
    options.title?.trim() ||
    basename(options.filename, extname(options.filename)) ||
    'React Artifact';
  const low = options.source.toLowerCase();
  const extraHead: string[] = [];

  if (low.includes('"d3"') || low.includes("'d3'") || options.source.includes('d3.')) {
    extraHead.push(`  <script src="${p}d3.js"></script>`);
  }
  if (low.includes('"three"') || low.includes("'three'") || options.source.includes('THREE.')) {
    extraHead.push(`  <script src="${p}three.js"></script>`);
  }
  if (low.includes('"chart.js') || low.includes("'chart.js") || options.source.includes('new Chart(')) {
    extraHead.push(`  <script src="${p}chart.js"></script>`);
  }
  if (low.includes('"katex"') || low.includes("'katex'") || options.source.includes('katex.')) {
    extraHead.push(`  <link rel="stylesheet" href="${p}katex.css">`);
    extraHead.push(`  <script src="${p}katex.js"></script>`);
  }
  if (low.includes('"marked"') || low.includes("'marked'")) {
    extraHead.push(`  <script src="${p}marked.js"></script>`);
  }
  if (low.includes('"mermaid"') || low.includes("'mermaid'")) {
    extraHead.push(`  <script src="${p}mermaid.js"></script>`);
  }
  if (low.includes('"pele"') || low.includes("'pele'")) {
    extraHead.push(`  <script src="${p}pele.js"></script>`);
  }
  if (low.includes('"recharts"') || low.includes("'recharts'") || options.source.includes('Recharts.')) {
    extraHead.push(`  <script src="${p}recharts.js"></script>`);
  }
  if (low.includes('"papaparse"') || low.includes("'papaparse'") || options.source.includes('Papa.')) {
    extraHead.push(`  <script src="${p}papaparse.js"></script>`);
  }
  if (low.includes('"lodash"') || low.includes("'lodash'")) {
    extraHead.push(`  <script src="${p}lodash.js"></script>`);
  }

  const themeAttr = options.theme === 'light' ? 'light' : 'dark';
  const html = `<!doctype html>
<html lang="en" data-theme="${themeAttr}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtmlText(derivedTitle)}</title>
  <script type="importmap">${getArtifactImportMapJson(p)}</script>
  <link rel="stylesheet" href="${p}fonts.css">
  <script src="${p}tailwind.js"></script>
  <script src="${p}react.js"></script>
  <script src="${p}react-dom.js"></script>
  <script src="${p}lucide.js"></script>
  <script src="${p}jsx.js"></script>
${extraHead.join('\n')}
  <style>
    :root { color-scheme: light dark; }
    html, body { margin: 0; padding: 0; font-family: 'Inter', -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
    [data-theme="dark"] body { background: #0e1218; color: #f2f5fa; }
    [data-theme="light"] body { background: #f9f9fa; color: #111318; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
  ;(function () {
${safeJs}
  })();
  ;(function () {
    var R = window.React, RD = window.ReactDOM;
    var App = window.__Hi0App || (typeof App !== "undefined" ? App : null);
    var rootEl = document.getElementById("root");
    if (!R || !RD || !rootEl) return;
    if (!App) {
      rootEl.innerHTML = '<pre style="padding:16px;color:#c93838">No default React component exported.</pre>';
      return;
    }
    class Hi0ErrorBoundary extends R.Component {
      constructor(props) { super(props); this.state = { err: null }; }
      static getDerivedStateFromError(err) { return { err: err }; }
      render() {
        if (this.state.err) {
          return R.createElement("pre", { style: { padding: "16px", color: "#c93838", whiteSpace: "pre-wrap" } }, String(this.state.err && this.state.err.stack || this.state.err));
        }
        return this.props.children;
      }
    }
    var el = R.createElement(Hi0ErrorBoundary, null, R.createElement(App, null));
    if (RD.createRoot) RD.createRoot(rootEl).render(el);
    else if (RD.render) RD.render(el, rootEl);
  })();
  </script>
</body>
</html>
`;

  return { ok: true, html };
}
