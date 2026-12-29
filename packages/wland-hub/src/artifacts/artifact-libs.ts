import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip, gunzipSync } from 'node:zlib';

const gunzipAsync = promisify(gunzip);

export const HI0_ARTIFACT_LIBS_PREFIX = '/__hi0_libs/';
export const COMPAT_ARTIFACT_LIBS_PREFIX = '/a/_libs/';

export interface ArtifactLibEntry {
  name: string;
  url: string;
  contentType: string;
  size: number;
  version?: string;
  global?: string;
  description?: string;
}

export interface ReadArtifactLibResult {
  ok: true;
  data: Buffer;
  contentType: string;
  cacheable: boolean;
}

interface BundledLibMeta {
  version: string;
  global: string;
  description: string;
}

const BUNDLED_LIB_META: Readonly<Record<string, BundledLibMeta>> = {
  'chart.js': {
    version: '4.5.0',
    global: 'Chart',
    description: 'Chart.js 4.5.0 UMD (bar, line, pie, doughnut, radar, scatter, bubble)',
  },
  'd3.js': {
    version: '7.9.0',
    global: 'd3',
    description: 'D3 7.9.0 visualization toolkit (scales, shapes, layouts, transitions, SVG)',
  },
  'grid.js': {
    version: '5.0.2',
    global: 'gridjs',
    description: 'Grid.js 5.0.2 interactive data grid',
  },
  'grid.css': {
    version: '5.0.2',
    global: '',
    description: 'Grid.js 5.0.2 stylesheet',
  },
  'jsx.js': {
    version: '3.35.0',
    global: 'Sucrase / LucideReact',
    description: 'Sucrase 3.35.0 JSX/TSX/TypeScript compiler + browser <script type="text/tsx"> runner & LucideReact proxy',
  },
  'katex.js': {
    version: '0.16.21',
    global: 'katex',
    description: 'KaTeX 0.16.21 LaTeX math renderer',
  },
  'katex.css': {
    version: '0.16.21',
    global: '',
    description: 'KaTeX 0.16.21 offline stylesheet',
  },
  'lodash.js': {
    version: '4.17.21',
    global: '_',
    description: 'Lodash 4.17.21 utility library',
  },
  'lucide.js': {
    version: '0.469.0',
    global: 'lucide',
    description: 'Lucide 0.469.0 UMD icon library (1500+ SVG icons)',
  },
  'marked.js': {
    version: '15.0.12',
    global: 'marked',
    description: 'Marked 15.0.12 GFM Markdown parser with built-in XSS HTML/URL sanitization guard',
  },
  'mermaid.js': {
    version: '11.17.2',
    global: 'mermaid',
    description: 'Mermaid 11.17.2 diagram renderer (flowchart, sequence, gantt, state, ER, mindmap)',
  },
  'papaparse.js': {
    version: '5.5.2',
    global: 'Papa',
    description: 'PapaParse 5.5.2 RFC 4180 CSV parser & serializer',
  },
  'pele.js': {
    version: '1.13.0',
    global: 'pele',
    description: 'Pele 1.13.0 instant SVG renderer for Mermaid diagrams',
  },
  'react.js': {
    version: '18.3.1',
    global: 'React',
    description: 'React 18.3.1 production UMD',
  },
  'react-dom.js': {
    version: '18.3.1',
    global: 'ReactDOM',
    description: 'ReactDOM 18.3.1 production UMD (createRoot / render)',
  },
  'recharts.js': {
    version: '2.15.1',
    global: 'Recharts',
    description: 'Recharts 2.15.1 React charting library UMD (includes PropTypes 15.8.1)',
  },
  'tailwind.js': {
    version: '1.0.8',
    global: 'twind',
    description: 'Twind 1.0.8 offline Tailwind CSS v3 utility compiler',
  },
  'three.js': {
    version: '0.188.0',
    global: 'THREE',
    description: 'Three.js r188 WebGL 3D engine',
  },
  'three-addons.js': {
    version: '0.188.0',
    global: 'THREE_ADDONS',
    description:
      'Three.js r188 realism addons (RoomEnvironment, EffectComposer, RenderPass, UnrealBloomPass, OutputPass, RoundedBoxGeometry, OrbitControls, PointerLockControls, GLTFLoader, mergeGeometries)',
  },
  'fonts.css': {
    version: '1.0',
    global: '',
    description: 'Offline @font-face declarations for Inter, DM Sans, and Space Grotesk',
  },
  'inter.woff2': {
    version: '4.0',
    global: '',
    description: 'Inter variable webfont (SIL OFL 1.1)',
  },
  'dm-sans.woff2': {
    version: '4.0',
    global: '',
    description: 'DM Sans variable webfont (SIL OFL 1.1)',
  },
  'space-grotesk.woff2': {
    version: '2.0',
    global: '',
    description: 'Space Grotesk variable webfont (SIL OFL 1.1)',
  },
};

/**
 * Security wrapper appended to `marked.js`: escapes raw HTML blocks (allowing safe bare <br>/<hr>)
 * and blocks javascript:/vbscript:/data:text/html links so rendered model/user Markdown cannot run XSS.
 */
const MARKED_SAFE_GUARD_JS = `
;(function () {
  var g = typeof globalThis !== "undefined" ? globalThis : window;
  var m = g && g.marked;
  if (!m || m.__hi0SafePatched) return;
  var esc = function (s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };
  var safeHref = function (href) {
    var s = String(href == null ? "" : href).trim();
    if (!s) return "";
    if (/^(?:javascript|vbscript):/i.test(s.replace(/[\\u0000-\\u0020]+/g, ""))) return "";
    if (/^data:\\s*text\\/html/i.test(s)) return "";
    return s;
  };
  var safeRenderer = {
    html: function (tok) {
      var raw = typeof tok === "string" ? tok : (tok && (tok.text || tok.raw)) || "";
      if (/^\\s*<(?:br|hr)\\s*\\/?>\\s*$/i.test(raw)) return raw;
      return esc(raw);
    },
    link: function (tok) {
      var href = typeof tok === "object" && tok ? tok.href : arguments[0];
      var title = typeof tok === "object" && tok ? tok.title : arguments[1];
      var text = typeof tok === "object" && tok && this.parser && tok.tokens
        ? this.parser.parseInline(tok.tokens)
        : (typeof tok === "object" && tok ? esc(tok.text || "") : esc(arguments[2] || ""));
      var clean = safeHref(href);
      if (!clean) return text;
      var t = title ? ' title="' + esc(title) + '"' : "";
      return '<a href="' + esc(clean) + '"' + t + ' rel="noopener noreferrer" target="_blank">' + text + "</a>";
    },
    image: function (tok) {
      var href = typeof tok === "object" && tok ? tok.href : arguments[0];
      var title = typeof tok === "object" && tok ? tok.title : arguments[1];
      var text = typeof tok === "object" && tok ? tok.text : arguments[2];
      var clean = safeHref(href);
      if (!clean) return esc(text || "");
      var t = title ? ' title="' + esc(title) + '"' : "";
      return '<img src="' + esc(clean) + '" alt="' + esc(text || "") + '"' + t + ">";
    }
  };
  if (typeof m.use === "function") {
    m.use({ renderer: safeRenderer });
  }
  m.__hi0SafePatched = true;
})();
`;

/**
 * Browser-side JSX/TSX auto-runner + LucideReact icon proxy appended to `jsx.js` (Sucrase).
 * Automatically compiles and executes `<script type="text/tsx|text/jsx|text/babel">` blocks
 * with offline bare-import rewriting so zero-build React artifacts run offline instantaneously.
 */
const BROWSER_JSX_RUNNER_JS = `
;(function () {
  var g = typeof globalThis !== "undefined" ? globalThis : window;
  if (!g || g.__hi0JsxRunnerLoaded) return;
  g.__hi0JsxRunnerLoaded = true;

  var IMPORT_GLOBALS = {
    "react": "React",
    "react-dom": "ReactDOM",
    "react-dom/client": "ReactDOM",
    "lucide-react": "LucideReact",
    "lucide": "lucide",
    "recharts": "Recharts",
    "papaparse": "Papa",
    "lodash": "_",
    "d3": "d3",
    "three": "THREE",
    "chart.js": "Chart",
    "chart.js/auto": "Chart",
    "katex": "katex",
    "marked": "marked",
    "mermaid": "mermaid",
    "pele": "pele"
  };

  function rewriteImports(code) {
    return String(code || "").replace(
      /^[ \\t]*import\\s+([\\s\\S]*?)\\s+from\\s+["']([^"']+)["']\\s*;?[ \\t]*$/gm,
      function (match, clause, spec) {
        var glob = IMPORT_GLOBALS[spec.trim()];
        if (!glob) return match;
        var expr = "(globalThis." + glob + " || {})";
        var c = clause.trim();
        var kw = glob === "pele" ? "var " : "const ";
        if (c.charAt(0) === "*") {
          var parts = c.split(/\\s+/);
          if (parts.length === 3 && parts[1] === "as") return kw + parts[2] + " = " + expr + ";";
        }
        var lb = c.indexOf("{");
        if (lb >= 0) {
          var rb = c.lastIndexOf("}");
          if (rb > lb) {
            var before = c.slice(0, lb).replace(/,\\s*$/, "").trim();
            var inside = c.slice(lb + 1, rb).trim().replace(/\\b([A-Za-z_$][\\w$]*)\\s+as\\s+([A-Za-z_$][\\w$]*)\\b/g, "$1: $2");
            var out = [];
            if (before) out.push(kw + before + " = " + expr + ";");
            if (inside) out.push("const { " + inside + " } = " + expr + ";");
            return out.join(" ");
          }
        }
        return kw + c + " = " + expr + ";";
      }
    );
  }

  var SVG_PROP_MAP = {
    "stroke-width": "strokeWidth",
    "stroke-linecap": "strokeLinecap",
    "stroke-linejoin": "strokeLinejoin",
    "stroke-dasharray": "strokeDasharray",
    "stroke-dashoffset": "strokeDashoffset",
    "stroke-miterlimit": "strokeMiterlimit",
    "stroke-opacity": "strokeOpacity",
    "fill-rule": "fillRule",
    "fill-opacity": "fillOpacity",
    "clip-rule": "clipRule",
    "clip-path": "clipPath",
    "class": "className"
  };

  function toReactSvgProps(raw, key) {
    var out = { key: key };
    if (!raw || typeof raw !== "object") return out;
    for (var k in raw) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      var rk = SVG_PROP_MAP[k] || (k.indexOf("-") >= 0 ? k.replace(/-([a-z])/g, function (_m, c) { return c.toUpperCase(); }) : k);
      out[rk] = raw[k];
    }
    return out;
  }

  function buildLucideReactProxy() {
    var cache = Object.create(null);
    return new Proxy({}, {
      get: function (_target, prop) {
        if (typeof prop !== "string" || prop === "__esModule" || prop === "then") return undefined;
        if (cache[prop]) return cache[prop];
        var Comp = function LucideIcon(props) {
          var R = g.React;
          var luc = g.lucide;
          if (!R) return null;
          var p = props || {};
          var size = p.size != null ? p.size : 20;
          var color = p.color || "currentColor";
          var strokeWidth = p.strokeWidth != null ? p.strokeWidth : 2;
          var attrs = {
            xmlns: "http://www.w3.org/2000/svg",
            width: size,
            height: size,
            viewBox: "0 0 24 24",
            fill: p.fill || "none",
            stroke: color,
            strokeWidth: strokeWidth,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            className: p.className,
            style: p.style,
            "aria-hidden": p["aria-hidden"] != null ? p["aria-hidden"] : true
          };
          var iconDef = luc && ((luc.icons && luc.icons[prop]) || luc[prop]);
          // Lucide 0.469 UMD icon format is ["svg", attrs, childrenArray]; also support plain childrenArray
          var childList =
            Array.isArray(iconDef) && iconDef[0] === "svg" && Array.isArray(iconDef[2])
              ? iconDef[2]
              : Array.isArray(iconDef)
                ? iconDef
                : null;
          if (childList) {
            var kids = [];
            for (var i = 0; i < childList.length; i++) {
              var item = childList[i];
              if (Array.isArray(item) && typeof item[0] === "string") {
                kids.push(R.createElement(item[0], toReactSvgProps(item[1], i)));
              }
            }
            return R.createElement("svg", attrs, kids);
          }
          return R.createElement("svg", attrs);
        };
        cache[prop] = Comp;
        return Comp;
      }
    });
  }

  if (!g.LucideReact) {
    g.LucideReact = buildLucideReactProxy();
  }

  function transform(code, filename) {
    if (!g.Sucrase || typeof g.Sucrase.transform !== "function") {
      throw new Error("Sucrase compiler unavailable");
    }
    var pre = rewriteImports(code);
    var transforms = /\\.ts$/i.test(filename || "") ? ["typescript"] : ["typescript", "jsx"];
    return g.Sucrase.transform(pre, {
      transforms: transforms,
      jsxRuntime: "classic",
      production: true
    }).code;
  }

  g.Hi0JSX = { transform: transform, rewriteImports: rewriteImports };

  function runInlineBlocks() {
    if (typeof document === "undefined") return;
    var nodes = document.querySelectorAll('script[type="text/tsx"], script[type="text/jsx"], script[type="text/babel"]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.dataset.hi0Compiled === "1") continue;
      el.dataset.hi0Compiled = "1";
      var src = el.textContent || "";
      if (!src.trim()) continue;
      var compiled = transform(src, el.getAttribute("type") === "text/jsx" ? "inline.jsx" : "inline.tsx");
      var s = document.createElement("script");
      s.textContent = compiled;
      document.body.appendChild(s);
    }
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", runInlineBlocks, { once: true });
    } else {
      setTimeout(runInlineBlocks, 0);
    }
  }
})();
`;

interface EsmLibSpec {
  esmFile: string;
  umdFile: string;
  deps?: readonly string[];
  globalName: string;
  exports?: readonly string[];
  dynamicThreeExports?: boolean;
}

const OFFLINE_ESM_LIBS: readonly EsmLibSpec[] = [
  {
    esmFile: 'esm-react.mjs',
    umdFile: 'react.js',
    globalName: 'React',
    exports: [
      'Component', 'PureComponent', 'Fragment', 'StrictMode', 'Suspense',
      'createElement', 'cloneElement', 'createContext', 'createRef',
      'forwardRef', 'memo', 'lazy', 'useState', 'useEffect', 'useLayoutEffect',
      'useMemo', 'useCallback', 'useRef', 'useContext', 'useReducer',
      'useId', 'useTransition', 'useDeferredValue',
    ],
  },
  {
    esmFile: 'esm-react-dom.mjs',
    umdFile: 'react-dom.js',
    deps: ['react.js'],
    globalName: 'ReactDOM',
    exports: ['createRoot', 'hydrateRoot', 'createPortal', 'flushSync', 'render'],
  },
  {
    esmFile: 'esm-lucide-react.mjs',
    umdFile: 'jsx.js',
    deps: ['react.js', 'lucide.js'],
    globalName: 'LucideReact',
  },
  {
    esmFile: 'esm-recharts.mjs',
    umdFile: 'recharts.js',
    deps: ['react.js'],
    globalName: 'Recharts',
    exports: [
      'ResponsiveContainer', 'LineChart', 'Line', 'BarChart', 'Bar',
      'AreaChart', 'Area', 'PieChart', 'Pie', 'Cell', 'ScatterChart', 'Scatter',
      'RadarChart', 'Radar', 'PolarGrid', 'PolarAngleAxis', 'PolarRadiusAxis',
      'ComposedChart', 'XAxis', 'YAxis', 'ZAxis', 'CartesianGrid',
      'Tooltip', 'Legend', 'ReferenceLine', 'ReferenceArea', 'Brush',
    ],
  },
  {
    esmFile: 'esm-papaparse.mjs',
    umdFile: 'papaparse.js',
    globalName: 'Papa',
    exports: ['parse', 'unparse'],
  },
  {
    esmFile: 'esm-lodash.mjs',
    umdFile: 'lodash.js',
    globalName: '_',
    exports: [
      'debounce', 'throttle', 'groupBy', 'sortBy', 'orderBy', 'cloneDeep',
      'merge', 'uniq', 'uniqBy', 'chunk', 'flatten', 'flattenDeep', 'sumBy',
      'meanBy', 'minBy', 'maxBy', 'pick', 'omit', 'get', 'set', 'isEqual',
      'keyBy', 'mapValues', 'partition', 'range', 'clamp',
    ],
  },
  {
    esmFile: 'esm-d3.mjs',
    umdFile: 'd3.js',
    globalName: 'd3',
    exports: [
      'select', 'selectAll', 'scaleLinear', 'scaleBand', 'scaleOrdinal',
      'scaleTime', 'axisBottom', 'axisLeft', 'line', 'area', 'arc', 'pie',
      'extent', 'min', 'max', 'sum', 'mean', 'group', 'rollup',
      'schemeCategory10', 'interpolateBlues', 'format', 'timeFormat', 'csvParse',
    ],
  },
  {
    esmFile: 'esm-three.mjs',
    umdFile: 'three.js',
    globalName: 'THREE',
    dynamicThreeExports: true,
  },
  {
    esmFile: 'esm-three-addons.mjs',
    umdFile: 'three-addons.js',
    deps: ['three.js'],
    globalName: 'THREE_ADDONS',
    exports: [
      'RoomEnvironment',
      'EffectComposer',
      'RenderPass',
      'UnrealBloomPass',
      'OutputPass',
      'RoundedBoxGeometry',
      'OrbitControls',
      'PointerLockControls',
      'GLTFLoader',
      'mergeGeometries',
    ],
  },
  {
    esmFile: 'esm-katex.mjs',
    umdFile: 'katex.js',
    globalName: 'katex',
    exports: ['render', 'renderToString'],
  },
  {
    esmFile: 'esm-chart.mjs',
    umdFile: 'chart.js',
    globalName: 'Chart',
    exports: ['Chart', 'registerables'],
  },
  {
    esmFile: 'esm-mermaid.mjs',
    umdFile: 'mermaid.js',
    globalName: 'mermaid',
    exports: ['initialize', 'render', 'run', 'parse'],
  },
  {
    esmFile: 'esm-pele.mjs',
    umdFile: 'pele.js',
    globalName: 'pele',
    exports: ['render', 'mount', 'parse', 'detectType', 'supports', 'enableZoom', 'forgetTextWidths'],
  },
  {
    esmFile: 'esm-marked.mjs',
    umdFile: 'marked.js',
    globalName: 'marked',
    exports: ['parse', 'parseInline', 'marked'],
  },
];

const decompressedCache = new Map<string, Buffer>();
let cachedLibsDir: string | null = null;
let cachedThreeExports: string[] | null = null;

function resolveArtifactLibsDir(): string {
  if (cachedLibsDir && existsSync(cachedLibsDir)) {
    return cachedLibsDir;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', 'artifact-libs'), // dist/artifacts -> dist/artifact-libs
    resolve(here, '..', '..', 'dist', 'artifact-libs'), // src/artifacts -> dist/artifact-libs
    resolve(here, '..', '..', 'assets', 'artifact-libs'), // src/artifacts -> assets/artifact-libs
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      cachedLibsDir = dir;
      return dir;
    }
  }
  return candidates[candidates.length - 1]!;
}

function loadThreeExports(): string[] {
  if (cachedThreeExports) return cachedThreeExports;
  try {
    const raw = readFileSync(join(resolveArtifactLibsDir(), 'three-exports.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cachedThreeExports = parsed.filter(
        (k): k is string => typeof k === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k),
      );
      return cachedThreeExports;
    }
  } catch {
    // Fallback minimal Three exports
  }
  cachedThreeExports = [
    'Scene', 'PerspectiveCamera', 'OrthographicCamera', 'WebGLRenderer',
    'Mesh', 'Group', 'BoxGeometry', 'SphereGeometry', 'PlaneGeometry',
    'MeshStandardMaterial', 'MeshBasicMaterial', 'AmbientLight',
    'DirectionalLight', 'PointLight', 'Color', 'Vector3', 'Clock',
  ];
  return cachedThreeExports;
}

function cleanArtifactLibName(rawName: string): string | null {
  const name = rawName.trim();
  if (!name || name.length > 128) return null;
  if (name.startsWith('.') || name === '..') return null;
  if (/[\/\\:\0]/.test(name)) return null;
  return name;
}

function libContentType(name: string): string {
  switch (extname(name).toLowerCase()) {
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

export function getArtifactImportMapJson(prefix = HI0_ARTIFACT_LIBS_PREFIX): string {
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const imports: Record<string, string> = {
    react: `${p}esm-react.mjs`,
    'react-dom': `${p}esm-react-dom.mjs`,
    'react-dom/client': `${p}esm-react-dom.mjs`,
    'lucide-react': `${p}esm-lucide-react.mjs`,
    recharts: `${p}esm-recharts.mjs`,
    papaparse: `${p}esm-papaparse.mjs`,
    lodash: `${p}esm-lodash.mjs`,
    d3: `${p}esm-d3.mjs`,
    three: `${p}esm-three.mjs`,
    'three/addons': `${p}esm-three-addons.mjs`,
    katex: `${p}esm-katex.mjs`,
    'chart.js': `${p}esm-chart.mjs`,
    'chart.js/auto': `${p}esm-chart.mjs`,
    mermaid: `${p}esm-mermaid.mjs`,
    pele: `${p}esm-pele.mjs`,
    marked: `${p}esm-marked.mjs`,
  };
  return JSON.stringify({ imports }, null, 2);
}

function buildVirtualEsmModule(cleanName: string): Buffer | null {
  const spec = OFFLINE_ESM_LIBS.find((item) => item.esmFile === cleanName);
  if (!spec) return null;

  const lines: string[] = [
    'function __hi0LoadScript(file) {',
    '  return new Promise(function (resolve, reject) {',
    '    var u = new URL("./" + file, import.meta.url).href;',
    '    var existing = document.querySelector(\'script[data-hi0-lib="\' + file + \'"]\');',
    '    if (existing && existing.dataset.hi0Loaded === "1") { resolve(); return; }',
    '    var el = document.createElement("script");',
    '    el.dataset.hi0Lib = file;',
    '    el.src = u;',
    '    el.onload = function () { el.dataset.hi0Loaded = "1"; resolve(); };',
    '    el.onerror = function () { reject(new Error("Failed to load offline library " + file)); };',
    '    document.head.appendChild(el);',
    '  });',
    '}',
    `if (!globalThis.${spec.globalName}) {`,
  ];
  for (const dep of spec.deps ?? []) {
    lines.push(`  await __hi0LoadScript(${JSON.stringify(dep)});`);
  }
  lines.push(`  await __hi0LoadScript(${JSON.stringify(spec.umdFile)});`);
  lines.push('}');
  lines.push(`const __mod = globalThis.${spec.globalName} || {};`);
  lines.push('export default __mod;');

  const exportList = spec.dynamicThreeExports ? loadThreeExports() : (spec.exports ?? []);
  for (const sym of exportList) {
    lines.push(`export const ${sym} = __mod.${sym};`);
  }
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

/**
 * Appends official Tailwind v3.4 `950` shade palette support to Twind 1.0.8 and installs
 * Twind immediately so utilities like `bg-slate-950`, `bg-zinc-950`, `border-emerald-950`
 * compile natively offline without white-background fallback glitches.
 */
const TWIND_V34_PALETTE_TRAILER_JS = `
;(function () {
  var g = typeof globalThis !== "undefined" ? globalThis : window;
  if (!g || !g.twind || g.__hi0TwindPatched) return;
  g.__hi0TwindPatched = true;
  var SHADES_950 = {
    slate: "#020617", gray: "#030712", zinc: "#09090b", neutral: "#0a0a0a", stone: "#0c0a09",
    red: "#450a0a", orange: "#431407", amber: "#451a03", yellow: "#422006", lime: "#1a2e05",
    green: "#052e16", emerald: "#022c22", teal: "#042f2e", cyan: "#083344", sky: "#082f49",
    blue: "#172554", indigo: "#1e1b4b", violet: "#2e1065", purple: "#3b0764", fuchsia: "#4a044e",
    pink: "#500724", rose: "#4c0519"
  };
  var palette = g.twind.presetTailwind_colors;
  var ext = {};
  for (var k in SHADES_950) {
    if (!Object.prototype.hasOwnProperty.call(SHADES_950, k)) continue;
    if (palette && palette[k] && typeof palette[k] === "object") {
      palette[k]["950"] = SHADES_950[k];
    }
    ext[k] = { 950: SHADES_950[k] };
  }
  if (typeof g.twind.install === "function") {
    try { g.twind.install({ theme: { extend: { colors: ext } } }); } catch (_) {}
  }
})();
`;

function readRawBundledLib(canonical: string): Buffer | null {
  const cached = decompressedCache.get(canonical);
  if (cached) return cached;

  const libsDir = resolveArtifactLibsDir();
  if (!existsSync(libsDir)) return null;

  // Allow compatibility alias `three-188.js` -> `three.js`
  const physicalCanon = canonical === 'three-188.js' ? 'three.js' : canonical;

  const plainPath = join(libsDir, physicalCanon);
  if (existsSync(plainPath)) {
    const raw = readFileSync(plainPath);
    decompressedCache.set(canonical, raw);
    return raw;
  }

  const gzPath = join(libsDir, `${physicalCanon}.gz`);
  if (!existsSync(gzPath)) return null;

  let raw: Buffer = gunzipSync(readFileSync(gzPath));
  if (physicalCanon === 'marked.js') {
    raw = Buffer.concat([raw, Buffer.from(MARKED_SAFE_GUARD_JS, 'utf8')]);
  } else if (physicalCanon === 'jsx.js') {
    raw = Buffer.concat([raw, Buffer.from(BROWSER_JSX_RUNNER_JS, 'utf8')]);
  } else if (physicalCanon === 'tailwind.js') {
    raw = Buffer.concat([raw, Buffer.from(TWIND_V34_PALETTE_TRAILER_JS, 'utf8')]);
  }
  decompressedCache.set(canonical, raw);
  return raw;
}

/**
 * Returns the pure uncompressed Sucrase compiler JS buffer (without the browser runner trailer)
 * for isolated server-side TSX/JSX transpilation.
 */
export function readRawSucraseSource(): string | null {
  const libsDir = resolveArtifactLibsDir();
  const gzPath = join(libsDir, 'jsx.js.gz');
  if (!existsSync(gzPath)) return null;
  return gunzipSync(readFileSync(gzPath)).toString('utf8');
}

export function listArtifactLibs(prefix = HI0_ARTIFACT_LIBS_PREFIX): ArtifactLibEntry[] {
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const libsDir = resolveArtifactLibsDir();
  if (!existsSync(libsDir)) return [];

  const entries: ArtifactLibEntry[] = [];
  for (const rawName of readdirSync(libsDir)) {
    if (rawName.startsWith('.') || rawName === 'three-exports.json') continue;
    const canonical = rawName.endsWith('.gz') ? rawName.slice(0, -3) : rawName;
    const full = join(libsDir, rawName);
    let size = 0;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      size = rawName.endsWith('.gz') ? (readRawBundledLib(canonical)?.byteLength ?? st.size) : st.size;
    } catch {
      continue;
    }
    const meta = BUNDLED_LIB_META[canonical];
    entries.push({
      name: canonical,
      url: `${p}${canonical}`,
      contentType: libContentType(canonical),
      size,
      ...(meta ? { version: meta.version, global: meta.global, description: meta.description } : {}),
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

export function readArtifactLib(
  rawName: string,
  prefix = HI0_ARTIFACT_LIBS_PREFIX,
): ReadArtifactLibResult | null {
  const clean = cleanArtifactLibName(rawName);
  if (!clean || clean === 'three-exports.json') return null;

  if (clean === 'manifest.json') {
    const json = JSON.stringify({ libraries: listArtifactLibs(prefix) }, null, 2);
    return {
      ok: true,
      data: Buffer.from(json, 'utf8'),
      contentType: 'application/json; charset=utf-8',
      cacheable: false,
    };
  }
  if (clean === 'importmap.json' || clean === 'importmap-three-188.json') {
    return {
      ok: true,
      data: Buffer.from(getArtifactImportMapJson(prefix), 'utf8'),
      contentType: 'application/json; charset=utf-8',
      cacheable: true,
    };
  }

  const normalizedEsm = clean === 'esm-three-188.mjs' ? 'esm-three.mjs' : clean;
  const esmBuf = buildVirtualEsmModule(normalizedEsm);
  if (esmBuf) {
    return {
      ok: true,
      data: esmBuf,
      contentType: 'text/javascript; charset=utf-8',
      cacheable: true,
    };
  }

  const raw = readRawBundledLib(clean);
  if (!raw) return null;
  return {
    ok: true,
    data: raw,
    contentType: libContentType(clean),
    cacheable: true,
  };
}

async function resolveArtifactLibsDirAsync(): Promise<string> {
  if (cachedLibsDir) {
    try {
      await access(cachedLibsDir);
      return cachedLibsDir;
    } catch {
      cachedLibsDir = null;
    }
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', 'artifact-libs'),
    resolve(here, '..', '..', 'dist', 'artifact-libs'),
    resolve(here, '..', '..', 'assets', 'artifact-libs'),
  ];
  for (const dir of candidates) {
    try {
      await access(dir);
      cachedLibsDir = dir;
      return dir;
    } catch {
      // Try next candidate
    }
  }
  return candidates[candidates.length - 1]!;
}

async function readRawBundledLibAsync(canonical: string): Promise<Buffer | null> {
  const cached = decompressedCache.get(canonical);
  if (cached) return cached;

  const libsDir = await resolveArtifactLibsDirAsync();
  const physicalCanon = canonical === 'three-188.js' ? 'three.js' : canonical;

  const plainPath = join(libsDir, physicalCanon);
  try {
    const raw = await readFile(plainPath);
    decompressedCache.set(canonical, raw);
    return raw;
  } catch {
    // Fall through to .gz
  }

  const gzPath = join(libsDir, `${physicalCanon}.gz`);
  let gzData: Buffer;
  try {
    gzData = await readFile(gzPath);
  } catch {
    return null;
  }

  let raw = (await gunzipAsync(gzData)) as Buffer;
  if (physicalCanon === 'marked.js') {
    raw = Buffer.concat([raw, Buffer.from(MARKED_SAFE_GUARD_JS, 'utf8')]);
  } else if (physicalCanon === 'jsx.js') {
    raw = Buffer.concat([raw, Buffer.from(BROWSER_JSX_RUNNER_JS, 'utf8')]);
  } else if (physicalCanon === 'tailwind.js') {
    raw = Buffer.concat([raw, Buffer.from(TWIND_V34_PALETTE_TRAILER_JS, 'utf8')]);
  }
  decompressedCache.set(canonical, raw);
  return raw;
}

export async function readArtifactLibAsync(
  rawName: string,
  prefix = HI0_ARTIFACT_LIBS_PREFIX,
): Promise<ReadArtifactLibResult | null> {
  const clean = cleanArtifactLibName(rawName);
  if (!clean || clean === 'three-exports.json') return null;

  if (clean === 'manifest.json' || clean === 'importmap.json' || clean === 'importmap-three-188.json') {
    return readArtifactLib(clean, prefix);
  }

  const normalizedEsm = clean === 'esm-three-188.mjs' ? 'esm-three.mjs' : clean;
  if (OFFLINE_ESM_LIBS.some((item) => item.esmFile === normalizedEsm)) {
    const esmBuf = buildVirtualEsmModule(normalizedEsm);
    if (esmBuf) {
      return {
        ok: true,
        data: esmBuf,
        contentType: 'text/javascript; charset=utf-8',
        cacheable: true,
      };
    }
  }

  const raw = await readRawBundledLibAsync(clean);
  if (!raw) return null;
  return {
    ok: true,
    data: raw,
    contentType: libContentType(clean),
    cacheable: true,
  };
}
