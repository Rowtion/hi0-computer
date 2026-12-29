import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ArrowLeft, Moon, Pause, Play, RotateCcw, Sun } from 'lucide-react';
import type { LiveActivityHighlight } from '../types/activity';
import { Button, ChromeButton, Switch } from '../ui';
import { AgentPointerOverlay, loadAgentCursorMorphModule } from './AgentPointerOverlay';
void loadAgentCursorMorphModule();
import {
  isNonSpatialTaskIntent,
  resolveCursorTaskIntent,
  type AgentCursorMorphMode,
  type AgentCursorStyleFamily,
  type AgentCursorTaskIntent,
} from './agent-cursor-morph';
import './agent-cursor-lab.css';

type PillMaterialId = 'matte-frosted' | 'vivid-solid' | 'soft-card' | 'minimal-verb';
type VividPaletteId = 'cobalt' | 'amber' | 'cyan' | 'violet' | 'emerald' | 'coral';
type StageBackdropId = 'light-game' | 'dark-app' | 'grid-ruler';
type LabStateId =
  | AgentCursorTaskIntent
  | 'edge-right'
  | 'edge-bottom'
  | 'edge-corner';
type SummaryModeId = 'contextual' | 'none' | 'long';

const LOGICAL_WIN = { x: 0, y: 0, width: 1280, height: 800 } as const;

interface VividPaletteSpec {
  id: VividPaletteId;
  name: string;
  agentLabel: string;
  primaryVar: string;
  secondaryVar: string;
}

const VIVID_PALETTES: readonly VividPaletteSpec[] = [
  {
    id: 'cobalt',
    name: '电光钴青',
    agentLabel: 'Hi0',
    primaryVar: 'var(--lab-vivid-cobalt)',
    secondaryVar: 'var(--lab-vivid-cobalt-hi)',
  },
  {
    id: 'amber',
    name: 'Bibata 琥珀橙',
    agentLabel: 'Hi0',
    primaryVar: 'var(--lab-vivid-amber)',
    secondaryVar: 'var(--lab-vivid-amber-hi)',
  },
  {
    id: 'cyan',
    name: '冰川电青',
    agentLabel: 'Hi0',
    primaryVar: 'var(--lab-vivid-cyan)',
    secondaryVar: 'var(--lab-vivid-cyan-hi)',
  },
  {
    id: 'violet',
    name: '霓虹莓紫',
    agentLabel: 'Hi0',
    primaryVar: 'var(--lab-vivid-violet)',
    secondaryVar: 'var(--lab-vivid-violet-hi)',
  },
  {
    id: 'emerald',
    name: '翡翠薄荷',
    agentLabel: 'Codex',
    primaryVar: 'var(--lab-vivid-emerald)',
    secondaryVar: 'var(--lab-vivid-emerald-hi)',
  },
  {
    id: 'coral',
    name: '珊瑚绯红',
    agentLabel: 'Claude',
    primaryVar: 'var(--lab-vivid-coral)',
    secondaryVar: 'var(--lab-vivid-coral-hi)',
  },
];

interface StyleFamilySpec {
  id: AgentCursorStyleFamily;
  title: string;
  origin: string;
  desc: string;
  signaturePalette: VividPaletteId;
}

const STYLE_FAMILY_SPECS: readonly StyleFamilySpec[] = [
  {
    id: 'volantes-aero',
    title: 'Volantes 疾风燕尾',
    origin: 'Linux Volantes · SkyDive',
    desc: '内凹弯月燕尾 + 上翼斜切高光面，高速跟手速度感极强',
    signaturePalette: 'cobalt',
  },
  {
    id: 'bibata-drop',
    title: 'Bibata 饱满水滴',
    origin: 'Bibata Modern Amber',
    desc: 'G2 连续圆润无尾水滴，鲜亮饱满、全场景零撞色',
    signaturePalette: 'amber',
  },
  {
    id: 'hi0-spirit',
    title: 'Hi0 灵眸流光',
    origin: 'Antigravity 蓝光 · Spirit Orb',
    desc: '呼应底部灵球基因：曜黑核心 + 电光钴青流光壳 + 灵眸双点',
    signaturePalette: 'cobalt',
  },
  {
    id: 'googledot-geo',
    title: 'GoogleDot 几何圆点',
    origin: 'ful1e5 GoogleDot · Gemini',
    desc: '利落无尾几何箭簇 + 尾槽独立悬浮鲜亮圆点卫星',
    signaturePalette: 'cyan',
  },
  {
    id: 'future-cyber',
    title: 'Future 机甲光刃',
    origin: 'Linux Future · VisionOS HUD',
    desc: '镂空 V 形战术光刃 + 中央悬浮发光菱形能量核',
    signaturePalette: 'violet',
  },
  {
    id: 'catppuccin-kite',
    title: 'Catppuccin 折纸糖果',
    origin: 'Catppuccin · Claude 暖桃',
    desc: '双色立体折纸风筝翼，糖果明暗切面、温柔却一眼跳脱',
    signaturePalette: 'coral',
  },
];

interface PillMaterialSpec {
  id: PillMaterialId;
  label: string;
  desc: string;
}

const PILL_MATERIALS: readonly PillMaterialSpec[] = [
  {
    id: 'matte-frosted',
    label: '冷静磨砂签（推荐）',
    desc: '鲜艳的剑 + 冷静的鞘：彩色风格指针配 Hi0 同源暗/浅磨砂胶囊',
  },
  {
    id: 'vivid-solid',
    label: '同色鲜亮签',
    desc: '经典 Figma / Antigravity 鲜明实色胶囊，强视觉冲击',
  },
  {
    id: 'soft-card',
    label: '协作轻卡签',
    desc: '轻投影卡片胶囊 + 彩色细描边，通透轻盈',
  },
  {
    id: 'minimal-verb',
    label: '极简短动词',
    desc: '隐藏名称仅留短动词，适合 2048 等高频操作界面',
  },
];

interface MorphRoutePreset {
  id: AgentCursorMorphMode;
  shortLabel: string;
  desc: string;
}

const MORPH_ROUTE_PRESETS: readonly MorphRoutePreset[] = [
  {
    id: 'hybrid',
    shortLabel: '路线 3 · 混合态（推荐）',
    desc: '物理手势变形，后台态收起箭头化作悬浮胶囊',
  },
  {
    id: 'os-morph',
    shortLabel: '路线 1 · 全 9 态变形',
    desc: '9 种任务态均由指针本体直接变形',
  },
  {
    id: 'anchor-badge',
    shortLabel: '路线 2 · 主针 + 态徽标',
    desc: '保留风格化主指针，右下角挂动态小徽标',
  },
  {
    id: 'static',
    shortLabel: '旧基线 · 单一蓝三角',
    desc: '当前线上旧版静态三角（供对照）',
  },
];

interface SummaryPreset {
  id: SummaryModeId;
  label: string;
}

const SUMMARY_PRESETS: readonly SummaryPreset[] = [
  { id: 'contextual', label: '按任务自动文案' },
  { id: 'none', label: '无文案（仅名称）' },
  { id: 'long', label: '超长截断测试' },
];

const LONG_SUMMARY_TEXT = '正在分析 2021–2026 全球大模型推理成本下降曲线并生成图表';

const DURATION_PRESETS = [240, 480, 900, 1500] as const;

interface StateSpec {
  id: LabStateId;
  group: 'spatial' | 'background' | 'edge';
  label: string;
  code: string;
  defaultSummary: string;
  build: (opts: {
    seq: number;
    palette: VividPaletteSpec;
    summary: string | undefined;
    durationMs: number;
  }) => LiveActivityHighlight;
}

const TASK_STATE_SPECS: readonly StateSpec[] = [
  {
    id: 'move',
    group: 'spatial',
    label: '定位移动',
    code: 'kind: move',
    defaultSummary: '移动到棋盘区',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-move-${seq}`,
      kind: 'move',
      tool: 'ui_pointer',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 470,
      y: 350,
      width: 0,
      height: 0,
      to: { x: 470, y: 350 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'click',
    group: 'spatial',
    label: '点击聚焦',
    code: 'ui_act · click',
    defaultSummary: '点击 New Game',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-click-${seq}`,
      kind: 'element',
      tool: 'ui_act',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 1094,
      y: 36,
      width: 146,
      height: 52,
      to: { x: 1167, y: 62 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'drag',
    group: 'spatial',
    label: '拖拽移窗',
    code: 'ui_pointer · drag',
    defaultSummary: '拖拽滑块至 80%',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-drag-${seq}`,
      kind: 'drag',
      tool: 'ui_pointer',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 220,
      y: 250,
      width: 0,
      height: 0,
      from: { x: 220, y: 250 },
      to: { x: 620, y: 510 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'stroke',
    group: 'spatial',
    label: '自由手绘',
    code: 'ui_pointer · stroke',
    defaultSummary: '手绘路径标注',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-stroke-${seq}`,
      kind: 'stroke',
      tool: 'ui_pointer',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 300,
      y: 480,
      width: 0,
      height: 0,
      points: [
        { x: 300, y: 480 },
        { x: 430, y: 280 },
        { x: 610, y: 320 },
        { x: 740, y: 520 },
        { x: 910, y: 370 },
      ],
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'type',
    group: 'spatial',
    label: '输入文字',
    code: 'ui_type · I-Beam',
    defaultSummary: '输入 play2048.co',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-type-${seq}`,
      kind: 'move',
      tool: 'ui_type',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 560,
      y: 122,
      width: 0,
      height: 0,
      to: { x: 560, y: 122 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'inspect',
    group: 'spatial',
    label: '看屏扫描',
    code: 'ui_observe · scan',
    defaultSummary: '扫描棋盘与按钮',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-inspect-${seq}`,
      kind: 'move',
      tool: 'ui_observe',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 640,
      y: 420,
      width: 0,
      height: 0,
      to: { x: 640, y: 420 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'code',
    group: 'background',
    label: '写代码 / 终端',
    code: 'shell_exec · run',
    defaultSummary: '运行 solver.py',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-code-${seq}`,
      kind: 'move',
      tool: 'shell_exec',
      space: 'viewport_logical',
      windowKey: 'stage',
      x: 640,
      y: 390,
      width: 0,
      height: 0,
      to: { x: 640, y: 390 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'thinking',
    group: 'background',
    label: '思考 / 规划',
    code: 'stage · thinking',
    defaultSummary: '正在规划下一步',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-think-${seq}`,
      kind: 'move',
      tool: 'thinking',
      space: 'viewport_logical',
      windowKey: 'stage',
      x: 640,
      y: 390,
      width: 0,
      height: 0,
      to: { x: 640, y: 390 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'takeover',
    group: 'background',
    label: '等待接管',
    code: 'human_takeover',
    defaultSummary: '请完成登录验证',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-takeover-${seq}`,
      kind: 'move',
      tool: 'human_takeover',
      space: 'viewport_logical',
      windowKey: 'stage',
      x: 640,
      y: 390,
      width: 0,
      height: 0,
      to: { x: 640, y: 390 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
];

const EDGE_STATE_SPECS: readonly StateSpec[] = [
  {
    id: 'edge-right',
    group: 'edge',
    label: '右边界左翻',
    code: 'flipLeft (x > 70%)',
    defaultSummary: '点击右侧设置',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-edge-r-${seq}`,
      kind: 'click',
      tool: 'ui_act',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 1120,
      y: 300,
      width: 0,
      height: 0,
      to: { x: 1120, y: 300 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'edge-bottom',
    group: 'edge',
    label: '底边界上翻',
    code: 'flipUp (y > 84%)',
    defaultSummary: '点击底部操作栏',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-edge-b-${seq}`,
      kind: 'click',
      tool: 'ui_act',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 460,
      y: 725,
      width: 0,
      height: 0,
      to: { x: 460, y: 725 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
  {
    id: 'edge-corner',
    group: 'edge',
    label: '右下角双翻',
    code: 'flipLeft + flipUp',
    defaultSummary: '点击角落确认',
    build: ({ seq, palette, summary, durationMs }) => ({
      actionId: `lab-edge-c-${seq}`,
      kind: 'click',
      tool: 'ui_act',
      space: 'viewport_logical',
      windowKey: 'host-browser',
      x: 1160,
      y: 735,
      width: 0,
      height: 0,
      to: { x: 1160, y: 735 },
      userDisplayName: palette.agentLabel,
      userColor: palette.primaryVar,
      summary,
      durationMs,
    }),
  },
];

const ALL_STATE_SPECS: readonly StateSpec[] = [...TASK_STATE_SPECS, ...EDGE_STATE_SPECS];

const TOUR_SEQUENCE: readonly LabStateId[] = [
  'move',
  'click',
  'drag',
  'stroke',
  'type',
  'inspect',
  'code',
  'thinking',
  'takeover',
];

function readResolvedTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function resolveSummaryForSpec(mode: SummaryModeId, spec: StateSpec): string | undefined {
  if (mode === 'none') return undefined;
  if (mode === 'long') return LONG_SUMMARY_TEXT;
  return spec.defaultSummary;
}

function balanceCompareCardHighlight(
  hl: LiveActivityHighlight,
  mode: AgentCursorMorphMode,
): LiveActivityHighlight {
  if (hl.kind !== 'move' || !hl.to) return hl;
  const intent = resolveCursorTaskIntent(hl);
  if (mode === 'hybrid' && isNonSpatialTaskIntent(intent)) {
    return hl;
  }
  if (hl.to.x >= 400 && hl.to.x <= 860) {
    const shiftedX = mode === 'anchor-badge' ? 240 : 310;
    return {
      ...hl,
      x: shiftedX,
      to: { x: shiftedX, y: hl.to.y },
    };
  }
  return hl;
}

function paletteVars(palette: VividPaletteSpec): CSSProperties {
  return {
    '--hi0-cursor-primary': palette.primaryVar,
    '--hi0-cursor-secondary': palette.secondaryVar,
  } as CSSProperties;
}

/**
 * Simulated macOS native black pointer parked nearby so the user can immediately verify
 * 0.1s visual separation between their own physical mouse and Hi0's stylized Agent cursor.
 */
function HumanReferenceCursor({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className="hi0-cursor-lab__human-ref"
      data-compact={compact ? 'true' : undefined}
      aria-hidden="true"
    >
      <svg width="20" height="22" viewBox="0 0 22 24" fill="none">
        <path
          className="hi0-cursor-lab__human-ref-arrow"
          d="M4.5 2.5L4.5 17.6L8.2 14.3L10.6 19.6C10.85 20.12 11.45 20.34 11.96 20.1L13.12 19.56C13.62 19.32 13.84 18.72 13.6 18.2L11.22 13.05L16.05 12.75L4.5 2.5Z"
          strokeWidth="2.4"
          strokeLinejoin="round"
        />
      </svg>
      <span className="hi0-cursor-lab__human-ref-tag">
        {compact ? '你的鼠标' : '你的系统鼠标（参照）'}
      </span>
    </div>
  );
}

export function AgentCursorLab() {
  const [theme, setTheme] = useState<'light' | 'dark'>(readResolvedTheme);
  const [styleFamily, setStyleFamily] = useState<AgentCursorStyleFamily>('volantes-aero');
  const [paletteId, setPaletteId] = useState<VividPaletteId>('cobalt');
  const [pillMaterial, setPillMaterial] = useState<PillMaterialId>('matte-frosted');
  const [morphRoute, setMorphRoute] = useState<AgentCursorMorphMode>('hybrid');
  const [backdrop, setBackdrop] = useState<StageBackdropId>('light-game');
  const [activeStateId, setActiveStateId] = useState<LabStateId>('move');
  const [summaryMode, setSummaryMode] = useState<SummaryModeId>('contextual');
  const [durationMs, setDurationMs] = useState<number>(480);
  const [cursorZoom, setCursorZoom] = useState<1 | 2>(1);
  const [showHumanRef, setShowHumanRef] = useState<boolean>(true);
  const [galleryPaletteMode, setGalleryPaletteMode] = useState<'signature' | 'unified'>('signature');
  const [gallerySurface, setGallerySurface] = useState<'dark' | 'light'>('dark');
  const [forceReducedMotion, setForceReducedMotion] = useState<boolean>(false);
  const [tourPlaying, setTourPlaying] = useState<boolean>(false);
  const [replaySeq, setReplaySeq] = useState<number>(1);
  const [cardSeqs, setCardSeqs] = useState<Record<string, number>>({});
  const [customHighlight, setCustomHighlight] = useState<LiveActivityHighlight | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const strokePointsRef = useRef<Array<{ x: number; y: number }>>([]);

  const activePalette = useMemo(
    () => VIVID_PALETTES.find((p) => p.id === paletteId) ?? VIVID_PALETTES[0],
    [paletteId],
  );
  const activeFamilySpec = useMemo(
    () => STYLE_FAMILY_SPECS.find((f) => f.id === styleFamily) ?? STYLE_FAMILY_SPECS[0],
    [styleFamily],
  );
  const activeStateSpec = useMemo(
    () => ALL_STATE_SPECS.find((s) => s.id === activeStateId) ?? ALL_STATE_SPECS[0],
    [activeStateId],
  );

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      document.documentElement.dataset.hi0Theme = next;
      document.documentElement.style.colorScheme = next;
      return next;
    });
  }, []);

  const selectState = useCallback((id: LabStateId) => {
    setCustomHighlight(null);
    setActiveStateId(id);
    setReplaySeq((n) => n + 1);
  }, []);

  const replayActive = useCallback(() => {
    setReplaySeq((n) => n + 1);
    setCustomHighlight((prev) =>
      prev ? { ...prev, actionId: `lab-custom-${Date.now()}` } : null,
    );
  }, []);

  useEffect(() => {
    if (!tourPlaying) return undefined;
    let idx = Math.max(0, TOUR_SEQUENCE.indexOf(activeStateId));
    const timer = window.setInterval(() => {
      idx = (idx + 1) % TOUR_SEQUENCE.length;
      setCustomHighlight(null);
      setActiveStateId(TOUR_SEQUENCE[idx]);
      setReplaySeq((n) => n + 1);
    }, Math.max(1850, durationMs + 1150));
    return () => window.clearInterval(timer);
  }, [tourPlaying, durationMs]);

  const stageHighlight = useMemo<LiveActivityHighlight>(() => {
    const summary = resolveSummaryForSpec(summaryMode, activeStateSpec);
    if (customHighlight) {
      return {
        ...customHighlight,
        userDisplayName: activePalette.agentLabel,
        userColor: activePalette.primaryVar,
        summary,
        durationMs,
      };
    }
    return activeStateSpec.build({
      seq: replaySeq,
      palette: activePalette,
      summary,
      durationMs,
    });
  }, [customHighlight, activePalette, summaryMode, durationMs, activeStateSpec, replaySeq]);

  const resolvedIntent = useMemo(
    () => resolveCursorTaskIntent(stageHighlight),
    [stageHighlight],
  );

  const toLogicalPoint = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 640, y: 400 };
    const x = Math.round(((ev.clientX - rect.left) / rect.width) * LOGICAL_WIN.width);
    const y = Math.round(((ev.clientY - rect.top) / rect.height) * LOGICAL_WIN.height);
    return {
      x: Math.max(0, Math.min(LOGICAL_WIN.width, x)),
      y: Math.max(0, Math.min(LOGICAL_WIN.height, y)),
    };
  }, []);

  const handleStagePointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      setTourPlaying(false);
      const pt = toLogicalPoint(ev);
      if (activeStateId === 'drag') {
        dragOriginRef.current = pt;
        ev.currentTarget.setPointerCapture(ev.pointerId);
        return;
      }
      if (activeStateId === 'stroke') {
        strokePointsRef.current = [pt];
        ev.currentTarget.setPointerCapture(ev.pointerId);
        return;
      }
      const base = activeStateSpec.build({
        seq: Date.now(),
        palette: activePalette,
        summary: resolveSummaryForSpec(summaryMode, activeStateSpec),
        durationMs,
      });
      const isBox = base.kind === 'element';
      setCustomHighlight({
        ...base,
        actionId: `lab-pt-${Date.now()}`,
        kind: isBox ? 'click' : base.kind,
        x: pt.x,
        y: pt.y,
        width: 0,
        height: 0,
        to: pt,
      });
    },
    [activeStateId, activeStateSpec, activePalette, summaryMode, durationMs, toLogicalPoint],
  );

  const handleStagePointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (activeStateId === 'stroke' && strokePointsRef.current.length > 0 && ev.buttons > 0) {
        const pt = toLogicalPoint(ev);
        const last = strokePointsRef.current[strokePointsRef.current.length - 1];
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 18) {
          strokePointsRef.current.push(pt);
        }
      }
    },
    [activeStateId, toLogicalPoint],
  );

  const handleStagePointerUp = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const pt = toLogicalPoint(ev);
      if (activeStateId === 'drag' && dragOriginRef.current) {
        const from = dragOriginRef.current;
        dragOriginRef.current = null;
        const dist = Math.hypot(pt.x - from.x, pt.y - from.y);
        const target =
          dist < 12
            ? { x: Math.min(1180, from.x + 280), y: Math.min(720, from.y + 140) }
            : pt;
        setCustomHighlight({
          actionId: `lab-drag-live-${Date.now()}`,
          kind: 'drag',
          tool: 'ui_pointer',
          space: 'viewport_logical',
          windowKey: 'host-browser',
          x: from.x,
          y: from.y,
          width: 0,
          height: 0,
          from,
          to: target,
          userDisplayName: activePalette.agentLabel,
          userColor: activePalette.primaryVar,
          summary: resolveSummaryForSpec(summaryMode, activeStateSpec),
          durationMs,
        });
        return;
      }
      if (activeStateId === 'stroke' && strokePointsRef.current.length > 0) {
        const pts = [...strokePointsRef.current, pt];
        strokePointsRef.current = [];
        if (pts.length >= 2) {
          setCustomHighlight({
            actionId: `lab-stroke-live-${Date.now()}`,
            kind: 'stroke',
            tool: 'ui_pointer',
            space: 'viewport_logical',
            windowKey: 'host-browser',
            x: pts[0].x,
            y: pts[0].y,
            width: 0,
            height: 0,
            points: pts,
            userDisplayName: activePalette.agentLabel,
            userColor: activePalette.primaryVar,
            summary: resolveSummaryForSpec(summaryMode, activeStateSpec),
            durationMs,
          });
        }
      }
    },
    [activeStateId, activeStateSpec, activePalette, summaryMode, durationMs, toLogicalPoint],
  );

  const telemetryCoord = stageHighlight.to ?? {
    x: Math.round(stageHighlight.x + stageHighlight.width / 2),
    y: Math.round(stageHighlight.y + stageHighlight.height / 2),
  };
  const flipLeft = (telemetryCoord.x / LOGICAL_WIN.width) * 100 > 70;
  const flipUp = (telemetryCoord.y / LOGICAL_WIN.height) * 100 > 84;

  return (
    <div
      className="hi0-cursor-lab"
      data-force-reduced-motion={forceReducedMotion ? 'true' : undefined}
    >
      <header className="hi0-cursor-lab__header">
        <div className="hi0-cursor-lab__brand">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              window.location.href = '/';
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回桌面</span>
          </Button>
          <div>
            <h1 className="hi0-cursor-lab__title">Agent Cursor 风格化实验室</h1>
            <p className="hi0-cursor-lab__subtitle">
              6 大风格化造型家族 · 6 组鲜艳高饱和色盘 · 9 种任务态变形 · 实时对比你的系统黑鼠标
            </p>
          </div>
        </div>

        <div className="hi0-cursor-lab__header-actions">
          <Button
            size="sm"
            variant={tourPlaying ? 'primary' : 'secondary'}
            onClick={() => setTourPlaying((p) => !p)}
          >
            {tourPlaying ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            <span>{tourPlaying ? '暂停 9 态巡航' : '9 态自动巡航'}</span>
          </Button>
          <Button size="sm" variant="secondary" onClick={replayActive}>
            <RotateCcw size={14} aria-hidden="true" />
            <span>重播动效</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            <span>{theme === 'dark' ? '切浅色' : '切深色'}</span>
          </Button>
        </div>
      </header>

      <main className="hi0-cursor-lab__main">
        {/* 1. Primary 6-Family Exhibition Gallery (Right at the top so user immediately sees ALL 6 stylized directions!) */}
        <section className="hi0-cursor-lab__section" aria-label="六大风格化指针全家福横评">
          <div className="hi0-cursor-lab__section-head">
            <div>
              <h2 className="hi0-cursor-lab__section-title">
                一、6 大风格化指针全家福（与左上角「你的系统黑鼠标」同屏直比区分度）
              </h2>
              <p className="hi0-cursor-lab__section-note">
                点击任意造型家族卡片即可同步到下方交互画布与全 9 态矩阵 · 当前预览状态：{activeStateSpec.label}
              </p>
            </div>
            <div className="hi0-cursor-lab__chip-row">
              <ChromeButton
                className="hi0-cursor-lab__pill-btn"
                data-active={galleryPaletteMode === 'signature' ? 'true' : undefined}
                onClick={() => setGalleryPaletteMode('signature')}
              >
                各家族招牌色
              </ChromeButton>
              <ChromeButton
                className="hi0-cursor-lab__pill-btn"
                data-active={galleryPaletteMode === 'unified' ? 'true' : undefined}
                onClick={() => setGalleryPaletteMode('unified')}
              >
                统一当前色 ({activePalette.name})
              </ChromeButton>
              <ChromeButton
                className="hi0-cursor-lab__pill-btn"
                data-active={gallerySurface === 'light' ? 'true' : undefined}
                onClick={() => setGallerySurface((s) => (s === 'dark' ? 'light' : 'dark'))}
              >
                {gallerySurface === 'dark' ? '切浅底对比' : '切深底对比'}
              </ChromeButton>
            </div>
          </div>

          <div className="hi0-cursor-lab__family-grid">
            {STYLE_FAMILY_SPECS.map((fam) => {
              const cardPalette =
                galleryPaletteMode === 'signature'
                  ? VIVID_PALETTES.find((p) => p.id === fam.signaturePalette) ?? activePalette
                  : activePalette;
              const cardSeq = cardSeqs[`fam:${fam.id}`] ?? replaySeq;
              const hl = balanceCompareCardHighlight(
                {
                  actionId: `lab-fam-${fam.id}-${cardSeq}`,
                  kind: 'move',
                  tool: 'ui_pointer',
                  space: 'viewport_logical',
                  windowKey: 'host-browser',
                  x: 420,
                  y: 410,
                  width: 0,
                  height: 0,
                  to: { x: 420, y: 410 },
                  userDisplayName: cardPalette.agentLabel,
                  userColor: cardPalette.primaryVar,
                  summary:
                    summaryMode === 'none'
                      ? undefined
                      : summaryMode === 'long'
                        ? LONG_SUMMARY_TEXT
                        : '点击 New Game',
                  durationMs,
                },
                'hybrid',
              );
              return (
                <ChromeButton
                  key={fam.id}
                  className="hi0-cursor-lab__family-card"
                  data-selected={styleFamily === fam.id ? 'true' : undefined}
                  onClick={() => {
                    setStyleFamily(fam.id);
                    if (galleryPaletteMode === 'signature') {
                      setPaletteId(fam.signaturePalette);
                    }
                    setCardSeqs((prev) => ({ ...prev, [`fam:${fam.id}`]: cardSeq + 1 }));
                  }}
                >
                  <div
                    className="hi0-cursor-lab__family-stage"
                    data-hi0-theme={gallerySurface}
                    data-pill-material={pillMaterial}
                    data-showcase-scale="true"
                    style={paletteVars(cardPalette)}
                  >
                    {showHumanRef ? <HumanReferenceCursor compact /> : null}
                    <AgentPointerOverlay
                      highlight={hl}
                      win={LOGICAL_WIN}
                      cursorMorphMode="hybrid"
                      cursorStyleFamily={fam.id}
                    />
                  </div>
                  <div className="hi0-cursor-lab__mini-meta">
                    <span className="hi0-cursor-lab__mini-label">
                      <span
                        className="hi0-cursor-lab__swatch"
                        style={{ backgroundColor: cardPalette.primaryVar }}
                        aria-hidden="true"
                      />
                      {fam.title}
                    </span>
                    <span className="hi0-cursor-lab__mini-code">{fam.origin}</span>
                  </div>
                  <span className="hi0-cursor-lab__variant-desc">{fam.desc}</span>
                </ChromeButton>
              );
            })}
          </div>
        </section>

        {/* 2. Interactive Live Stage + Controls */}
        <section className="hi0-cursor-lab__workbench" aria-label="实时交互画布与控制面板">
          <div className="hi0-cursor-lab__stage-card">
            <div className="hi0-cursor-lab__stage-bar">
              <div className="hi0-cursor-lab__chip-row">
                {(
                  [
                    { id: 'light-game', label: '浅色游戏页 (2048)' },
                    { id: 'dark-app', label: '深色工作台' },
                    { id: 'grid-ruler', label: '标尺网格 + 翻转线' },
                  ] as const
                ).map((item) => (
                  <ChromeButton
                    key={item.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={backdrop === item.id ? 'true' : undefined}
                    onClick={() => setBackdrop(item.id)}
                  >
                    {item.label}
                  </ChromeButton>
                ))}
                <ChromeButton
                  className="hi0-cursor-lab__pill-btn"
                  data-active={showHumanRef ? 'true' : undefined}
                  onClick={() => setShowHumanRef((v) => !v)}
                >
                  {showHumanRef ? '已开 · 人类黑鼠标对照' : '开启人类黑鼠标对照'}
                </ChromeButton>
                <ChromeButton
                  className="hi0-cursor-lab__pill-btn"
                  data-active={cursorZoom === 2 ? 'true' : undefined}
                  onClick={() => setCursorZoom((z) => (z === 1 ? 2 : 1))}
                >
                  {cursorZoom === 2 ? '2× 放大审图中' : '2× 放大审图'}
                </ChromeButton>
              </div>
              <span className="hi0-cursor-lab__stage-hint">
                {activeStateId === 'drag'
                  ? '在画布内按住拖动，体验风格化抓握手势与彩轨'
                  : activeStateId === 'stroke'
                    ? '在画布内按住自由涂鸦，体验风格化画笔路径追踪'
                    : '点击画布任意位置，实时测试与左上角黑鼠标的分离度'}
              </span>
            </div>

            <div
              ref={stageRef}
              className="hi0-cursor-lab-stage"
              data-backdrop={backdrop}
              data-hi0-theme={
                backdrop === 'light-game'
                  ? 'light'
                  : backdrop === 'dark-app'
                    ? 'dark'
                    : undefined
              }
              data-pill-material={pillMaterial}
              data-cursor-zoom={cursorZoom === 2 ? '2' : undefined}
              style={paletteVars(activePalette)}
              onPointerDown={handleStagePointerDown}
              onPointerMove={handleStagePointerMove}
              onPointerUp={handleStagePointerUp}
            >
              {backdrop === 'light-game' ? (
                <div className="hi0-cursor-lab__mock-page" aria-hidden="true">
                  <div className="hi0-cursor-lab__mock-header">
                    <span className="hi0-cursor-lab__mock-logo">2048</span>
                    <div className="hi0-cursor-lab__mock-stats">
                      <span className="hi0-cursor-lab__mock-pill">SCORE 2648</span>
                      <span className="hi0-cursor-lab__mock-pill">BEST 13564</span>
                      <span className="hi0-cursor-lab__mock-cta">New Game</span>
                    </div>
                  </div>
                  <div className="hi0-cursor-lab__mock-input-bar">
                    <span className="hi0-cursor-lab__mock-url">https://play2048.co</span>
                  </div>
                  <div className="hi0-cursor-lab__mock-board">
                    {['8', '32', '128', '256', '2', '4', '8', '4', '', '2', '4', '2', '', '', '', '2'].map(
                      (val, idx) => (
                        <div
                          key={idx}
                          className="hi0-cursor-lab__mock-cell"
                          data-tier={
                            val === '256' || val === '128'
                              ? 'warm'
                              : val === '32' || val === '8'
                                ? 'accent'
                                : undefined
                          }
                        >
                          {val}
                        </div>
                      ),
                    )}
                  </div>
                </div>
              ) : null}

              {backdrop === 'dark-app' ? (
                <div className="hi0-cursor-lab__mock-page" aria-hidden="true">
                  <div className="hi0-cursor-lab__mock-header">
                    <span className="hi0-cursor-lab__mock-logo">Hi0 Sandbox Studio</span>
                    <div className="hi0-cursor-lab__mock-stats">
                      <span className="hi0-cursor-lab__mock-pill">60 FPS</span>
                      <span className="hi0-cursor-lab__mock-cta">Deploy</span>
                    </div>
                  </div>
                  <div className="hi0-cursor-lab__mock-editor">
                    <div className="hi0-cursor-lab__mock-sidebar">
                      <div className="hi0-cursor-lab__mock-line hi0-cursor-lab__mock-line--accent" />
                      <div className="hi0-cursor-lab__mock-line" />
                      <div className="hi0-cursor-lab__mock-line hi0-cursor-lab__mock-line--short" />
                      <div className="hi0-cursor-lab__mock-line" />
                    </div>
                    <div className="hi0-cursor-lab__mock-canvas">
                      <div className="hi0-cursor-lab__mock-line hi0-cursor-lab__mock-line--accent" />
                      <div className="hi0-cursor-lab__mock-line" />
                      <div className="hi0-cursor-lab__mock-line" />
                      <div className="hi0-cursor-lab__mock-terminal">
                        <span>$ python3 solver.py --target 2048</span>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              {backdrop === 'grid-ruler' ? (
                <>
                  <div className="hi0-cursor-lab__guide-x" aria-hidden="true" />
                  <div className="hi0-cursor-lab__guide-y" aria-hidden="true" />
                  <span className="hi0-cursor-lab__guide-tag hi0-cursor-lab__guide-tag--x">
                    X = 70% (flipLeft)
                  </span>
                  <span className="hi0-cursor-lab__guide-tag hi0-cursor-lab__guide-tag--y">
                    Y = 84% (flipUp)
                  </span>
                </>
              ) : null}

              {showHumanRef ? <HumanReferenceCursor /> : null}

              <AgentPointerOverlay
                highlight={stageHighlight}
                win={LOGICAL_WIN}
                cursorMorphMode={morphRoute}
                cursorStyleFamily={styleFamily}
              />
            </div>

            <div className="hi0-cursor-lab__telemetry">
              <span>
                family={styleFamily} · palette={paletteId} · pill={pillMaterial} · route={morphRoute}
              </span>
              <span>
                intent={resolvedIntent} · pos=({telemetryCoord.x}, {telemetryCoord.y}) · flipLeft=
                {String(flipLeft)} · flipUp={String(flipUp)}
              </span>
            </div>
          </div>

          <aside className="hi0-cursor-lab__panel" aria-label="风格化指针控制器">
            <div className="hi0-cursor-lab__group">
              <h2 className="hi0-cursor-lab__group-title">1. 造型家族（6 派任选）</h2>
              <div className="hi0-cursor-lab__skin-grid">
                {STYLE_FAMILY_SPECS.map((fam) => (
                  <ChromeButton
                    key={fam.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={styleFamily === fam.id ? 'true' : undefined}
                    onClick={() => setStyleFamily(fam.id)}
                  >
                    {fam.title}
                  </ChromeButton>
                ))}
              </div>
            </div>

            <div className="hi0-cursor-lab__group">
              <h2 className="hi0-cursor-lab__group-title">2. 鲜艳高饱和色盘（OKLCH 宝石色）</h2>
              <div className="hi0-cursor-lab__chip-row">
                {VIVID_PALETTES.map((pal) => (
                  <ChromeButton
                    key={pal.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={paletteId === pal.id ? 'true' : undefined}
                    onClick={() => setPaletteId(pal.id)}
                  >
                    <span
                      className="hi0-cursor-lab__swatch"
                      style={{ backgroundColor: pal.primaryVar }}
                      aria-hidden="true"
                    />
                    <span>{pal.name}</span>
                  </ChromeButton>
                ))}
              </div>
            </div>

            <div className="hi0-cursor-lab__group">
              <h2 className="hi0-cursor-lab__group-title">3. 9 种任务态（6 物理 + 3 后台态）</h2>
              <div className="hi0-cursor-lab__state-grid">
                {TASK_STATE_SPECS.map((st) => (
                  <ChromeButton
                    key={st.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={activeStateId === st.id ? 'true' : undefined}
                    onClick={() => {
                      setTourPlaying(false);
                      selectState(st.id);
                    }}
                  >
                    {st.label}
                  </ChromeButton>
                ))}
              </div>
              <div className="hi0-cursor-lab__edge-row">
                <span className="hi0-cursor-lab__edge-label">边缘防遮挡：</span>
                {EDGE_STATE_SPECS.map((st) => (
                  <ChromeButton
                    key={st.id}
                    className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
                    data-active={activeStateId === st.id ? 'true' : undefined}
                    onClick={() => {
                      setTourPlaying(false);
                      selectState(st.id);
                    }}
                  >
                    {st.label}
                  </ChromeButton>
                ))}
              </div>
            </div>

            <div className="hi0-cursor-lab__group">
              <h2 className="hi0-cursor-lab__group-title">4. 胶囊材质（鲜艳的剑 + 什么鞘？）</h2>
              <div className="hi0-cursor-lab__skin-grid">
                {PILL_MATERIALS.map((pm) => (
                  <ChromeButton
                    key={pm.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={pillMaterial === pm.id ? 'true' : undefined}
                    onClick={() => setPillMaterial(pm.id)}
                  >
                    {pm.label}
                  </ChromeButton>
                ))}
              </div>
            </div>

            <div className="hi0-cursor-lab__group">
              <h2 className="hi0-cursor-lab__group-title">5. 变形路线 · 文案 · 节奏</h2>
              <div className="hi0-cursor-lab__skin-grid">
                {MORPH_ROUTE_PRESETS.map((rt) => (
                  <ChromeButton
                    key={rt.id}
                    className="hi0-cursor-lab__pill-btn"
                    data-active={morphRoute === rt.id ? 'true' : undefined}
                    onClick={() => {
                      setMorphRoute(rt.id);
                      setReplaySeq((n) => n + 1);
                    }}
                  >
                    {rt.shortLabel}
                  </ChromeButton>
                ))}
              </div>
              <div className="hi0-cursor-lab__chip-row">
                {SUMMARY_PRESETS.map((sp) => (
                  <ChromeButton
                    key={sp.id}
                    className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
                    data-active={summaryMode === sp.id ? 'true' : undefined}
                    onClick={() => setSummaryMode(sp.id)}
                  >
                    {sp.label}
                  </ChromeButton>
                ))}
                {DURATION_PRESETS.map((ms) => (
                  <ChromeButton
                    key={ms}
                    className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
                    data-active={durationMs === ms ? 'true' : undefined}
                    onClick={() => {
                      setDurationMs(ms);
                      setReplaySeq((n) => n + 1);
                    }}
                  >
                    {ms}ms
                  </ChromeButton>
                ))}
              </div>
              <div className="hi0-cursor-lab__switch-row">
                <span>模拟 Reduced Motion（关闭位移与循环动效）</span>
                <Switch
                  checked={forceReducedMotion}
                  onCheckedChange={(checked) => setForceReducedMotion(Boolean(checked))}
                  aria-label="模拟 Reduced Motion"
                />
              </div>
            </div>
          </aside>
        </section>

        {/* 3. Full 9-State Task Morphing Matrix under Active Stylized Family */}
        <section className="hi0-cursor-lab__section" aria-label="9 种任务态全矩阵">
          <div className="hi0-cursor-lab__section-head">
            <h2 className="hi0-cursor-lab__section-title">
              二、9 种任务态全矩阵（{activeFamilySpec.title} × {activePalette.name} ×{' '}
              {MORPH_ROUTE_PRESETS.find((r) => r.id === morphRoute)?.shortLabel}）
            </h2>
            <p className="hi0-cursor-lab__section-note">
              前 6 格物理操作全部随风格化色盘同步着色，后 3 格后台态收敛为冷静磨砂悬浮胶囊
            </p>
          </div>
          <div className="hi0-cursor-lab__matrix-grid">
            {TASK_STATE_SPECS.map((st) => {
              const seq = cardSeqs[st.id] ?? replaySeq;
              const hl = st.build({
                seq,
                palette: activePalette,
                summary: resolveSummaryForSpec(summaryMode, st),
                durationMs,
              });
              return (
                <ChromeButton
                  key={st.id}
                  className="hi0-cursor-lab__mini-card"
                  data-selected={activeStateId === st.id ? 'true' : undefined}
                  onClick={() => {
                    setTourPlaying(false);
                    setCardSeqs((prev) => ({ ...prev, [st.id]: seq + 1 }));
                    selectState(st.id);
                  }}
                >
                  <div
                    className="hi0-cursor-lab__mini-stage"
                    data-pill-material={pillMaterial}
                    style={paletteVars(activePalette)}
                  >
                    <AgentPointerOverlay
                      highlight={hl}
                      win={LOGICAL_WIN}
                      cursorMorphMode={morphRoute}
                      cursorStyleFamily={styleFamily}
                    />
                  </div>
                  <div className="hi0-cursor-lab__mini-meta">
                    <span className="hi0-cursor-lab__mini-label">
                      <span className="hi0-cursor-lab__group-tag" data-group={st.group}>
                        {st.group === 'spatial' ? '物理' : '后台'}
                      </span>
                      {st.label}
                    </span>
                    <span className="hi0-cursor-lab__mini-code">{st.code}</span>
                  </div>
                </ChromeButton>
              );
            })}
          </div>
        </section>

        {/* 4. Pill Material Pairing Strip (4 Columns) */}
        <section className="hi0-cursor-lab__section" aria-label="四种胶囊材质搭配对比">
          <div className="hi0-cursor-lab__section-head">
            <h2 className="hi0-cursor-lab__section-title">
              三、胶囊材质搭配横评（{activeFamilySpec.title} × {activePalette.name} ×{' '}
              {activeStateSpec.label}）
            </h2>
            <p className="hi0-cursor-lab__section-note">
              鲜艳的风格化指针本体保持一致，对比 4 种不同胶囊材质的视觉克制度
            </p>
          </div>
          <div className="hi0-cursor-lab__compare-grid">
            {PILL_MATERIALS.map((pm) => {
              const cardSeq = cardSeqs[`pill:${pm.id}`] ?? replaySeq;
              const hl = balanceCompareCardHighlight(
                activeStateSpec.build({
                  seq: cardSeq,
                  palette: activePalette,
                  summary: resolveSummaryForSpec(summaryMode, activeStateSpec),
                  durationMs,
                }),
                morphRoute,
              );
              return (
                <ChromeButton
                  key={pm.id}
                  className="hi0-cursor-lab__mini-card"
                  data-selected={pillMaterial === pm.id ? 'true' : undefined}
                  onClick={() => {
                    setPillMaterial(pm.id);
                    setCardSeqs((prev) => ({ ...prev, [`pill:${pm.id}`]: cardSeq + 1 }));
                  }}
                >
                  <div
                    className="hi0-cursor-lab__mini-stage"
                    data-pill-material={pm.id}
                    style={paletteVars(activePalette)}
                  >
                    <AgentPointerOverlay
                      highlight={hl}
                      win={LOGICAL_WIN}
                      cursorMorphMode={morphRoute}
                      cursorStyleFamily={styleFamily}
                    />
                  </div>
                  <div className="hi0-cursor-lab__mini-meta">
                    <span className="hi0-cursor-lab__mini-label">{pm.label}</span>
                  </div>
                  <span className="hi0-cursor-lab__variant-desc">{pm.desc}</span>
                </ChromeButton>
              );
            })}
          </div>
        </section>
      </main>
    </div>
  );
}
