import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDownUp,
  Check,
  CornerDownLeft,
  Crosshair,
  Frame,
  Globe,
  Keyboard,
  Lock,
  Navigation,
  Pause,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  Tag,
} from 'lucide-react';
import { Button, ChromeButton } from '../ui';
import {
  ChromaticRingGlyph,
  CHROMA_PALETTES,
  CHROMA_RING_STATES,
  type ChromaticCursorVariant,
  type ChromaticPaletteId,
  type ChromaticRingState,
} from './ChromaticRingGlyph';

type WorkflowScenarioId = 'game-2048' | 'research-report';

type TargetAnchorId =
  | 'urlbar-center'
  | 'urlbar-click'
  | 'urlbar-type'
  | 'viewport-center'
  | 'board-center'
  | 'board-drag-row2'
  | 'scroll-safe'
  | 'sync-cta'
  | 'takeover-modal-top'
  | 'done-rest'
  | 'res-search-center'
  | 'res-search-click'
  | 'res-search-type'
  | 'res-publish-cta';

type DomTargetRefKey = 'urlbar' | 'board' | 'sync-cta' | 'res-search' | 'res-publish';

interface WorkflowStep {
  id: string;
  state: ChromaticRingState;
  title: string;
  pillText: string;
  detail: string;
  durationMs: number;
  target: TargetAnchorId;
  /** Real DOM element to highlight with the 4-corner bounding frame */
  boxTarget?: DomTargetRefKey;
  boxMode?: 'scan' | 'lock';
  boxRefLabel?: string;
  typedText?: string;
  /** Optional Screen-Studio keystroke / gesture HUD hint */
  hudBadge?: {
    kind: 'keys' | 'gesture' | 'scroll' | 'takeover';
    label: string;
    keycap?: string;
  };
}

interface WorkflowScenario {
  id: WorkflowScenarioId;
  label: string;
  desc: string;
  initialUrl: string;
  finalUrl: string;
  steps: readonly WorkflowStep[];
}

interface RectPct {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface MeasuredCoords {
  x: number;
  y: number;
  dragFrom?: { x: number; y: number };
  dragTo?: { x: number; y: number };
  targetBox?: RectPct;
}

interface SpatialLayers {
  viewportAura: boolean;
  motionTrail: boolean;
  targetFrame: boolean;
  keystrokeHud: boolean;
  scrollGauge: boolean;
  actionPill: boolean;
}

const SCENARIOS: readonly WorkflowScenario[] = [
  {
    id: 'game-2048',
    label: '场景一 · 2048 实操 + 登录接手（全 8 态）',
    desc: '完整空间反馈演练：视口光边 × 彗尾路径 × 四色瞄准框 × 拖拽向量轨 × 按键回显 × 滚动刻度 × 暂停接管',
    initialUrl: 'about:blank',
    finalUrl: 'https://play2048.co',
    steps: [
      {
        id: 'inspect-url',
        state: 'inspect',
        title: '扫瞄浏览器地址栏坐标',
        pillText: '定位地址栏',
        detail: '四角取景框 + 四色角标瞄准框扫描顶部地址栏 @e1',
        durationMs: 1850,
        target: 'urlbar-center',
        boxTarget: 'urlbar',
        boxMode: 'scan',
        boxRefLabel: '地址栏 · @e1',
      },
      {
        id: 'click-url',
        state: 'click',
        title: '针尖点击激活地址栏',
        pillText: '点击地址栏',
        detail: '折纸指针针尖按压 + 地面落点水波 + 元素锁定亮框',
        durationMs: 1400,
        target: 'urlbar-click',
        boxTarget: 'urlbar',
        boxMode: 'lock',
        boxRefLabel: '地址栏 · @e1',
      },
      {
        id: 'type-url',
        state: 'type',
        title: '输入 play2048.co 并回车',
        pillText: '输入网址',
        detail: '一体 I-beam 逐字输入，底部按键 HUD 同步回显 Enter',
        durationMs: 2250,
        target: 'urlbar-type',
        boxTarget: 'urlbar',
        boxMode: 'lock',
        boxRefLabel: '输入中 · @e1',
        typedText: 'https://play2048.co',
        hudBadge: { kind: 'keys', label: 'play2048.co', keycap: 'Enter' },
      },
      {
        id: 'wait-load',
        state: 'wait',
        title: '等待 2048 页面加载',
        pillText: '加载页面…',
        detail: '指针沿曲线彗尾滑入中央卷成四色旋转环，视口顶边四色流光',
        durationMs: 2050,
        target: 'viewport-center',
      },
      {
        id: 'inspect-board',
        state: 'inspect',
        title: '读屏识别可合并方块',
        pillText: '识别棋盘',
        detail: '四色角标框 + 扫描光带扫过 2048 棋盘 @e4，发现 256 + 256',
        durationMs: 1950,
        target: 'board-center',
        boxTarget: 'board',
        boxMode: 'scan',
        boxRefLabel: '2048 棋盘 · @e4',
      },
      {
        id: 'drag-merge',
        state: 'drag',
        title: '向右拖拽合并 256 → 512',
        pillText: '向右合并',
        detail: '起止锚点 + 渐彩滑动光轨贯穿第 2 行，放手瞬间合并 +512',
        durationMs: 2350,
        target: 'board-drag-row2',
        boxTarget: 'board',
        boxMode: 'lock',
        boxRefLabel: '拖拽手势 · @e4',
        hudBadge: { kind: 'gesture', label: '向右滑动合并 · 256 + 256 → 512', keycap: 'Drag →' },
      },
      {
        id: 'scroll-sync',
        state: 'scroll',
        title: '向下滚动查看云端战绩同步',
        pillText: '向下滚动',
        detail: '一体 ⌃ ⌄ 滚动箭头 + 右侧悬浮滚动刻度条同步显示下滚距离',
        durationMs: 2250,
        target: 'scroll-safe',
        hudBadge: { kind: 'scroll', label: '页面向下滚动', keycap: '↓ 188px' },
      },
      {
        id: 'click-sync',
        state: 'click',
        title: '点击「登录并保存高分」',
        pillText: '点击保存',
        detail: '弧线彗尾直达按钮中心，锁定框 + 针尖星芒 + 表面水波齐发',
        durationMs: 1550,
        target: 'sync-cta',
        boxTarget: 'sync-cta',
        boxMode: 'lock',
        boxRefLabel: '保存高分 · @e9',
      },
      {
        id: 'takeover-login',
        state: 'takeover',
        title: '遇安全登录 · 暂停等你接手',
        pillText: '等你接手',
        detail: '视口切换柔和琥珀光边 + 双柱暂停 ⏸ 悬于弹窗上方，等你操作',
        durationMs: 4400,
        target: 'takeover-modal-top',
        hudBadge: { kind: 'takeover', label: '安全边界暂停 · 请在窗口内完成登录', keycap: '人工接管' },
      },
      {
        id: 'done-pointer',
        state: 'pointer',
        title: '登录完成 · 交还 AI 待命',
        pillText: '就绪待命',
        detail: '退出接管态恢复柔和待命光边与修长四色折纸指针',
        durationMs: 1750,
        target: 'done-rest',
      },
    ],
  },
  {
    id: 'research-report',
    label: '场景二 · 竞品调研与审批交付',
    desc: '办公流空间反馈：扫搜索框 → 点击输入 + 键盘回显 → 等待汇总 → 滚动刻度精读 → 锁按钮点击 → 琥珀接管审批',
    initialUrl: 'https://workspace.hi0.ai/research',
    finalUrl: 'https://workspace.hi0.ai/research?q=duplex-2026',
    steps: [
      {
        id: 'r-inspect',
        state: 'inspect',
        title: '锁定调研检索框位置',
        pillText: '定位搜索框',
        detail: '四色角标框 + 扫描光带锁定页面主检索栏 @e2',
        durationMs: 1750,
        target: 'res-search-center',
        boxTarget: 'res-search',
        boxMode: 'scan',
        boxRefLabel: '主检索栏 · @e2',
      },
      {
        id: 'r-click',
        state: 'click',
        title: '点击进入检索输入',
        pillText: '聚焦输入框',
        detail: '针尖星芒 + 地面落点水波激活检索栏',
        durationMs: 1350,
        target: 'res-search-click',
        boxTarget: 'res-search',
        boxMode: 'lock',
        boxRefLabel: '主检索栏 · @e2',
      },
      {
        id: 'r-type',
        state: 'type',
        title: '输入调研主题关键词',
        pillText: '输入关键词',
        detail: '一体 I-beam 逐字输入，底部按键 HUD 同步回显',
        durationMs: 2300,
        target: 'res-search-type',
        boxTarget: 'res-search',
        boxMode: 'lock',
        boxRefLabel: '输入中 · @e2',
        typedText: 'Hi0 2026 全双工桌面架构',
        hudBadge: { kind: 'keys', label: 'Hi0 2026 全双工桌面架构', keycap: 'Enter' },
      },
      {
        id: 'r-wait',
        state: 'wait',
        title: '并行检索与多源汇总中',
        pillText: '汇总中…',
        detail: '彗尾滑入中央切四色白芯旋转环 + 顶部四色流光条',
        durationMs: 2050,
        target: 'viewport-center',
      },
      {
        id: 'r-scroll',
        state: 'scroll',
        title: '向下滚动精读核心结论',
        pillText: '阅读长文',
        detail: '一体 ⌃ ⌄ 滚动箭头 + 右侧滚动刻度条实时反馈进度',
        durationMs: 2300,
        target: 'scroll-safe',
        hudBadge: { kind: 'scroll', label: '阅读调研长文', keycap: '↓ 115px' },
      },
      {
        id: 'r-click-pub',
        state: 'click',
        title: '点击「发布交互看板」',
        pillText: '点击发布',
        detail: '彗尾飞抵按钮中央，目标锁框 + 针尖星芒 + 表面水波',
        durationMs: 1550,
        target: 'res-publish-cta',
        boxTarget: 'res-publish',
        boxMode: 'lock',
        boxRefLabel: '发布看板 · @e7',
      },
      {
        id: 'r-takeover',
        state: 'takeover',
        title: '对外发布审批 · 等待你拍板',
        pillText: '等待确认',
        detail: '视口亮起柔和琥珀呼吸边，⏸ 双柱停于确认框上方等你拍板',
        durationMs: 4400,
        target: 'takeover-modal-top',
        hudBadge: { kind: 'takeover', label: '外部发布高风险操作 · 等待你确认', keycap: '人工审批' },
      },
      {
        id: 'r-done',
        state: 'pointer',
        title: '审批通过 · 报告已交付桌面',
        pillText: '交付完成',
        detail: '恢复四色折纸指针待命',
        durationMs: 1750,
        target: 'done-rest',
      },
    ],
  },
];

const INITIAL_2048_TILES = [
  '8', '32', '128', '512',
  '4', '256', '256', '2',
  '', '4', '16', '8',
  '', '', '2', '',
];

const MERGED_2048_TILES = [
  '8', '32', '128', '512',
  '2', '4', '512', '2',
  '', '4', '16', '8',
  '', '', '2', '',
];

function rectToPct(el: HTMLElement | null, container: HTMLElement | null): RectPct | null {
  if (!el || !container) return null;
  const cr = container.getBoundingClientRect();
  if (cr.width <= 0 || cr.height <= 0) return null;
  const er = el.getBoundingClientRect();
  return {
    left: ((er.left - cr.left) / cr.width) * 100,
    top: ((er.top - cr.top) / cr.height) * 100,
    width: (er.width / cr.width) * 100,
    height: (er.height / cr.height) * 100,
  };
}

/** Computes a refined quadratic Bezier silk filament path in 1:1 pixel coordinates. */
function buildPixelCometPath(ax: number, ay: number, bx: number, by: number): string {
  const dx = bx - ax;
  const dy = by - ay;
  const dist = Math.hypot(dx, dy);
  if (dist < 4) return `M${ax.toFixed(1)} ${ay.toFixed(1)} L${bx.toFixed(1)} ${by.toFixed(1)}`;
  const midX = (ax + bx) / 2;
  const midY = (ay + by) / 2;
  const bend = Math.min(36, dist * 0.14);
  const nx = -dy / dist;
  const ny = dx / dist;
  const cx = midX + nx * bend;
  const cy = midY + ny * bend;
  return `M${ax.toFixed(1)} ${ay.toFixed(1)} Q${cx.toFixed(1)} ${cy.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
}

export function AgentWorkflowTheater({
  palette,
  variant = 'saltlake-teal',
  slowMo,
}: {
  palette: ChromaticPaletteId;
  variant?: ChromaticCursorVariant;
  slowMo: boolean;
}) {
  const [scenarioId, setScenarioId] = useState<WorkflowScenarioId>('game-2048');
  const [stepIndex, setStepIndex] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const [stepProgress, setStepProgress] = useState<number>(0);
  const [burstSeq, setBurstSeq] = useState<number>(1);
  const [manualTakeoverDone, setManualTakeoverDone] = useState<boolean>(false);

  // Interactive toggles for ALL 6 Spatial Agent Feedback Layers!
  const [layers, setLayers] = useState<SpatialLayers>({
    viewportAura: true,
    motionTrail: true,
    targetFrame: true,
    keystrokeHud: true,
    scrollGauge: true,
    actionPill: true,
  });

  const toggleLayer = useCallback((key: keyof SpatialLayers) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Real DOM element refs for pixel-exact targeting
  const browserRef = useRef<HTMLDivElement | null>(null);
  const urlBarRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const syncCtaRef = useRef<HTMLDivElement | null>(null);
  const takeoverModalRef = useRef<HTMLDivElement | null>(null);
  const resSearchRef = useRef<HTMLDivElement | null>(null);
  const resPublishCtaRef = useRef<HTMLDivElement | null>(null);

  const [measured, setMeasured] = useState<MeasuredCoords>({ x: 48, y: 5 });
  const [browserSize, setBrowserSize] = useState<{ w: number; h: number }>({ w: 760, h: 492 });
  const prevPosRef = useRef<{ x: number; y: number }>({ x: 48, y: 5 });
  const [cometArc, setCometArc] = useState<{
    key: number;
    from: { x: number; y: number };
    to: { x: number; y: number };
  } | null>(null);

  const paletteColors = CHROMA_PALETTES[palette].colors;
  const paletteAccent = CHROMA_PALETTES[palette].accent;

  const scenario = useMemo(
    () => SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0],
    [scenarioId],
  );
  const currentStep = scenario.steps[stepIndex] ?? scenario.steps[0];
  const currentStateMeta = useMemo(
    () => CHROMA_RING_STATES.find((s) => s.id === currentStep.state) ?? CHROMA_RING_STATES[0],
    [currentStep.state],
  );

  const slowMoRef = useRef<boolean>(slowMo);
  slowMoRef.current = slowMo;

  const jumpToStep = useCallback((idx: number, keepPlaying?: boolean) => {
    setStepIndex(idx);
    setStepProgress(0);
    setManualTakeoverDone(false);
    setBurstSeq((n) => n + 1);
    if (typeof keepPlaying === 'boolean') {
      setPlaying(keepPlaying);
    }
  }, []);

  const handleSelectScenario = useCallback((nextId: WorkflowScenarioId) => {
    setScenarioId(nextId);
    setStepIndex(0);
    setStepProgress(0);
    setManualTakeoverDone(false);
    setCometArc(null);
    setBurstSeq((n) => n + 1);
    setPlaying(true);
  }, []);

  const handleRestart = useCallback(() => {
    setCometArc(null);
    jumpToStep(0, true);
  }, [jumpToStep]);

  const handleUserConfirmTakeover = useCallback(() => {
    setManualTakeoverDone(true);
    const nextIdx = Math.min(scenario.steps.length - 1, stepIndex + 1);
    setStepIndex(nextIdx);
    setStepProgress(0);
    setBurstSeq((n) => n + 1);
    setPlaying(true);
  }, [scenario.steps.length, stepIndex]);

  // Real-time 60fps workflow timeline driver
  useEffect(() => {
    if (!playing) return undefined;
    let rafId = 0;
    let elapsed = stepProgress * currentStep.durationMs;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const rawDt = Math.min(48, Math.max(1, now - lastTs));
      lastTs = now;
      const speedMul = slowMoRef.current ? 0.5 : 1;
      elapsed += rawDt * speedMul;

      const frac = Math.min(1, elapsed / currentStep.durationMs);
      setStepProgress(frac);

      if (elapsed >= currentStep.durationMs) {
        const nextIdx = (stepIndex + 1) % scenario.steps.length;
        setStepIndex(nextIdx);
        setStepProgress(0);
        if (nextIdx === 0) setManualTakeoverDone(false);
        setBurstSeq((n) => n + 1);
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, stepIndex, scenarioId, currentStep.durationMs, scenario.steps.length]);

  // Derived reactive mockup states for Scenario 1 (2048)
  const is2048 = scenarioId === 'game-2048';
  const urlFocused = is2048 && (stepIndex === 1 || stepIndex === 2);
  const urlText = useMemo(() => {
    if (!is2048) {
      return stepIndex >= 3 ? scenario.finalUrl : scenario.initialUrl;
    }
    if (stepIndex === 0) return scenario.initialUrl;
    if (stepIndex === 1) return stepProgress > 0.28 ? '' : scenario.initialUrl;
    if (stepIndex === 2 && currentStep.typedText) {
      const count = Math.ceil(currentStep.typedText.length * Math.min(1, stepProgress * 1.12));
      return currentStep.typedText.slice(0, count);
    }
    return scenario.finalUrl;
  }, [currentStep.typedText, is2048, scenario.finalUrl, scenario.initialUrl, stepIndex, stepProgress]);

  const dragProgress = useMemo(() => {
    if (currentStep.target !== 'board-drag-row2') return 0;
    const raw = Math.max(0, Math.min(1, (stepProgress - 0.16) / 0.58));
    return raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
  }, [currentStep.target, stepProgress]);

  const page2048Loading = is2048 && stepIndex === 3;
  const page2048Blank = is2048 && stepIndex < 3;
  const page2048Merged = is2048 && (stepIndex > 5 || (stepIndex === 5 && dragProgress >= 0.72));
  const page2048ScrollY = useMemo(() => {
    if (!is2048) return 0;
    if (stepIndex < 6) return 0;
    if (stepIndex === 6) {
      const p = Math.max(0, Math.min(1, (stepProgress - 0.12) / 0.72));
      const eased = 1 - Math.pow(1 - p, 3);
      return Math.round(eased * 188);
    }
    return 188;
  }, [is2048, stepIndex, stepProgress]);
  const page2048ModalOpen = is2048 && stepIndex === 8 && !manualTakeoverDone;
  const page2048SyncSuccess = is2048 && stepIndex === 9;

  // Derived reactive mockup states for Scenario 2 (Research)
  const researchQuery = useMemo(() => {
    if (is2048) return '';
    if (stepIndex < 2) return '';
    if (stepIndex === 2 && currentStep.typedText) {
      const count = Math.ceil(currentStep.typedText.length * Math.min(1, stepProgress * 1.15));
      return currentStep.typedText.slice(0, count);
    }
    return 'Hi0 2026 全双工桌面架构';
  }, [currentStep.typedText, is2048, stepIndex, stepProgress]);

  const researchFocused = !is2048 && (stepIndex === 1 || stepIndex === 2);
  const researchLoading = !is2048 && stepIndex === 3;
  const researchHasResults = !is2048 && stepIndex >= 4;
  const researchScrollY = useMemo(() => {
    if (is2048) return 0;
    if (stepIndex < 4) return 0;
    if (stepIndex === 4) {
      const p = Math.max(0, Math.min(1, (stepProgress - 0.12) / 0.72));
      const eased = 1 - Math.pow(1 - p, 3);
      return Math.round(eased * 115);
    }
    return 115;
  }, [is2048, stepIndex, stepProgress]);
  const researchModalOpen = !is2048 && stepIndex === 6 && !manualTakeoverDone;
  const researchPublished = !is2048 && stepIndex === 7;

  // Measure real DOM element positions (exact on frame 0!)
  const measureActiveTarget = useCallback((): MeasuredCoords | null => {
    const root = browserRef.current;
    if (!root) return null;
    const rootRect = root.getBoundingClientRect();
    if (rootRect.width > 0 && rootRect.height > 0) {
      setBrowserSize((prev) =>
        Math.abs(prev.w - rootRect.width) > 1 || Math.abs(prev.h - rootRect.height) > 1
          ? { w: rootRect.width, h: rootRect.height }
          : prev,
      );
    }

    const urlR = rectToPct(urlBarRef.current, root);
    const boardR = rectToPct(boardRef.current, root);
    const syncR = rectToPct(syncCtaRef.current, root);
    const modalR = rectToPct(takeoverModalRef.current, root);
    const searchR = rectToPct(resSearchRef.current, root);
    const pubR = rectToPct(resPublishCtaRef.current, root);

    let targetBox: RectPct | undefined;
    if (currentStep.boxTarget === 'urlbar' && urlR) {
      targetBox = {
        left: urlR.left - 0.4,
        top: urlR.top - 0.5,
        width: urlR.width + 0.8,
        height: urlR.height + 1.0,
      };
    } else if (currentStep.boxTarget === 'board' && boardR) {
      targetBox = {
        left: boardR.left - 0.8,
        top: boardR.top - 1.1,
        width: boardR.width + 1.6,
        height: boardR.height + 2.2,
      };
    } else if (currentStep.boxTarget === 'sync-cta' && syncR) {
      targetBox = {
        left: syncR.left - 0.7,
        top: syncR.top - 0.9,
        width: syncR.width + 1.4,
        height: syncR.height + 1.8,
      };
    } else if (currentStep.boxTarget === 'res-search' && searchR) {
      targetBox = {
        left: searchR.left - 0.6,
        top: searchR.top - 0.8,
        width: searchR.width + 1.2,
        height: searchR.height + 1.6,
      };
    } else if (currentStep.boxTarget === 'res-publish' && pubR) {
      targetBox = {
        left: pubR.left - 0.7,
        top: pubR.top - 0.9,
        width: pubR.width + 1.4,
        height: pubR.height + 1.8,
      };
    }

    let next: MeasuredCoords | null = null;
    switch (currentStep.target) {
      case 'urlbar-center':
        if (urlR) next = { x: urlR.left + urlR.width * 0.5, y: urlR.top + urlR.height * 0.5, targetBox };
        break;
      case 'urlbar-click':
        if (urlR) next = { x: urlR.left + urlR.width * 0.36, y: urlR.top + urlR.height * 0.5, targetBox };
        break;
      case 'urlbar-type':
        if (urlR) next = { x: urlR.left + urlR.width * 0.58, y: urlR.top + urlR.height * 0.5, targetBox };
        break;
      case 'viewport-center':
        next = { x: 50, y: 54, targetBox };
        break;
      case 'board-center':
        if (boardR) next = { x: boardR.left + boardR.width * 0.5, y: boardR.top + boardR.height * 0.5, targetBox };
        break;
      case 'board-drag-row2':
        if (boardR) {
          const yRow2 = boardR.top + boardR.height * 0.375;
          const xStart = boardR.left + boardR.width * 0.36;
          const xEnd = boardR.left + boardR.width * 0.72;
          next = {
            x: xStart,
            y: yRow2,
            dragFrom: { x: xStart, y: yRow2 },
            dragTo: { x: xEnd, y: yRow2 },
            targetBox,
          };
        }
        break;
      case 'scroll-safe':
        next = { x: 84, y: 58, targetBox };
        break;
      case 'sync-cta':
        if (syncR) next = { x: syncR.left + syncR.width * 0.5, y: syncR.top + syncR.height * 0.5, targetBox };
        break;
      case 'takeover-modal-top':
        if (modalR) {
          next = { x: modalR.left + modalR.width * 0.5, y: Math.max(18, modalR.top - 7.5), targetBox };
        } else {
          next = { x: 50, y: 31, targetBox };
        }
        break;
      case 'done-rest':
        next = { x: 76, y: 34, targetBox };
        break;
      case 'res-search-center':
        if (searchR) next = { x: searchR.left + searchR.width * 0.5, y: searchR.top + searchR.height * 0.5, targetBox };
        break;
      case 'res-search-click':
        if (searchR) next = { x: searchR.left + searchR.width * 0.28, y: searchR.top + searchR.height * 0.5, targetBox };
        break;
      case 'res-search-type':
        if (searchR) next = { x: searchR.left + searchR.width * 0.58, y: searchR.top + searchR.height * 0.5, targetBox };
        break;
      case 'res-publish-cta':
        if (pubR) next = { x: pubR.left + pubR.width * 0.5, y: pubR.top + pubR.height * 0.5, targetBox };
        break;
    }

    if (next) {
      setMeasured(next);
    }
    return next;
  }, [currentStep.boxTarget, currentStep.target]);

  // Trigger graceful comet relocation arc whenever step jumps across the viewport
  useLayoutEffect(() => {
    const next = measureActiveTarget();
    if (!next) return;
    const prev = prevPosRef.current;
    const dest = next.dragFrom ?? { x: next.x, y: next.y };
    const dist = Math.hypot(dest.x - prev.x, dest.y - prev.y);
    if (dist > 6) {
      setCometArc({
        key: burstSeq,
        from: prev,
        to: dest,
      });
    } else {
      setCometArc(null);
    }
    prevPosRef.current = next.dragTo ?? dest;
  }, [measureActiveTarget, scenarioId, stepIndex, burstSeq]);

  // Keep DOM measurement crisp during smooth scrolling / modal appearance / resize
  useLayoutEffect(() => {
    measureActiveTarget();
  }, [
    measureActiveTarget,
    page2048ScrollY,
    page2048ModalOpen,
    researchScrollY,
    researchHasResults,
    researchModalOpen,
  ]);

  useEffect(() => {
    const onResize = () => {
      measureActiveTarget();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [measureActiveTarget]);

  const { cursorX, cursorY } = useMemo(() => {
    if (measured.dragFrom && measured.dragTo) {
      return {
        cursorX: measured.dragFrom.x + (measured.dragTo.x - measured.dragFrom.x) * dragProgress,
        cursorY: measured.dragFrom.y + (measured.dragTo.y - measured.dragFrom.y) * dragProgress,
      };
    }
    return { cursorX: measured.x, cursorY: measured.y };
  }, [dragProgress, measured]);

  const isTipAnchored = currentStep.state === 'pointer' || currentStep.state === 'click';
  const pillFlipLeft = cursorX > 72;
  const pillFlipUp = cursorY > 82;

  const auraMode = useMemo(() => {
    if (!layers.viewportAura) return 'off';
    if (page2048ModalOpen || researchModalOpen || currentStep.state === 'takeover') return 'takeover';
    if (currentStep.state === 'wait' || currentStep.state === 'inspect') return 'prism';
    return 'active';
  }, [currentStep.state, layers.viewportAura, page2048ModalOpen, researchModalOpen]);

  const currentScrollPx = is2048 ? page2048ScrollY : researchScrollY;
  const maxScrollPx = is2048 ? 188 : 115;
  const scrollPct = Math.round((currentScrollPx / maxScrollPx) * 100);
  const showDragReleaseRipple =
    currentStep.state === 'drag' && dragProgress >= 0.74 && measured.dragTo !== undefined;

  return (
    <section className="hi0-cursor-lab__section hi0-wf" aria-label="真实 Hi0 任务全流程模拟剧场">
      {/* Header & Scenario Controls */}
      <div className="hi0-cursor-lab__section-head">
        <div>
          <h2 className="hi0-cursor-lab__section-title">
            一、真实 Hi0 空间操控全流程模拟（光标 + 6 层信息 UI 协同）
          </h2>
          <p className="hi0-cursor-lab__section-note">{scenario.desc}</p>
        </div>

        <div className="hi0-clab__ctrl-group">
          {SCENARIOS.map((sc) => (
            <ChromeButton
              key={sc.id}
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={scenarioId === sc.id ? 'true' : undefined}
              onClick={() => handleSelectScenario(sc.id)}
            >
              {sc.label}
            </ChromeButton>
          ))}
        </div>
      </div>

      {/* Playback & 6-Layer Spatial UI Inspector Strip */}
      <div className="hi0-wf__toolbar">
        <div className="hi0-clab__ctrl-group">
          <Button
            size="sm"
            variant={playing ? 'secondary' : 'primary'}
            onClick={() => setPlaying((v) => !v)}
          >
            {playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            <span>{playing ? '暂停演练' : '继续演练'}</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={handleRestart}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>从头重播</span>
          </Button>
        </div>

        {/* 6 Interactive Spatial Layer Toggles */}
        <div className="hi0-wf__layer-bar" role="group" aria-label="空间信息 UI 图层开关">
          <span className="hi0-wf__layer-label">信息 UI 图层</span>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.viewportAura ? 'true' : undefined}
            onClick={() => toggleLayer('viewportAura')}
          >
            <Frame size={12} aria-hidden="true" />
            <span>视口光边</span>
          </ChromeButton>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.motionTrail ? 'true' : undefined}
            onClick={() => toggleLayer('motionTrail')}
          >
            <Navigation size={12} aria-hidden="true" />
            <span>轨迹彗尾</span>
          </ChromeButton>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.targetFrame ? 'true' : undefined}
            onClick={() => toggleLayer('targetFrame')}
          >
            <Crosshair size={12} aria-hidden="true" />
            <span>目标瞄准框</span>
          </ChromeButton>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.keystrokeHud ? 'true' : undefined}
            onClick={() => toggleLayer('keystrokeHud')}
          >
            <Keyboard size={12} aria-hidden="true" />
            <span>按键/动作回显</span>
          </ChromeButton>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.scrollGauge ? 'true' : undefined}
            onClick={() => toggleLayer('scrollGauge')}
          >
            <ArrowDownUp size={12} aria-hidden="true" />
            <span>滚动刻度</span>
          </ChromeButton>
          <ChromeButton
            className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
            data-active={layers.actionPill ? 'true' : undefined}
            onClick={() => toggleLayer('actionPill')}
          >
            <Tag size={12} aria-hidden="true" />
            <span>跟随微标签</span>
          </ChromeButton>
        </div>
      </div>

      {/* Main Twin Theater: Left Simulated Hi0 Browser | Right Live Synced Microscope + Clickable Timeline */}
      <div className="hi0-wf__grid">
        {/* LEFT: Simulated Hi0 Browser Window */}
        <div
          ref={browserRef}
          className="hi0-wf__browser"
          data-aura={auraMode}
          style={
            {
              '--hi0-c0': paletteColors[0],
              '--hi0-c1': paletteColors[1],
              '--hi0-c2': paletteColors[2],
              '--hi0-c3': paletteColors[3],
              '--hi0-c-accent': paletteAccent,
            } as React.CSSProperties
          }
        >
          {/* Layer 1A: 4-Color Prismatic Top Shimmer Line during Thinking / Inspecting */}
          {auraMode === 'prism' ? <div className="hi0-wf__prism-edge" aria-hidden="true" /> : null}

          {/* Browser Chrome Header */}
          <div className="hi0-wf__chrome">
            <div className="hi0-wf__lights" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <div ref={urlBarRef} className="hi0-wf__urlbar" data-focused={urlFocused ? 'true' : undefined}>
              <Globe size={12} aria-hidden="true" />
              <span className="hi0-wf__url-text">
                {urlText}
                {urlFocused && currentStep.state === 'type' ? (
                  <span className="hi0-wf__caret" aria-hidden="true" />
                ) : null}
              </span>
            </div>
            <div className="hi0-wf__chrome-pill" data-state={currentStep.state}>
              <span className="hi0-wf__chrome-dot" />
              <span>
                {currentStep.state === 'takeover'
                  ? '已暂停 · 等你操作'
                  : `Hi0 操控中 · ${currentStep.pillText}`}
              </span>
            </div>
          </div>

          {/* Browser Viewport Content */}
          <div className="hi0-wf__viewport">
            {is2048 ? (
              <div className="hi0-wf__page hi0-wf__page--2048">
                {page2048Blank ? (
                  <div className="hi0-wf__blank-state">
                    <span className="hi0-wf__blank-logo">Hi0 Sandbox Browser</span>
                    <span className="hi0-wf__blank-sub">准备导航至目标网页…</span>
                  </div>
                ) : page2048Loading ? (
                  <div className="hi0-wf__loading-state">
                    <div className="hi0-wf__loading-bar" />
                    <div className="hi0-wf__skeleton-head" />
                    <div className="hi0-wf__skeleton-grid">
                      {Array.from({ length: 16 }).map((_, idx) => (
                        <span key={idx} />
                      ))}
                    </div>
                  </div>
                ) : (
                  <div
                    className="hi0-wf__scroll-track"
                    style={{ transform: `translateY(${-page2048ScrollY}px)` }}
                  >
                    <div className="hi0-wf__2048-head">
                      <div>
                        <strong className="hi0-wf__2048-title">2048</strong>
                        <span className="hi0-wf__2048-sub">合并相同数字冲刺 2048！</span>
                      </div>
                      <div className="hi0-wf__2048-scores">
                        <div className="hi0-wf__score-box" data-bumped={page2048Merged ? 'true' : undefined}>
                          <span>SCORE</span>
                          <strong>{page2048Merged ? '3160' : '2648'}</strong>
                          {page2048Merged ? <em className="hi0-wf__score-delta">+512</em> : null}
                        </div>
                        <div className="hi0-wf__score-box">
                          <span>BEST</span>
                          <strong>13564</strong>
                        </div>
                      </div>
                    </div>

                    <div ref={boardRef} className="hi0-wf__2048-board">
                      {(page2048Merged ? MERGED_2048_TILES : INITIAL_2048_TILES).map((val, idx) => (
                        <span
                          key={idx}
                          className="hi0-wf__tile"
                          data-val={val || 'empty'}
                          data-merged={page2048Merged && idx === 6 ? 'true' : undefined}
                        >
                          {val}
                        </span>
                      ))}
                    </div>

                    <div className="hi0-wf__sync-card">
                      <div className="hi0-wf__sync-copy">
                        <strong>云端战绩同步 · 跨设备保存最高分</strong>
                        <span>检测到当前高分 3160，登录后可自动归档本局录像与排行榜成绩</span>
                      </div>
                      <div
                        ref={syncCtaRef}
                        className="hi0-wf__cta-mock"
                        data-pressed={stepIndex === 7 && stepProgress > 0.12 && stepProgress < 0.45 ? 'true' : undefined}
                        data-done={page2048SyncSuccess ? 'true' : undefined}
                      >
                        {page2048SyncSuccess ? (
                          <>
                            <Check size={14} aria-hidden="true" />
                            <span>已同步到云端战绩</span>
                          </>
                        ) : (
                          <span>登录并保存高分</span>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {page2048ModalOpen ? (
                  <div className="hi0-wf__modal-backdrop">
                    <div ref={takeoverModalRef} className="hi0-wf__modal">
                      <div className="hi0-wf__modal-head">
                        <Lock size={15} aria-hidden="true" />
                        <strong>需要你的账号安全验证</strong>
                      </div>
                      <p className="hi0-wf__modal-desc">
                        Hi0 已自动暂停操作并切换为 <strong>⏸ 等待接手态</strong>。请完成登录后点下方按钮交还控制权：
                      </p>
                      <div className="hi0-wf__modal-actions">
                        <Button size="sm" variant="primary" onClick={handleUserConfirmTakeover}>
                          <Check size={13} aria-hidden="true" />
                          <span>我已完成登录 · 交还 AI</span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              /* Scenario 2: Research Workspace Mockup */
              <div className="hi0-wf__page hi0-wf__page--research">
                <div
                  className="hi0-wf__scroll-track"
                  style={{ transform: `translateY(${-researchScrollY}px)` }}
                >
                  <div className="hi0-wf__res-header">
                    <strong>Hi0 知识检索与竞品分析台</strong>
                    <span>多源实时检索 · 结构化交付</span>
                  </div>

                  <div
                    ref={resSearchRef}
                    className="hi0-wf__res-search"
                    data-focused={researchFocused ? 'true' : undefined}
                  >
                    <Search size={14} aria-hidden="true" />
                    <span className="hi0-wf__res-search-text">
                      {researchQuery || '输入调研主题或竞品关键词…'}
                      {researchFocused && currentStep.state === 'type' ? (
                        <span className="hi0-wf__caret" aria-hidden="true" />
                      ) : null}
                    </span>
                  </div>

                  {researchLoading ? (
                    <div className="hi0-wf__res-skeletons">
                      <div />
                      <div />
                      <div />
                    </div>
                  ) : researchHasResults ? (
                    <div className="hi0-wf__res-cards">
                      <article className="hi0-wf__res-card">
                        <strong>1. 全双工实时语音 × Linux GUI 沙盒</strong>
                        <p>单帧低延迟推流与并行 Task Desktop 隔离执行，边聊边干活不断线。</p>
                      </article>
                      <article className="hi0-wf__res-card">
                        <strong>2. 四色无缝变形 Agent 光标视觉语言</strong>
                        <p>8 态统一几何切缝：物理操作 6 态 + 四角读屏取景 + 双柱暂停接手。</p>
                      </article>
                      <article className="hi0-wf__res-card hi0-wf__res-card--publish">
                        <div>
                          <strong>3. 交付物就绪：交互式对比看板</strong>
                          <p>已汇总 14 项实测指标，可一键发布至团队共享工作空间。</p>
                        </div>
                        <div
                          ref={resPublishCtaRef}
                          className="hi0-wf__cta-mock"
                          data-pressed={stepIndex === 5 && stepProgress > 0.12 && stepProgress < 0.45 ? 'true' : undefined}
                          data-done={researchPublished ? 'true' : undefined}
                        >
                          {researchPublished ? (
                            <>
                              <Check size={14} aria-hidden="true" />
                              <span>已发布至团队空间</span>
                            </>
                          ) : (
                            <span>发布交互看板</span>
                          )}
                        </div>
                      </article>
                    </div>
                  ) : (
                    <div className="hi0-wf__res-empty">等待 AI 输入关键词发起实时检索…</div>
                  )}
                </div>

                {researchModalOpen ? (
                  <div className="hi0-wf__modal-backdrop">
                    <div ref={takeoverModalRef} className="hi0-wf__modal">
                      <div className="hi0-wf__modal-head">
                        <ShieldCheck size={15} aria-hidden="true" />
                        <strong>对外发布需你亲自确认</strong>
                      </div>
                      <p className="hi0-wf__modal-desc">
                        即将把调研看板发布到公开团队链接，Hi0 已切入 <strong>⏸ 等待接手态</strong> 静候拍板：
                      </p>
                      <div className="hi0-wf__modal-actions">
                        <Button size="sm" variant="primary" onClick={handleUserConfirmTakeover}>
                          <Check size={13} aria-hidden="true" />
                          <span>确认发布 · 交还 AI</span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* LAYER 1B: Subtle Inner Viewport Aura Frame */}
          {auraMode !== 'off' ? <div className="hi0-wf__aura-frame" data-aura={auraMode} aria-hidden="true" /> : null}

          {/* LAYER 3: 4-Color Corner-Bracket Smart Target Bounding Frame + Scanline + @ref Chip */}
          {layers.targetFrame && measured.targetBox ? (
            <div
              className="hi0-wf__target-box"
              data-mode={currentStep.boxMode ?? 'lock'}
              data-chip-pos={
                currentStep.boxTarget === 'board'
                  ? 'left-side'
                  : measured.targetBox.top < 12
                    ? 'below'
                    : 'above'
              }
              style={{
                left: `${measured.targetBox.left}%`,
                top: `${measured.targetBox.top}%`,
                width: `${measured.targetBox.width}%`,
                height: `${measured.targetBox.height}%`,
              }}
              aria-hidden="true"
            >
              <span className="hi0-wf__corner hi0-wf__corner--tl" />
              <span className="hi0-wf__corner hi0-wf__corner--tr" />
              <span className="hi0-wf__corner hi0-wf__corner--br" />
              <span className="hi0-wf__corner hi0-wf__corner--bl" />
              {currentStep.boxMode === 'scan' ? <span className="hi0-wf__scanline" /> : null}
              {currentStep.boxRefLabel ? (
                <span className="hi0-wf__ref-chip">{currentStep.boxRefLabel}</span>
              ) : null}
            </div>
          ) : null}

          {/* LAYER 2: 1:1 Real-Pixel Precision Trails (Whisper-Thin Silk Comet + Architectural Drag Vector) */}
          {layers.motionTrail ? (
            <svg
              className="hi0-wf__trail-svg"
              viewBox={`0 0 ${Math.round(browserSize.w)} ${Math.round(browserSize.h)}`}
              aria-hidden="true"
            >
              <defs>
                {cometArc ? (
                  <linearGradient
                    id="hi0-wf-comet-grad"
                    gradientUnits="userSpaceOnUse"
                    x1={(cometArc.from.x / 100) * browserSize.w}
                    y1={(cometArc.from.y / 100) * browserSize.h}
                    x2={(cometArc.to.x / 100) * browserSize.w}
                    y2={(cometArc.to.y / 100) * browserSize.h}
                  >
                    <stop offset="0%" stopColor={paletteAccent} stopOpacity="0" />
                    <stop offset="60%" stopColor={paletteAccent} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={paletteAccent} stopOpacity="0.58" />
                  </linearGradient>
                ) : null}
                {measured.dragFrom && measured.dragTo ? (
                  <linearGradient
                    id="hi0-wf-drag-grad"
                    gradientUnits="userSpaceOnUse"
                    x1={(measured.dragFrom.x / 100) * browserSize.w}
                    y1={(measured.dragFrom.y / 100) * browserSize.h}
                    x2={(cursorX / 100) * browserSize.w}
                    y2={(cursorY / 100) * browserSize.h}
                  >
                    <stop offset="0%" stopColor={paletteAccent} stopOpacity="0.28" />
                    <stop offset="100%" stopColor={paletteAccent} stopOpacity="0.86" />
                  </linearGradient>
                ) : null}
              </defs>

              {/* Relocation whisper-thin mineral silk filament */}
              {cometArc && currentStep.state !== 'drag' ? (
                <path
                  key={`comet-${cometArc.key}`}
                  className="hi0-wf__comet-filament"
                  pathLength={100}
                  d={buildPixelCometPath(
                    (cometArc.from.x / 100) * browserSize.w,
                    (cometArc.from.y / 100) * browserSize.h,
                    (cometArc.to.x / 100) * browserSize.w,
                    (cometArc.to.y / 100) * browserSize.h,
                  )}
                  fill="none"
                  stroke="url(#hi0-wf-comet-grad)"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              ) : null}

              {/* Architectural CAD-precision drag vector line (single crisp 1.5px hairline, zero tacky glow blob) */}
              {measured.dragFrom && measured.dragTo && dragProgress > 0.02 ? (() => {
                const x1 = (measured.dragFrom.x / 100) * browserSize.w;
                const y1 = (measured.dragFrom.y / 100) * browserSize.h;
                const x2 = (cursorX / 100) * browserSize.w;
                const y2 = (cursorY / 100) * browserSize.h;
                const midX = (x1 + x2) / 2;
                const midY = (y1 + y2) / 2;
                const len = Math.hypot(x2 - x1, y2 - y1);
                return (
                  <g>
                    <line
                      x1={x1}
                      y1={y1}
                      x2={x2}
                      y2={y2}
                      stroke="oklch(0.98 0.008 82 / 0.72)"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                    />
                    <line
                      x1={x1}
                      y1={y1}
                      x2={x2}
                      y2={y2}
                      stroke="url(#hi0-wf-drag-grad)"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    />
                    {len > 44 ? (
                      <path
                        d={`M${(midX - 3.5).toFixed(1)} ${(midY - 3).toFixed(1)} L${(midX + 1.5).toFixed(1)} ${midY.toFixed(1)} L${(midX - 3.5).toFixed(1)} ${(midY + 3).toFixed(1)}`}
                        fill="none"
                        stroke={paletteAccent}
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ) : null}
                  </g>
                );
              })() : null}
            </svg>
          ) : null}

          {/* True-Circle Start Anchor Ring for Drag (never aspect-stretched!) */}
          {layers.motionTrail && measured.dragFrom && measured.dragTo && dragProgress > 0.02 ? (
            <span
              className="hi0-wf__drag-anchor"
              style={{
                left: `${measured.dragFrom.x}%`,
                top: `${measured.dragFrom.y}%`,
              }}
              aria-hidden="true"
            />
          ) : null}

          {/* LAYER 4A: Surface Ground Impact Ripple on Click or Drag Release */}
          {layers.motionTrail && (currentStep.state === 'click' || showDragReleaseRipple) ? (
            <span
              key={`ground-ripple-${burstSeq}-${showDragReleaseRipple ? 'rel' : 'clk'}`}
              className="hi0-wf__ground-ripple"
              style={{
                left: `${cursorX}%`,
                top: `${cursorY}%`,
              }}
              aria-hidden="true"
            />
          ) : null}

          {/* LAYER 4B: Floating Right-Edge Scroll Progress Gauge */}
          {layers.scrollGauge && currentStep.state === 'scroll' ? (
            <div className="hi0-wf__scroll-gauge" aria-hidden="true">
              <span className="hi0-wf__scroll-gauge-track">
                <span className="hi0-wf__scroll-gauge-thumb" style={{ top: `${Math.min(72, scrollPct * 0.72)}%` }} />
              </span>
              <span className="hi0-wf__scroll-gauge-readout">↓ {currentScrollPx}px</span>
            </div>
          ) : null}

          {/* LAYER 5: Screen-Studio Style Keystroke / Gesture Echo HUD Pill */}
          {layers.keystrokeHud && currentStep.hudBadge ? (
            <div className="hi0-wf__hud-pill" data-kind={currentStep.hudBadge.kind} aria-hidden="true">
              {currentStep.hudBadge.kind === 'keys' ? <Keyboard size={13} /> : null}
              {currentStep.hudBadge.kind === 'scroll' ? <ArrowDownUp size={13} /> : null}
              {currentStep.hudBadge.kind === 'takeover' ? <Lock size={13} /> : null}
              <span className="hi0-wf__hud-text">
                {currentStep.hudBadge.kind === 'keys'
                  ? (is2048 ? urlText : researchQuery) || currentStep.hudBadge.label
                  : currentStep.hudBadge.label}
              </span>
              {currentStep.hudBadge.keycap ? (
                <kbd className="hi0-wf__hud-keycap">
                  {currentStep.hudBadge.keycap === 'Enter' ? <CornerDownLeft size={10} /> : null}
                  <span>
                    {currentStep.hudBadge.kind === 'scroll'
                      ? `↓ ${currentScrollPx}px`
                      : currentStep.hudBadge.keycap}
                  </span>
                </kbd>
              ) : null}
            </div>
          ) : null}

          {/* Human Black System Cursor Reference (Bottom-Left) */}
          <div className="hi0-rep-human-ref" aria-hidden="true">
            <svg width="18" height="20" viewBox="0 0 18 20" fill="none">
              <path
                d="M2.2 1.8L2.2 15.8L5.8 12.6L8.4 18.2L10.6 17.2L8.1 11.7L13.1 11.5L2.2 1.8Z"
                className="hi0-rep-human-ref__arrow"
                strokeWidth="1.6"
                paintOrder="stroke fill"
                strokeLinejoin="round"
              />
            </svg>
            <span className="hi0-rep-human-ref__tag">你的系统黑鼠标（参照）</span>
          </div>

          {/* LIVE 34px AI AGENT CURSOR ACTOR + LAYER 6 EDGE-AWARE MICRO-PILL */}
          <div
            className="hi0-wf__actor"
            data-tip-anchored={isTipAnchored ? 'true' : undefined}
            data-dragging={currentStep.state === 'drag' ? 'true' : undefined}
            style={{
              left: `${cursorX}%`,
              top: `${cursorY}%`,
            }}
          >
            <ChromaticRingGlyph
              state={currentStep.state}
              palette={palette}
              variant={variant}
              size={32}
              slowMo={slowMo}
              burstSeq={burstSeq}
            />
            {layers.actionPill ? (
              <span
                className="hi0-wf__actor-pill"
                data-state={currentStep.state}
                data-flip-left={pillFlipLeft ? 'true' : undefined}
                data-flip-up={pillFlipUp ? 'true' : undefined}
              >
                <span className="hi0-wf__actor-pill-dot" />
                <span>{currentStep.pillText}</span>
              </span>
            ) : null}
          </div>
        </div>

        {/* RIGHT: Synced 58px Live Microscope + Clickable Step Timeline */}
        <aside className="hi0-wf__sidebar" aria-label="实时同步显微镜与任务步骤流">
          <div className="hi0-wf__sync-micro">
            <div className="hi0-wf__sync-glyph">
              <ChromaticRingGlyph
                state={currentStep.state}
                palette={palette}
                variant={variant}
                size={58}
                slowMo={slowMo}
                burstSeq={burstSeq}
              />
            </div>
            <div className="hi0-wf__sync-meta">
              <span className="hi0-wf__sync-kicker">
                步骤 {stepIndex + 1} / {scenario.steps.length} · 实时变形放大
              </span>
              <strong>
                {currentStateMeta.label} · {currentStateMeta.enLabel}
              </strong>
              <p>{currentStep.detail}</p>
            </div>
          </div>

          <div className="hi0-wf__timeline">
            {scenario.steps.map((step, idx) => {
              const isActive = idx === stepIndex;
              const isDone = idx < stepIndex;
              return (
                <ChromeButton
                  key={step.id}
                  className="hi0-wf__step-row"
                  data-active={isActive ? 'true' : undefined}
                  data-done={isDone ? 'true' : undefined}
                  onClick={() => jumpToStep(idx)}
                >
                  <span className="hi0-wf__step-num">
                    {isDone ? <Check size={11} aria-hidden="true" /> : idx + 1}
                  </span>
                  <span className="hi0-wf__step-body">
                    <span className="hi0-wf__step-title">{step.title}</span>
                    {isActive ? (
                      <span className="hi0-wf__step-bar">
                        <span style={{ width: `${Math.round(stepProgress * 100)}%` }} />
                      </span>
                    ) : null}
                  </span>
                  <span className="hi0-wf__step-tag" data-state={step.state}>
                    {step.state}
                  </span>
                </ChromeButton>
              );
            })}
          </div>
        </aside>
      </div>
    </section>
  );
}
