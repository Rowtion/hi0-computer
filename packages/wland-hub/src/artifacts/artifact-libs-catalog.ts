interface BundledLibMeta {
  version: string;
  global: string;
  description: string;
}

export const BUNDLED_LIB_META: Readonly<Record<string, BundledLibMeta>> = {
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

interface EsmLibSpec {
  esmFile: string;
  umdFile: string;
  deps?: readonly string[];
  globalName: string;
  exports?: readonly string[];
  dynamicThreeExports?: boolean;
}

export const OFFLINE_ESM_LIBS: readonly EsmLibSpec[] = [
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

export const FALLBACK_THREE_EXPORTS: string[] = [
  'Scene', 'PerspectiveCamera', 'OrthographicCamera', 'WebGLRenderer', 'Mesh', 'Group',
  'BoxGeometry', 'SphereGeometry', 'PlaneGeometry', 'MeshStandardMaterial', 'MeshBasicMaterial',
  'AmbientLight', 'DirectionalLight', 'PointLight', 'Color', 'Vector3', 'Clock',
];
