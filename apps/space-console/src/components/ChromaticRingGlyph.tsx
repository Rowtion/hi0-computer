import { useEffect, useRef } from 'react';
import './chromatic-ring-glyph.css';

export type ChromaticRingState =
  | 'pointer'
  | 'click'
  | 'wait'
  | 'inspect'
  | 'type'
  | 'drag'
  | 'scroll'
  | 'takeover';

export type ChromaticPaletteId = 'saltlake' | 'saltlake-vivid' | 'saltlake-pastel' | 'classic';

export type ChromaticCursorVariant =
  | 'saltlake-teal'
  | 'saltlake-rose'
  | 'slate-precision'
  | 'minimal-dot'
  | 'full-chroma-sharp'
  | 'full-chroma-blunt';

export const CHROMA_CURSOR_VARIANTS: readonly {
  id: ChromaticCursorVariant;
  badge: string;
  label: string;
  tagline: string;
  tipStyle: 'sharp' | 'blunt' | 'dot';
  hotspot: { x: number; y: number };
  swatch: readonly string[];
}[] = [
  {
    id: 'saltlake-teal',
    badge: '方案 A1 · 推荐',
    label: '盐湖海湾青 · 单色锐尖',
    tagline: '日常全单色海湾青 + 锐尖贴合白边；仅在思考环 / 读屏框 / 点击瞬间释放盐湖四色',
    tipStyle: 'sharp',
    hotspot: { x: 23.0, y: 7.2 },
    swatch: ['oklch(0.55 0.132 212)'],
  },
  {
    id: 'saltlake-rose',
    badge: '方案 A2',
    label: '盐湖珊瑚粉 · 单色锐尖',
    tagline: '温润高辨识单色珊瑚粉 + 锐尖白边，绝不撞黑针或蓝选区；思考与扫框绽放四色',
    tipStyle: 'sharp',
    hotspot: { x: 23.0, y: 7.2 },
    swatch: ['oklch(0.63 0.195 14)'],
  },
  {
    id: 'slate-precision',
    badge: '方案 B · 极致克制',
    label: '深海曜石 · 精工锐尖',
    tagline: '接近 macOS / Linear 原生的极简深海蓝灰锐针；只在思考/扫框/点击微光露盐湖四色',
    tipStyle: 'sharp',
    hotspot: { x: 23.0, y: 7.2 },
    swatch: ['oklch(0.28 0.044 232)'],
  },
  {
    id: 'minimal-dot',
    badge: '方案 C · 极简准星',
    label: '单色双环圆点 · 展开四色环',
    tagline: '移动时收成 14px 单色同心准星圆点（圆心即精准落点），思考原地舒展成四色旋转环',
    tipStyle: 'dot',
    hotspot: { x: 50, y: 50 },
    swatch: ['oklch(0.55 0.132 212)'],
  },
  {
    id: 'full-chroma-sharp',
    badge: '对照 · 锐尖版四色',
    label: '四色折纸 · 新版锐尖',
    tagline: '保留四色拼接，只把厚圆角钝边换成薄贴合 miter 锐尖，单独检验尖端手感的提升',
    tipStyle: 'sharp',
    hotspot: { x: 23.0, y: 7.2 },
    swatch: [
      'oklch(0.67 0.195 14)',
      'oklch(0.74 0.178 48)',
      'oklch(0.76 0.128 192)',
      'oklch(0.62 0.122 214)',
    ],
  },
  {
    id: 'full-chroma-blunt',
    badge: '现版对照',
    label: '现版四色 · 厚圆角钝尖',
    tagline: '当前版本（4 色常驻 + halo 10 圆角白边包住尖端），用于同屏直觉对比“花哨与发肉”',
    tipStyle: 'blunt',
    hotspot: { x: 26, y: 13 },
    swatch: [
      'oklch(0.67 0.195 14)',
      'oklch(0.74 0.178 48)',
      'oklch(0.76 0.128 192)',
      'oklch(0.62 0.122 214)',
    ],
  },
];

export const CHROMA_PALETTES: Record<
  ChromaticPaletteId,
  {
    label: string;
    colors: readonly [string, string, string, string];
    /** Crisp luminous white-ivory shell so vivid pigments pop cleanly on every surface */
    halo: string;
    /** Clean crisp coastal teal accent for architectural trails, borders, and target frames */
    accent: string;
    /** WCAG AA darkened pill background under white cursor label text */
    pillBg: string;
  }
> = {
  saltlake: {
    label: '澳洲盐湖 · 日光原色',
    colors: [
      'oklch(0.67 0.195 14)',  // Vibrant Lagoon Algae Rose
      'oklch(0.74 0.178 48)',  // Sunlit Salt-Shore Tangerine
      'oklch(0.76 0.128 192)', // Crystal Shallow Turquoise
      'oklch(0.62 0.122 214)', // Crisp Coastal Lagoon Teal
    ],
    halo: 'oklch(0.995 0.004 82)',
    accent: 'oklch(0.60 0.120 212)',
    pillBg: 'oklch(0.50 0.085 212)',
  },
  'saltlake-vivid': {
    label: '澳洲盐湖 · 航拍高鲜',
    colors: [
      'oklch(0.66 0.215 12)',  // High-Noon Hutt Lagoon Berry Pink
      'oklch(0.76 0.185 56)',  // Bright Sunlit Salt-Gold Tangerine
      'oklch(0.79 0.145 186)', // Luminous Emerald Lagoon Aqua
      'oklch(0.63 0.148 222)', // Vivid Cerulean Bay
    ],
    halo: 'oklch(1 0 0)',
    accent: 'oklch(0.62 0.145 220)',
    pillBg: 'oklch(0.49 0.105 220)',
  },
  'saltlake-pastel': {
    label: '澳洲盐湖 · 柔光奶盐',
    colors: [
      'oklch(0.73 0.165 14)',  // Airy Peach-Rose Salt Pink
      'oklch(0.81 0.145 60)',  // Sunlit Apricot Sand
      'oklch(0.80 0.115 188)', // Clear Mint Lagoon
      'oklch(0.67 0.115 215)', // Bright Coastal Teal
    ],
    halo: 'oklch(0.995 0.004 80)',
    accent: 'oklch(0.64 0.112 214)',
    pillBg: 'oklch(0.50 0.085 214)',
  },
  classic: {
    label: '经典四色（红黄绿蓝）',
    colors: [
      'oklch(0.62 0.22 28)',  // Coral Red
      'oklch(0.83 0.17 85)',  // Sun Amber
      'oklch(0.64 0.17 150)', // Mint Emerald
      'oklch(0.60 0.22 256)', // Cobalt Blue
    ],
    halo: 'oklch(1 0 0)',
    accent: 'oklch(0.60 0.22 256)',
    pillBg: 'oklch(0.48 0.18 256)',
  },
};

export const CHROMA_RING_STATES: readonly {
  id: ChromaticRingState;
  label: string;
  enLabel: string;
  note: string;
}[] = [
  {
    id: 'pointer',
    label: '四色折纸指针',
    enLabel: 'Pointing',
    note: '4 块零重叠折纸色面拼出修长标准斜箭头，0.1 秒看懂且绝不撞系统黑针',
  },
  {
    id: 'click',
    label: '针尖按压点击',
    enLabel: 'Clicking',
    note: '针尖锁死落点轻按回弹，同频绽放纯白微环 + 4 枚高纯度星芒火花',
  },
  {
    id: 'wait',
    label: '四色白芯旋转环',
    enLabel: 'Waiting',
    note: '四色 90° 无缝拼合暖白芯旋转环，AI 思考与加载主力态',
  },
  {
    id: 'inspect',
    label: '四角取景扫描框',
    enLabel: 'Inspecting',
    note: 'AI 专属读屏锁坐标：4 色展开为 ┌ ┐ └ ┘ 呼吸取景角标',
  },
  {
    id: 'type',
    label: '一体工字输入光标',
    enLabel: 'Typing',
    note: '平缝零压盖的一体化 I-beam 文本光标，上下圆端横杠 + 垂直笔挺脊柱',
  },
  {
    id: 'drag',
    label: '四向拖拽箭头',
    enLabel: 'Dragging',
    note: '4 枚锐利方向箭头 ▲ ▶ ▼ ◀ 各自独立白描边，一眼认出滑动/拖动',
  },
  {
    id: 'scroll',
    label: '一体上下滚动箭头',
    enLabel: 'Scrolling',
    note: 'C1 顺滑圆顶 + 中线陷印零缝隙的一体 ⌃ / ⌄ 滚动箭头',
  },
  {
    id: 'takeover',
    label: '暂停等待接手',
    enLabel: 'Takeover',
    note: '遇登录 / 验证码 / 付款时顺滑停成双柱暂停 ⏸，提醒你直接接手',
  },
];

type Ribbon24 = number[];

interface CursorPose {
  /** Exact mathematical silhouette for the white die-cut halo */
  haloRibbons: [Ribbon24, Ribbon24, Ribbon24, Ribbon24];
  /** Color-trapped interior fills (zero stroke overhang, zero subpixel white seam cracks) */
  fillRibbons: [Ribbon24, Ribbon24, Ribbon24, Ribbon24];
  haloWidth: number;
  ringDiscR: number;
  spinSpeed: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Exact circular arc sector ribbon (supports angular underlap strictly inside rIn..rOut). */
function makeArcRibbon(a0Deg: number, a1Deg: number, rOut: number, rIn: number): Ribbon24 {
  const a0 = (a0Deg * Math.PI) / 180;
  const a1 = (a1Deg * Math.PI) / 180;
  const span = a1 - a0;
  const k = (4 / 3) * Math.tan(span / 4);

  const c0 = Math.cos(a0);
  const s0 = Math.sin(a0);
  const c1 = Math.cos(a1);
  const s1 = Math.sin(a1);

  const p0x = 50 + rOut * c0;
  const p0y = 50 + rOut * s0;
  const p1x = 50 + rOut * c1;
  const p1y = 50 + rOut * s1;

  const o1x = p0x - k * rOut * s0;
  const o1y = p0y + k * rOut * c0;
  const o2x = p1x + k * rOut * s1;
  const o2y = p1y - k * rOut * c1;

  const p2x = 50 + rIn * c1;
  const p2y = 50 + rIn * s1;
  const p3x = 50 + rIn * c0;
  const p3y = 50 + rIn * s0;

  const i1x = p2x + k * rIn * s1;
  const i1y = p2y - k * rIn * c1;
  const i2x = p3x - k * rIn * s0;
  const i2y = p3y + k * rIn * c0;

  return [
    p0x, p0y,
    o1x, o1y, o2x, o2y, p1x, p1y,
    p1x, p1y, p2x, p2y, p2x, p2y,
    i1x, i1y, i2x, i2y, p3x, p3y,
    p3x, p3y, p0x, p0y,
  ];
}

/** Exact straight-edged 4-corner polygon (clockwise). */
function makeQuadRibbon(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
): Ribbon24 {
  return [
    p0x, p0y,
    lerp(p0x, p1x, 0.33), lerp(p0y, p1y, 0.33),
    lerp(p0x, p1x, 0.67), lerp(p0y, p1y, 0.67),
    p1x, p1y,
    lerp(p1x, p2x, 0.33), lerp(p1y, p2y, 0.33),
    lerp(p1x, p2x, 0.67), lerp(p1y, p2y, 0.67),
    p2x, p2y,
    lerp(p2x, p3x, 0.33), lerp(p2y, p3y, 0.33),
    lerp(p2x, p3x, 0.67), lerp(p2y, p3y, 0.67),
    p3x, p3y,
    lerp(p3x, p0x, 0.33), lerp(p3y, p0y, 0.33),
    lerp(p3x, p0x, 0.67), lerp(p3y, p0y, 0.67),
  ];
}

/**
 * Applies print-grade interior color trapping along one edge (`edgeIdx` 0..3) of a quad:
 * keeps BOTH endpoints 100% locked on the exact outer silhouette while bulging ONLY the
 * two interior control points by `(dx, dy)` strictly underneath the overlapping neighbor!
 */
function trapEdge(r: Ribbon24, edgeIdx: 0 | 1 | 2 | 3, dx: number, dy: number): Ribbon24 {
  const out = [...r];
  const base = edgeIdx * 6 + 2;
  out[base] += dx;
  out[base + 1] += dy;
  out[base + 2] += dx;
  out[base + 3] += dy;
  return out;
}

/** Horizontal I-beam serif bar with exact 180-degree semicircular outer caps & flat inner wall. */
function makeFlatSerifBar(xLeft: number, xRight: number, yTop: number, yBottom: number): Ribbon24 {
  const halfH = (yBottom - yTop) / 2;
  const k = (4 / 3) * halfH;
  return [
    xLeft, yTop,
    lerp(xLeft, xRight, 0.33), yTop,
    lerp(xLeft, xRight, 0.67), yTop,
    xRight, yTop,
    xRight + k, yTop,
    xRight + k, yBottom,
    xRight, yBottom,
    lerp(xRight, xLeft, 0.33), yBottom,
    lerp(xRight, xLeft, 0.67), yBottom,
    xLeft, yBottom,
    xLeft - k, yBottom,
    xLeft - k, yTop,
  ];
}

/**
 * Apple SF-Symbols-grade C1-continuous rounded-crown scroll chevron half (`^` or `v`).
 * Both halves cross x = 50 with exact horizontal tangent (dy/dx = 0) so the outer peak
 * and inner arch form ONE silky continuous curve with ZERO sharp corner kink & ZERO step!
 * When `trapUnderLeft` is true (on lower-z pieces 0 and 1), ONLY the interior vertical seam
 * control points tuck 1.2 units beneath the upper-z piece — sealing 100% of AA seam cracks
 * while keeping top/bottom peak coordinates 100.000% mathematically identical!
 */
function makeSmoothChevronHalf(
  dirY: -1 | 1,
  sideX: -1 | 1,
  trapUnderLeft = false,
): Ribbon24 {
  const apexOuterY = dirY === -1 ? 11.5 : 88.5;
  const wingDx = 24;
  const wingDy = 17.5;
  const thickness = 10.6;
  const len = Math.hypot(wingDx, wingDy);
  const ux = wingDx / len;
  const uy = wingDy / len;

  const apexCut = thickness / ux;
  const apexInnerY = apexOuterY - dirY * apexCut;

  const ox = 50 + sideX * wingDx;
  const oy = apexOuterY - dirY * wingDy;
  const ix = ox - sideX * uy * thickness;
  const iy = oy - dirY * ux * thickness;

  const cap = (4 / 3) * (thickness / 2);
  const tx = sideX * ux;
  const ty = -dirY * uy;

  const capO1x = ox + tx * cap;
  const capO1y = oy + ty * cap;
  const capI1x = ix + tx * cap;
  const capI1y = iy + ty * cap;

  // C1 horizontal tangent at x = 50 -> smooth Apple-grade rounded chevron peak & inner arch!
  const outerC1x = 50 + sideX * 3.8;
  const outerC1y = apexOuterY;
  const outerC2x = lerp(50, ox, 0.66);
  const outerC2y = lerp(apexOuterY, oy, 0.66);

  const innerC1x = 50 + sideX * 2.6;
  const innerC1y = apexInnerY;
  const innerC2x = lerp(50, ix, 0.66);
  const innerC2y = lerp(apexInnerY, iy, 0.66);

  // Interior color trap strictly inside left wing (never protrudes outside outer/inner walls!)
  const seamCtrlX = trapUnderLeft ? 48.6 : 50;

  if (dirY === -1 && sideX === 1) {
    // Piece 0 (Rose): Upper-Right half of `^` (CW)
    return [
      50, apexOuterY,
      outerC1x, outerC1y,
      outerC2x, outerC2y,
      ox, oy,
      capO1x, capO1y,
      capI1x, capI1y,
      ix, iy,
      innerC2x, innerC2y,
      innerC1x, innerC1y,
      50, apexInnerY,
      seamCtrlX, lerp(apexInnerY, apexOuterY, 0.25),
      seamCtrlX, lerp(apexInnerY, apexOuterY, 0.75),
    ];
  }

  if (dirY === 1 && sideX === 1) {
    // Piece 1 (Tangerine): Lower-Right half of `v` (CW)
    return [
      ix, iy,
      capI1x, capI1y,
      capO1x, capO1y,
      ox, oy,
      outerC2x, outerC2y,
      outerC1x, outerC1y,
      50, apexOuterY,
      seamCtrlX, lerp(apexOuterY, apexInnerY, 0.25),
      seamCtrlX, lerp(apexOuterY, apexInnerY, 0.75),
      50, apexInnerY,
      innerC1x, innerC1y,
      innerC2x, innerC2y,
    ];
  }

  if (dirY === 1 && sideX === -1) {
    // Piece 2 (Turquoise): Lower-Left half of `v` (CW, drawn ON TOP of Piece 1)
    return [
      50, apexInnerY,
      50, lerp(apexInnerY, apexOuterY, 0.33),
      50, lerp(apexInnerY, apexOuterY, 0.67),
      50, apexOuterY,
      outerC1x, outerC1y,
      outerC2x, outerC2y,
      ox, oy,
      capO1x, capO1y,
      capI1x, capI1y,
      ix, iy,
      innerC2x, innerC2y,
      innerC1x, innerC1y,
    ];
  }

  // Piece 3 (Coastal Teal): Upper-Left half of `^` (CW, drawn ON TOP of Piece 0)
  return [
    ox, oy,
    outerC2x, outerC2y,
    outerC1x, outerC1y,
    50, apexOuterY,
    50, lerp(apexOuterY, apexInnerY, 0.33),
    50, lerp(apexOuterY, apexInnerY, 0.67),
    50, apexInnerY,
    innerC1x, innerC1y,
    innerC2x, innerC2y,
    ix, iy,
    capI1x, capI1y,
    capO1x, capO1y,
  ];
}

/** Optically concentric Face-ID rounded-square viewfinder corner (`┐ ┘ └ ┌`). */
function makeViewfinderCorner(quadrant: 0 | 1 | 2 | 3): Ribbon24 {
  const outer = 37;
  const legStart = 14;
  const t = 9.6;
  const inner = outer - t;
  const cap = (4 / 3) * (t / 2);

  const local: number[] = [
    legStart, -outer,
    outer - 5.6, -outer,
    outer, -(outer - 5.6),
    outer, -legStart,
    outer, -legStart + cap,
    inner, -legStart + cap,
    inner, -legStart,
    inner, -(inner - 2.2),
    inner - 2.2, -inner,
    legStart, -inner,
    legStart - cap, -inner,
    legStart - cap, -outer,
  ];

  const out = new Array<number>(24);
  for (let i = 0; i < 24; i += 2) {
    const x = local[i];
    const y = local[i + 1];
    let rx = x;
    let ry = y;
    if (quadrant === 1) {
      rx = -y;
      ry = x;
    } else if (quadrant === 2) {
      rx = -x;
      ry = -y;
    } else if (quadrant === 3) {
      rx = y;
      ry = -x;
    }
    out[i] = 50 + rx;
    out[i + 1] = 50 + ry;
  }
  return out;
}

/** Monolithic half pause pillar (`⏸`), with optional interior mid-seam trap (`yFlat`). */
function makeHalfPausePillar(
  xLeft: number,
  xRight: number,
  half: 'top' | 'bottom',
  yFlat = 50,
): Ribbon24 {
  const halfW = (xRight - xLeft) / 2;
  const k = (4 / 3) * halfW;

  if (half === 'top') {
    const yCap = 26;
    return [
      xLeft, yCap,
      xLeft, yCap - k,
      xRight, yCap - k,
      xRight, yCap,
      xRight, lerp(yCap, yFlat, 0.33),
      xRight, lerp(yCap, yFlat, 0.67),
      xRight, yFlat,
      lerp(xRight, xLeft, 0.33), yFlat,
      lerp(xRight, xLeft, 0.67), yFlat,
      xLeft, yFlat,
      xLeft, lerp(yFlat, yCap, 0.33),
      xLeft, lerp(yFlat, yCap, 0.67),
    ];
  }

  const yCap = 74;
  return [
    xLeft, yFlat,
    lerp(xLeft, xRight, 0.33), yFlat,
    lerp(xLeft, xRight, 0.67), yFlat,
    xRight, yFlat,
    xRight, lerp(yFlat, yCap, 0.33),
    xRight, lerp(yFlat, yCap, 0.67),
    xRight, yCap,
    xRight, yCap + k,
    xLeft, yCap + k,
    xLeft, yCap,
    xLeft, lerp(yCap, yFlat, 0.33),
    xLeft, lerp(yCap, yFlat, 0.67),
  ];
}

const ARROW_TIP_X = 26;
const ARROW_TIP_Y = 13;
const SHARP_ARROW_OUTLINE_PATH = 'M26 13 L76 51 L48 54 L28 82 Z';
const SHARP_ARROW_HALO_WIDTH = 5.4;
const SHARP_CLICK_ORIGIN_X = 24.0;
const SHARP_CLICK_ORIGIN_Y = 9.4;

// Exact outer-collinear 4-facet origami arrow
const ARROW_HALO: [Ribbon24, Ribbon24, Ribbon24, Ribbon24] = [
  makeQuadRibbon(26, 13, 53.0, 33.52, 40, 44, 26.72, 37.84),
  makeQuadRibbon(53.0, 33.52, 76, 51, 48, 54, 40, 44),
  makeQuadRibbon(40, 44, 48, 54, 28, 82, 27.36, 59.92),
  makeQuadRibbon(26.72, 37.84, 40, 44, 27.36, 59.92, 27.04, 48.88),
];

// Color-trapped interior facets (all 4 outer boundaries stay 100.000% identical!)
const ARROW_FILL: [Ribbon24, Ribbon24, Ribbon24, Ribbon24] = [
  // Piece 0 (Rose, drawn 1st): trap edge 1 under Piece 1 (+0.8, +0.9) and edge 2 under Piece 3 (-0.5, +1.0)
  trapEdge(trapEdge(ARROW_HALO[0], 1, 0.8, 0.9), 2, -0.5, 1.0),
  // Piece 1 (Tangerine, drawn 2nd): trap edge 2 under Piece 2 (-0.8, +0.8)
  trapEdge(ARROW_HALO[1], 2, -0.8, 0.8),
  // Piece 2 (Turquoise, drawn 3rd): trap edge 3 under Piece 3 (-0.9, -0.5)
  trapEdge(ARROW_HALO[2], 3, -0.9, -0.5),
  // Piece 3 (Teal, drawn LAST / ON TOP): 100% exact mathematical boundaries!
  ARROW_HALO[3],
];

// Minimal concentric reticle dot pose for Variant C (expands seamlessly into the 4-color wait ring!)
const DOT_POSE: CursorPose = {
  haloRibbons: [
    makeArcRibbon(-90, 0, 22.5, 9.5),
    makeArcRibbon(0, 90, 22.5, 9.5),
    makeArcRibbon(90, 180, 22.5, 9.5),
    makeArcRibbon(180, 270, 22.5, 9.5),
  ],
  fillRibbons: [
    makeArcRibbon(-91.8, 1.8, 22.5, 9.5),
    makeArcRibbon(0, 91.8, 22.5, 9.5),
    makeArcRibbon(90, 181.8, 22.5, 9.5),
    makeArcRibbon(180, 270, 22.5, 9.5),
  ],
  haloWidth: 6.4,
  ringDiscR: 25.7,
  spinSpeed: 0,
};

const CLICK_SPARK_ANGLES_RAD = [-40, -92, -144, 164].map((deg) => (deg * Math.PI) / 180);
const DOT_SPARK_ANGLES_RAD = [-45, 45, 135, -135].map((deg) => (deg * Math.PI) / 180);

function resolvePoseForVariant(
  state: ChromaticRingState,
  variant: ChromaticCursorVariant,
): CursorPose {
  if (variant === 'minimal-dot' && (state === 'pointer' || state === 'click')) {
    return DOT_POSE;
  }
  const base = POSES[state];
  if (variant === 'full-chroma-blunt') {
    return base;
  }
  // Refined precision optical halo weight across non-blunt variants
  if (state === 'pointer' || state === 'click') {
    return { ...base, haloWidth: SHARP_ARROW_HALO_WIDTH };
  }
  if (state === 'drag') {
    return { ...base, haloWidth: 6.4 };
  }
  if (state === 'inspect' || state === 'scroll' || state === 'type' || state === 'takeover') {
    return { ...base, haloWidth: 7.8 };
  }
  return base;
}

function resolveVariantFillColors(
  variant: ChromaticCursorVariant,
  state: ChromaticRingState,
  paletteColors: readonly [string, string, string, string],
): readonly [string, string, string, string] {
  if (
    variant === 'full-chroma-blunt' ||
    variant === 'full-chroma-sharp' ||
    state === 'wait' ||
    state === 'inspect'
  ) {
    return paletteColors;
  }
  if (variant === 'saltlake-teal' || variant === 'minimal-dot') {
    const mono = state === 'takeover' ? 'oklch(0.65 0.175 14)' : 'oklch(0.55 0.132 212)';
    return [mono, mono, mono, mono];
  }
  if (variant === 'saltlake-rose') {
    const mono = 'oklch(0.63 0.195 14)';
    return [mono, mono, mono, mono];
  }
  // slate-precision: ultra-restrained Deep Ocean Slate with warm amber-rose takeover cue
  const mono = state === 'takeover' ? 'oklch(0.71 0.175 48)' : 'oklch(0.28 0.044 232)';
  return [mono, mono, mono, mono];
}

function buildPose(state: ChromaticRingState): CursorPose {
  switch (state) {
    case 'pointer':
      return {
        haloRibbons: ARROW_HALO,
        fillRibbons: ARROW_FILL,
        haloWidth: 10.0,
        ringDiscR: 0,
        spinSpeed: 0,
      };

    case 'click':
      return {
        haloRibbons: ARROW_HALO,
        fillRibbons: ARROW_FILL,
        haloWidth: 10.0,
        ringDiscR: 0,
        spinSpeed: 0,
      };

    case 'wait':
      return {
        haloRibbons: [
          makeArcRibbon(-90, 0, 36.5, 15.0),
          makeArcRibbon(0, 90, 36.5, 15.0),
          makeArcRibbon(90, 180, 36.5, 15.0),
          makeArcRibbon(180, 270, 36.5, 15.0),
        ],
        // Exact 1.6° angular interior trapping (zero outer/inner step, zero radial AA crack!)
        fillRibbons: [
          makeArcRibbon(-91.6, 1.6, 36.5, 15.0),
          makeArcRibbon(0, 91.6, 36.5, 15.0),
          makeArcRibbon(90, 181.6, 36.5, 15.0),
          makeArcRibbon(180, 270, 36.5, 15.0),
        ],
        haloWidth: 14.5,
        ringDiscR: 43.75,
        spinSpeed: 310,
      };

    case 'inspect': {
      const corners: [Ribbon24, Ribbon24, Ribbon24, Ribbon24] = [
        makeViewfinderCorner(0),
        makeViewfinderCorner(1),
        makeViewfinderCorner(2),
        makeViewfinderCorner(3),
      ];
      return {
        haloRibbons: corners,
        fillRibbons: corners,
        haloWidth: 10.4,
        ringDiscR: 0,
        spinSpeed: 0,
      };
    }

    case 'type':
      // Crisp integer-aligned modernist I-beam with invisible interior T-joint trapping
      return {
        haloRibbons: [
          makeFlatSerifBar(34, 66, 13, 21),
          makeQuadRibbon(46, 21, 54, 21, 54, 50, 46, 50),
          makeFlatSerifBar(34, 66, 79, 87),
          makeQuadRibbon(46, 50, 54, 50, 54, 79, 46, 79),
        ],
        fillRibbons: [
          makeFlatSerifBar(34, 66, 13, 21),
          makeQuadRibbon(46, 20.6, 54, 20.6, 54, 50.8, 46, 50.8),
          makeFlatSerifBar(34, 66, 79, 87),
          makeQuadRibbon(46, 50, 54, 50, 54, 79.4, 46, 79.4),
        ],
        haloWidth: 11.2,
        ringDiscR: 0,
        spinSpeed: 0,
      };

    case 'drag': {
      const arrows: [Ribbon24, Ribbon24, Ribbon24, Ribbon24] = [
        makeQuadRibbon(50, 9, 62.5, 28.5, 50, 24.5, 37.5, 28.5),
        makeQuadRibbon(91, 50, 71.5, 62.5, 75.5, 50, 71.5, 37.5),
        makeQuadRibbon(50, 91, 37.5, 71.5, 50, 75.5, 62.5, 71.5),
        makeQuadRibbon(9, 50, 28.5, 37.5, 24.5, 50, 28.5, 62.5),
      ];
      return {
        haloRibbons: arrows,
        fillRibbons: arrows,
        haloWidth: 10.0,
        ringDiscR: 0,
        spinSpeed: 0,
      };
    }

    case 'scroll':
      return {
        haloRibbons: [
          makeSmoothChevronHalf(-1, 1, false),
          makeSmoothChevronHalf(1, 1, false),
          makeSmoothChevronHalf(1, -1, false),
          makeSmoothChevronHalf(-1, -1, false),
        ],
        // Exact interior trapping on Pieces 0 & 1 beneath Pieces 3 & 2: zero apex step, zero seam crack!
        fillRibbons: [
          makeSmoothChevronHalf(-1, 1, true),
          makeSmoothChevronHalf(1, 1, true),
          makeSmoothChevronHalf(1, -1, false),
          makeSmoothChevronHalf(-1, -1, false),
        ],
        haloWidth: 10.4,
        ringDiscR: 0,
        spinSpeed: 0,
      };

    case 'takeover':
      return {
        haloRibbons: [
          makeHalfPausePillar(61, 77, 'top', 50),
          makeHalfPausePillar(61, 77, 'bottom', 50),
          makeHalfPausePillar(23, 39, 'bottom', 50),
          makeHalfPausePillar(23, 39, 'top', 50),
        ],
        // Exact interior mid-seam trap: 0 under 1, 2 under 3
        fillRibbons: [
          makeHalfPausePillar(61, 77, 'top', 50.8),
          makeHalfPausePillar(61, 77, 'bottom', 50),
          makeHalfPausePillar(23, 39, 'bottom', 49.2),
          makeHalfPausePillar(23, 39, 'top', 50),
        ],
        haloWidth: 10.8,
        ringDiscR: 0,
        spinSpeed: 0,
      };
  }
}

const POSES: Record<ChromaticRingState, CursorPose> = {
  pointer: buildPose('pointer'),
  click: buildPose('click'),
  wait: buildPose('wait'),
  inspect: buildPose('inspect'),
  type: buildPose('type'),
  drag: buildPose('drag'),
  scroll: buildPose('scroll'),
  takeover: buildPose('takeover'),
};

/**
 * Flattened 194-float vector:
 *   [0..95]    = 4x24 haloRibbons (exact mathematical die-cut outline)
 *   [96..191]  = 4x24 fillRibbons (exact interior-trapped zero-gap fills)
 *   [192]      = haloWidth
 *   [193]      = ringDiscR
 */
function flattenPose(p: CursorPose): number[] {
  return [
    ...p.haloRibbons[0],
    ...p.haloRibbons[1],
    ...p.haloRibbons[2],
    ...p.haloRibbons[3],
    ...p.fillRibbons[0],
    ...p.fillRibbons[1],
    ...p.fillRibbons[2],
    ...p.fillRibbons[3],
    p.haloWidth,
    p.ringDiscR,
  ];
}

function ribbonToPath(v: number[], offset: number): string {
  const f = (idx: number) => v[offset + idx].toFixed(2);
  return (
    `M${f(0)} ${f(1)}` +
    `C${f(2)} ${f(3)} ${f(4)} ${f(5)} ${f(6)} ${f(7)}` +
    `C${f(8)} ${f(9)} ${f(10)} ${f(11)} ${f(12)} ${f(13)}` +
    `C${f(14)} ${f(15)} ${f(16)} ${f(17)} ${f(18)} ${f(19)}` +
    `C${f(20)} ${f(21)} ${f(22)} ${f(23)} ${f(0)} ${f(1)}Z`
  );
}

const ARROW_FLAT_REF = flattenPose(POSES.pointer);

const AMBIENT_MOTION_STATES: ReadonlySet<ChromaticRingState> = new Set([
  'scroll',
  'click',
  'inspect',
  'type',
  'takeover',
]);

export function shouldContinueGlyphAnimation(params: {
  morphSettled: boolean;
  spinSettled: boolean;
  spinSpeed: number;
  state: ChromaticRingState;
}): boolean {
  return (
    !params.morphSettled ||
    !params.spinSettled ||
    params.spinSpeed > 0.1 ||
    AMBIENT_MOTION_STATES.has(params.state)
  );
}

/**
 * Real 60-120fps Spring-Physics Morphing 8-State AI Agent Cursor Primitive.
 * Dual halo/trapped-fill topology delivers 0-overhang, 0-gap, subpixel-sharp vector craft.
 */
export function ChromaticRingGlyph({
  state,
  palette = 'saltlake',
  variant = 'saltlake-teal',
  size = 44,
  slowMo = false,
  burstSeq = 0,
}: {
  state: ChromaticRingState;
  palette?: ChromaticPaletteId;
  variant?: ChromaticCursorVariant;
  size?: number;
  slowMo?: boolean;
  burstSeq?: number;
}) {
  const paletteDef = CHROMA_PALETTES[palette];
  const sparkColors = paletteDef.colors;
  const fillColors = resolveVariantFillColors(variant, state, paletteDef.colors);
  const haloColor = paletteDef.halo;
  const initialPose = resolvePoseForVariant(state, variant);
  const targetRef = useRef<number[]>(flattenPose(initialPose));
  const spinSpeedRef = useRef<number>(initialPose.spinSpeed);
  const stateRef = useRef<ChromaticRingState>(state);
  const variantRef = useRef<ChromaticCursorVariant>(variant);
  const slowMoRef = useRef<boolean>(slowMo);

  const curRef = useRef<number[]>([...targetRef.current]);
  const velRef = useRef<number[]>(new Array(targetRef.current.length).fill(0));
  const spinAngleRef = useRef<number>(0);
  const spinVelRef = useRef<number>(initialPose.spinSpeed);
  const phaseRef = useRef<number>(0);
  const wakeLoopRef = useRef<((markGeometryDirty?: boolean) => void) | null>(null);

  const spinGroupRef = useRef<SVGGElement | null>(null);
  const ringDiscRef = useRef<SVGCircleElement | null>(null);
  const sharpArrowHaloRef = useRef<SVGPathElement | null>(null);
  const haloPathRefs = useRef<(SVGPathElement | null)[]>([null, null, null, null]);
  const fillPathRefs = useRef<(SVGPathElement | null)[]>([null, null, null, null]);
  const clickRingRef = useRef<SVGCircleElement | null>(null);
  const sparkHaloRefs = useRef<(SVGLineElement | null)[]>([null, null, null, null]);
  const sparkCoreRefs = useRef<(SVGLineElement | null)[]>([null, null, null, null]);

  useEffect(() => {
    const nextPose = resolvePoseForVariant(state, variant);
    targetRef.current = flattenPose(nextPose);
    spinSpeedRef.current = nextPose.spinSpeed;
    stateRef.current = state;
    variantRef.current = variant;
    if (state === 'click') {
      phaseRef.current = 0;
    }
    wakeLoopRef.current?.(true);
  }, [state, variant, burstSeq]);

  useEffect(() => {
    slowMoRef.current = slowMo;
  }, [slowMo]);

  useEffect(() => {
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;
    let lastTs = performance.now();
    let geometryDirty = false;
    let burstVisible = false;

    const isDocumentHidden = () => typeof document !== 'undefined' && Boolean(document.hidden);

    const applyClickBurst = (isClick: boolean, u: number) => {
      if (!isClick) {
        if (!burstVisible) {
          return;
        }
        const ringEl = clickRingRef.current;
        if (ringEl) ringEl.setAttribute('opacity', '0');
        for (let i = 0; i < 4; i += 1) {
          sparkHaloRefs.current[i]?.setAttribute('opacity', '0');
          sparkCoreRefs.current[i]?.setAttribute('opacity', '0');
        }
        burstVisible = false;
        return;
      }

      burstVisible = true;
      const ringEl = clickRingRef.current;
      const activeVariant = variantRef.current;
      const isDot = activeVariant === 'minimal-dot';
      const isSharp = activeVariant !== 'full-chroma-blunt' && !isDot;
      const originX = isDot ? 50 : isSharp ? SHARP_CLICK_ORIGIN_X : ARROW_TIP_X;
      const originY = isDot ? 50 : isSharp ? SHARP_CLICK_ORIGIN_Y : ARROW_TIP_Y;
      const sparkAngles = isDot ? DOT_SPARK_ANGLES_RAD : CLICK_SPARK_ANGLES_RAD;

      if (ringEl) {
        ringEl.setAttribute('cx', originX.toFixed(1));
        ringEl.setAttribute('cy', originY.toFixed(1));
        if (u >= 0.08 && u <= 0.50) {
          const q = (u - 0.08) / 0.42;
          const rStart = isDot ? 22 : 3.5;
          const rSpan = isDot ? 21 : 16.5;
          const r = rStart + rSpan * (1 - Math.pow(1 - q, 2.6));
          const sw = Math.max(0.4, (isSharp || isDot ? 3.2 : 4.4) * Math.pow(1 - q, 1.35));
          ringEl.setAttribute('r', r.toFixed(2));
          ringEl.setAttribute('stroke-width', sw.toFixed(2));
          ringEl.setAttribute('opacity', q < 0.85 ? '0.94' : (((1 - q) / 0.15) * 0.94).toFixed(2));
        } else {
          ringEl.setAttribute('opacity', '0');
        }
      }

      for (let i = 0; i < 4; i += 1) {
        const hLine = sparkHaloRefs.current[i];
        const cLine = sparkCoreRefs.current[i];
        if (!hLine || !cLine) continue;

        if (u >= 0.09 && u <= 0.56) {
          const p = (u - 0.09) / 0.47;
          const rBase = isDot ? 27 : 7.5;
          const rTravel = isDot ? 15 : 15.5;
          const rHead = rBase + rTravel * (1 - Math.pow(1 - p, 3));
          const tailP = Math.max(0, (p - 0.22) / 0.78);
          const rTail = rBase + rTravel * (1 - Math.pow(1 - tailP, 2.2));
          if (rHead - rTail > 0.6) {
            const ang = sparkAngles[i];
            const ca = Math.cos(ang);
            const sa = Math.sin(ang);
            const x1 = (originX + rTail * ca).toFixed(2);
            const y1 = (originY + rTail * sa).toFixed(2);
            const x2 = (originX + rHead * ca).toFixed(2);
            const y2 = (originY + rHead * sa).toFixed(2);
            const coreW = Math.max(1.0, (isSharp || isDot ? 2.8 : 4.0) * (1 - p * 0.55));
            const haloW = coreW + (isSharp || isDot ? 2.6 : 3.8);

            hLine.setAttribute('x1', x1);
            hLine.setAttribute('y1', y1);
            hLine.setAttribute('x2', x2);
            hLine.setAttribute('y2', y2);
            hLine.setAttribute('stroke-width', haloW.toFixed(2));
            hLine.setAttribute('opacity', '1');

            cLine.setAttribute('x1', x1);
            cLine.setAttribute('y1', y1);
            cLine.setAttribute('x2', x2);
            cLine.setAttribute('y2', y2);
            cLine.setAttribute('stroke-width', coreW.toFixed(2));
            cLine.setAttribute('opacity', '1');
          } else {
            hLine.setAttribute('opacity', '0');
            cLine.setAttribute('opacity', '0');
          }
        } else {
          hLine.setAttribute('opacity', '0');
          cLine.setAttribute('opacity', '0');
        }
      }
    };

    const applyToDom = (
      v: number[],
      angle: number,
      offsetY: number,
      scale: number,
      pivotX: number,
      pivotY: number,
      updateGeometry: boolean,
    ) => {
      const grp = spinGroupRef.current;
      if (grp) {
        if (Math.abs(angle) < 0.01 && Math.abs(offsetY) < 0.01 && Math.abs(scale - 1) < 0.0002) {
          if (grp.hasAttribute('transform')) {
            grp.removeAttribute('transform');
          }
        } else {
          grp.setAttribute(
            'transform',
            `translate(${pivotX} ${(pivotY + offsetY).toFixed(2)}) scale(${scale.toFixed(4)}) rotate(${angle.toFixed(2)}) translate(${-pivotX} ${-pivotY})`,
          );
        }
      }

      if (!updateGeometry) {
        return;
      }

      const haloW = Math.max(4, v[192]);
      const ringDiscR = Math.max(0, v[193]);
      const activeVariant = variantRef.current;
      const activeSt = stateRef.current;
      const isSharpArrowVariant =
        activeVariant !== 'full-chroma-blunt' && activeVariant !== 'minimal-dot';

      const disc = ringDiscRef.current;
      if (disc) {
        disc.setAttribute('r', ringDiscR.toFixed(2));
        disc.setAttribute('opacity', ringDiscR > 1 ? '1' : '0');
      }

      // Compute proximity to pointer arrow so sharp variants swap cleanly to a single
      // miter-joined 4-vertex polygon halo (razor-sharp tip apex, 0 interior seam bumps).
      let useSharpPolygonHalo = false;
      if (isSharpArrowVariant && (activeSt === 'pointer' || activeSt === 'click')) {
        let maxDiff = 0;
        for (let idx = 0; idx < 96; idx += 2) {
          const d = Math.abs(v[idx] - ARROW_FLAT_REF[idx]);
          if (d > maxDiff) maxDiff = d;
        }
        useSharpPolygonHalo = maxDiff < 1.8;
      }

      const sharpHaloEl = sharpArrowHaloRef.current;
      if (sharpHaloEl) {
        sharpHaloEl.setAttribute('opacity', useSharpPolygonHalo ? '1' : '0');
      }

      const pieceJoin =
        activeVariant !== 'full-chroma-blunt' && activeSt === 'drag' ? 'miter' : 'round';
      for (let i = 0; i < 4; i += 1) {
        const hEl = haloPathRefs.current[i];
        if (hEl) {
          hEl.setAttribute('d', ribbonToPath(v, i * 24));
          hEl.setAttribute('stroke-width', haloW.toFixed(2));
          hEl.setAttribute('stroke-linejoin', pieceJoin);
          hEl.setAttribute('opacity', useSharpPolygonHalo ? '0' : '1');
        }
        const fEl = fillPathRefs.current[i];
        if (fEl) {
          fEl.setAttribute('d', ribbonToPath(v, 96 + i * 24));
        }
      }
    };

    if (reducedMotion) {
      const applyReducedPose = () => {
        curRef.current = [...targetRef.current];
        velRef.current.fill(0);
        spinAngleRef.current = 0;
        spinVelRef.current = 0;
        geometryDirty = false;
        applyToDom(targetRef.current, 0, 0, 1, 50, 50, true);
        applyClickBurst(stateRef.current === 'click', 0.24);
      };
      wakeLoopRef.current = applyReducedPose;
      applyReducedPose();
      return () => {
        wakeLoopRef.current = null;
      };
    }

    const needsAnimation = () => {
      if (geometryDirty) {
        return true;
      }
      const cur = curRef.current;
      const vel = velRef.current;
      const tgt = targetRef.current;
      let morphSettled = true;
      for (let i = 0; i < cur.length; i += 1) {
        if (Math.abs(tgt[i] - cur[i]) >= 0.004 || Math.abs(vel[i]) >= 0.02) {
          morphSettled = false;
          break;
        }
      }
      let spinSettled = true;
      if (spinSpeedRef.current > 0.1) {
        spinSettled = false;
      } else {
        let wrapped = ((spinAngleRef.current % 360) + 360) % 360;
        if (wrapped > 180) wrapped -= 360;
        if (Math.abs(wrapped) >= 0.02 || Math.abs(spinVelRef.current) >= 0.05) {
          spinSettled = false;
        }
      }
      return shouldContinueGlyphAnimation({
        morphSettled,
        spinSettled,
        spinSpeed: spinSpeedRef.current,
        state: stateRef.current,
      });
    };

    const tick = (now: number) => {
      if (isDocumentHidden()) {
        rafId = 0;
        return;
      }

      const rawDt = Math.min(0.032, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const dt = slowMoRef.current ? rawDt * 0.36 : rawDt;
      phaseRef.current += dt;

      const cur = curRef.current;
      const vel = velRef.current;
      const tgt = targetRef.current;

      const stiffness = 220;
      const damping = 21.5;

      let morphSettled = true;
      let morphChanged = false;
      for (let i = 0; i < cur.length; i += 1) {
        const diff = tgt[i] - cur[i];
        if (Math.abs(diff) < 0.004 && Math.abs(vel[i]) < 0.02) {
          if (cur[i] !== tgt[i] || vel[i] !== 0) {
            cur[i] = tgt[i];
            vel[i] = 0;
            morphChanged = true;
          }
        } else {
          morphSettled = false;
          morphChanged = true;
          const force = diff * stiffness;
          vel[i] = (vel[i] + force * dt) * Math.exp(-damping * dt);
          cur[i] += vel[i] * dt;
        }
      }

      const targetSpin = spinSpeedRef.current;
      let spinSettled = true;
      if (targetSpin > 0.1) {
        spinSettled = false;
        spinVelRef.current += (targetSpin - spinVelRef.current) * Math.min(1, dt * 8);
        spinAngleRef.current = (spinAngleRef.current + spinVelRef.current * dt) % 360;
      } else {
        let wrapped = ((spinAngleRef.current % 360) + 360) % 360;
        if (wrapped > 180) wrapped -= 360;
        if (Math.abs(wrapped) < 0.02 && Math.abs(spinVelRef.current) < 0.05) {
          spinAngleRef.current = 0;
          spinVelRef.current = 0;
        } else {
          spinSettled = false;
          const returnForce = -wrapped * 165;
          spinVelRef.current = (spinVelRef.current + returnForce * dt) * Math.exp(-19 * dt);
          spinAngleRef.current = wrapped + spinVelRef.current * dt;
        }
      }

      const st = stateRef.current;
      let offsetY = 0;
      let scale = 1;
      let pivotX = 50;
      let pivotY = 50;
      let clickU = 0;

      if (st === 'scroll') {
        offsetY = Math.sin(phaseRef.current * 4.8) * 2.6;
      } else if (st === 'click') {
        const isDot = variantRef.current === 'minimal-dot';
        pivotX = isDot ? 50 : ARROW_TIP_X;
        pivotY = isDot ? 50 : ARROW_TIP_Y;
        clickU = (phaseRef.current % 1.2) / 1.2;
        if (clickU < 0.13) {
          const t = clickU / 0.13;
          scale = 1 - 0.14 * Math.sin(t * (Math.PI / 2));
        } else if (clickU < 0.44) {
          const t = (clickU - 0.13) / 0.31;
          scale = 0.86 + 0.14 * (1 - Math.exp(-6.5 * t) * Math.cos(7.2 * t));
        } else {
          scale = 1;
        }
      } else if (st === 'inspect') {
        scale = 1 + Math.sin(phaseRef.current * 3.6) * 0.04;
      } else if (st === 'type') {
        scale = 1 + Math.sin(phaseRef.current * 4.0) * 0.02;
      } else if (st === 'takeover') {
        scale = 1 + Math.sin(phaseRef.current * 2.4) * 0.025;
      }

      const updateGeometry = geometryDirty || morphChanged;
      applyToDom(cur, spinAngleRef.current, offsetY, scale, pivotX, pivotY, updateGeometry);
      geometryDirty = false;
      applyClickBurst(st === 'click', clickU);

      if (
        !isDocumentHidden() &&
        shouldContinueGlyphAnimation({
          morphSettled,
          spinSettled,
          spinSpeed: spinSpeedRef.current,
          state: st,
        })
      ) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    const wakeLoop = (markGeometryDirty = false) => {
      if (markGeometryDirty) {
        geometryDirty = true;
      }
      if (isDocumentHidden()) {
        return;
      }
      if (rafId === 0 && needsAnimation()) {
        lastTs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    wakeLoopRef.current = wakeLoop;

    const handleVisibilityChange = () => {
      if (isDocumentHidden()) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        lastTs = performance.now();
        wakeLoop(false);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    wakeLoop(false);

    return () => {
      wakeLoopRef.current = null;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
  }, []);

  const initial = flattenPose(initialPose);
  const initialSharpArrow =
    variant !== 'full-chroma-blunt' &&
    variant !== 'minimal-dot' &&
    (state === 'pointer' || state === 'click');

  return (
    <span
      className="hi0-cring"
      style={{ width: `${size}px`, height: `${size}px` }}
      aria-hidden="true"
    >
      <svg
        className="hi0-cring__svg"
        width={size}
        height={size}
        viewBox="0 0 100 100"
        shapeRendering="geometricPrecision"
        fill="none"
      >
        <circle
          ref={clickRingRef}
          cx={ARROW_TIP_X}
          cy={ARROW_TIP_Y}
          r="6"
          stroke={haloColor}
          strokeWidth="3.5"
          opacity="0"
        />
        {[0, 1, 2, 3].map((idx) => (
          <line
            key={`sh-${idx}`}
            ref={(el) => {
              sparkHaloRefs.current[idx] = el;
            }}
            x1={ARROW_TIP_X}
            y1={ARROW_TIP_Y}
            x2={ARROW_TIP_X}
            y2={ARROW_TIP_Y}
            stroke={haloColor}
            strokeWidth="7"
            strokeLinecap="round"
            opacity="0"
          />
        ))}
        {[0, 1, 2, 3].map((idx) => (
          <line
            key={`sc-${idx}`}
            ref={(el) => {
              sparkCoreRefs.current[idx] = el;
            }}
            x1={ARROW_TIP_X}
            y1={ARROW_TIP_Y}
            x2={ARROW_TIP_X}
            y2={ARROW_TIP_Y}
            stroke={sparkColors[idx]}
            strokeWidth="3.5"
            strokeLinecap="round"
            opacity="0"
          />
        ))}

        <g ref={spinGroupRef}>
          <circle
            ref={ringDiscRef}
            cx="50"
            cy="50"
            r={initial[193]}
            fill={haloColor}
            opacity={initial[193] > 1 ? 1 : 0}
          />

          {/* Razor-sharp single-polygon miter halo for precision pointer & click states */}
          <path
            ref={sharpArrowHaloRef}
            d={SHARP_ARROW_OUTLINE_PATH}
            fill={haloColor}
            stroke={haloColor}
            strokeWidth={SHARP_ARROW_HALO_WIDTH}
            strokeLinejoin="miter"
            strokeMiterlimit={4}
            opacity={initialSharpArrow ? 1 : 0}
          />

          {/* Exact mathematical white die-cut outline for morphing & non-arrow poses */}
          {[0, 1, 2, 3].map((idx) => (
            <path
              key={`h-${idx}`}
              ref={(el) => {
                haloPathRefs.current[idx] = el;
              }}
              d={ribbonToPath(initial, idx * 24)}
              fill={haloColor}
              stroke={haloColor}
              strokeWidth={initial[192]}
              strokeLinejoin={variant !== 'full-chroma-blunt' && state === 'drag' ? 'miter' : 'round'}
              strokeMiterlimit={4}
              strokeLinecap="round"
              opacity={initialSharpArrow ? 0 : 1}
            />
          ))}

          {/* Pure zero-stroke color-trapped fills (ZERO overhang, ZERO apex step, ZERO AA seam crack!) */}
          {[0, 1, 2, 3].map((idx) => (
            <path
              key={`f-${idx}`}
              ref={(el) => {
                fillPathRefs.current[idx] = el;
              }}
              className="hi0-cring__fill"
              d={ribbonToPath(initial, 96 + idx * 24)}
              fill={fillColors[idx]}
            />
          ))}
        </g>
      </svg>
    </span>
  );
}
