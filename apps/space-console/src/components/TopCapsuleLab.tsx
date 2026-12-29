import { useMemo, useState } from 'react';
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from 'motion/react';
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Home,
  LayoutGrid,
  Plus,
  Square,
  X,
} from 'lucide-react';
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  type PixelStatusVariant,
} from '../agent-island/MotionPrimitives';
import { useDocumentTheme } from '../lib/use-document-theme';
import { Button, ChromeButton } from '../ui';
import './top-capsule-lab.css';

type CapsuleScenarioId =
  | 'single-running'
  | 'multi-parallel'
  | 'all-idle'
  | 'main-running'
  | 'waiting-human';

type CapsuleBackdropId = 'bright-sky' | 'abyss-night' | 'split-horizon';
type CapsuleShellTone = 'auto' | 'light' | 'dark';

interface MockSpaceItem {
  id: string;
  compactLabel: string;
  fullTitle: string;
  status: 'running' | 'waiting_human' | 'delivered' | 'idle' | 'external';
  external?: boolean;
  phaseText: string;
  pixelVariant?: PixelStatusVariant;
  clock?: string;
  steps: Array<{
    key: string;
    label: string;
    status: 'completed' | 'running' | 'failed';
    count?: number;
  }>;
  question?: {
    text: string;
    options: string[];
  };
}

interface ScenarioConfig {
  id: CapsuleScenarioId;
  label: string;
  desc: string;
  defaultActiveId: string;
  spaces: MockSpaceItem[];
  mainRunningPhase?: string;
  mainPixelVariant?: PixelStatusVariant;
  mainClock?: string;
  mainSteps?: MockSpaceItem['steps'];
  subtitleSample: string;
}

const SCENARIOS: readonly ScenarioConfig[] = [
  {
    id: 'single-running',
    label: '单任务运行中',
    desc: '原版 36px 灵动岛 + 左侧独立圆钮 [⊞ 2]，点击灵动岛原地弹簧展开（不另弹下方方框）',
    defaultActiveId: 'task-2048',
    subtitleSample: '向右合并，先把 512 锁在角落里。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'running',
        phaseText: '操控实时画面…',
        pixelVariant: 'ripple',
        clock: '0:18',
        steps: [
          { key: 's1', label: '打开 play2048.co', status: 'completed', count: 1 },
          { key: 's2', label: '操控实时画面…', status: 'completed', count: 4 },
          { key: 's3', label: '执行浏览器脚本…', status: 'running', count: 1 },
        ],
      },
    ],
  },
  {
    id: 'multi-parallel',
    label: '多任务并行',
    desc: '多个桌面并行时，左侧 [⊞ 4] 一键切屏，灵动岛原地展开后顶部提供滑动胶囊 Tab 切换查看各任务进度',
    defaultActiveId: 'task-2048',
    subtitleSample: '两个桌面都在跑，点左上圆钮可以随时切过去看。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'running',
        phaseText: '执行浏览器脚本…',
        pixelVariant: 'pulse',
        clock: '0:42',
        steps: [
          { key: 'm1', label: '打开 play2048.co', status: 'completed', count: 1 },
          { key: 'm2', label: '执行浏览器脚本…', status: 'running', count: 1 },
        ],
      },
      {
        id: 'task-hn',
        compactLabel: 'HN 调研',
        fullTitle: 'Hacker News 今日热点调研看板',
        status: 'delivered',
        phaseText: '已交付',
        steps: [
          { key: 'h1', label: '浏览网页并收集信息…', status: 'completed', count: 3 },
          { key: 'h2', label: '发布交互作品到舞台…', status: 'completed', count: 1 },
        ],
      },
      {
        id: 'ext:claude-code',
        compactLabel: 'Claude Code',
        fullTitle: 'Claude Code',
        status: 'external',
        external: true,
        phaseText: '运行中',
        pixelVariant: 'scan',
        steps: [],
      },
    ],
  },
  {
    id: 'all-idle',
    label: '无运行中（28px 静谧态）',
    desc: '全部任务完成后自动收细为原版 28px 静谧低干扰胶囊（悬停恢复 100% 不透明），点击可原地展开看执行记录',
    defaultActiveId: 'task-2048',
    subtitleSample: '两项任务都做好了，随时点灵动岛查看执行记录。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'idle',
        phaseText: '已完成',
        steps: [
          { key: 'i1', label: '打开 play2048.co', status: 'completed', count: 1 },
          { key: 'i2', label: '操控实时画面…', status: 'completed', count: 12 },
        ],
      },
      {
        id: 'task-survivor',
        compactLabel: '暗夜幸存者',
        fullTitle: '暗夜幸存者肉鸽小游戏',
        status: 'delivered',
        phaseText: '已交付',
        steps: [
          { key: 'i3', label: '构思方案与编写代码…', status: 'completed', count: 2 },
          { key: 'i4', label: '视觉与交互验收…', status: 'completed', count: 1 },
          { key: 'i5', label: '发布交互作品到舞台…', status: 'completed', count: 1 },
        ],
      },
    ],
  },
  {
    id: 'main-running',
    label: '主空间单跑',
    desc: '仅主空间运行（totalSpaces = 1）时，左侧为纯粹 36×36 正圆切屏按钮 [⊞]，右侧 36px 灵动岛实时运转',
    defaultActiveId: 'home',
    subtitleSample: '正在帮你整理桌面文件，很快就好。',
    spaces: [],
    mainRunningPhase: '正在执行脚本与整理结果…',
    mainPixelVariant: 'pulse',
    mainClock: '0:09',
    mainSteps: [
      { key: 'mr1', label: '扫描工作区目录', status: 'completed', count: 1 },
      { key: 'mr2', label: '正在执行脚本与整理结果…', status: 'running', count: 1 },
    ],
  },
  {
    id: 'waiting-human',
    label: '等待人工确认',
    desc: '原版琥珀光沿 + 呼吸像素阵；点击后原地展开出待确认选项卡片，浅色瓷白与深色黑曜石均保持高对比度',
    defaultActiveId: 'home',
    subtitleSample: '竞品报告那边需要你确认一下导出格式。',
    spaces: [
      {
        id: 'task-report',
        compactLabel: '竞品报告',
        fullTitle: '2026 Q4 竞品调研报告',
        status: 'waiting_human',
        phaseText: '需要你确认一下才能继续',
        pixelVariant: 'breathe',
        clock: '1:05',
        steps: [
          { key: 'w1', label: '浏览网页并收集信息…', status: 'completed', count: 5 },
          { key: 'w2', label: '等待你的确认…', status: 'running', count: 1 },
        ],
        question: {
          text: '报告数据已汇总完毕，希望输出为哪种交付形式？',
          options: ['交互式看板网页', '精简 Markdown 报告', '两者都要'],
        },
      },
    ],
  },
];

const BACKDROPS: readonly { id: CapsuleBackdropId; label: string }[] = [
  { id: 'bright-sky', label: '亮白天空白雪山' },
  { id: 'abyss-night', label: '深海曜黑夜空' },
  { id: 'split-horizon', label: '高反差明暗地平线' },
];

interface SplitDynamicIslandPreviewProps {
  scenario: ScenarioConfig;
  activeId: string;
  shellTheme: 'light' | 'dark';
  onSelectActive: (id: string) => void;
  popoverOpen: boolean;
  onTogglePopover: () => void;
  overviewOpen: boolean;
  onToggleOverview: () => void;
  interactive?: boolean;
}

function SplitDynamicIslandPreview({
  scenario,
  activeId,
  shellTheme,
  onSelectActive,
  popoverOpen,
  onTogglePopover,
  overviewOpen,
  onToggleOverview,
  interactive = true,
}: SplitDynamicIslandPreviewProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const obsidianScope = shellTheme === 'dark' ? 'dark-obsidian' : undefined;
  const internalSpaces = scenario.spaces.filter((s) => !s.external);
  const externalSpaces = scenario.spaces.filter((s) => s.external);
  const totalSpacesCount = 1 + scenario.spaces.length;

  const activeExternal = externalSpaces.find((s) => s.id === activeId) ?? null;
  const runningSpaces = internalSpaces.filter(
    (s) => s.status === 'running' || s.status === 'waiting_human',
  );
  const focusedSpace =
    internalSpaces.find((s) => s.id === activeId) ??
    runningSpaces[0] ??
    internalSpaces[0] ??
    null;

  const isMainOnlyRunning = !focusedSpace && Boolean(scenario.mainRunningPhase);
  const isWaitingHuman = focusedSpace?.status === 'waiting_human';
  const isFlowRunning =
    isMainOnlyRunning ||
    focusedSpace?.status === 'running' ||
    focusedSpace?.status === 'waiting_human';

  const islandState: 'working' | 'alert' | 'ready' = isWaitingHuman
    ? 'alert'
    : isFlowRunning || Boolean(activeExternal)
      ? 'working'
      : 'ready';

  const isSereneIdle = !popoverOpen && islandState === 'ready';

  const dotStatus = isMainOnlyRunning
    ? 'running'
    : activeExternal
      ? 'running'
      : (focusedSpace?.status ?? 'idle');

  const spaceTag = activeExternal
    ? activeExternal.compactLabel
    : focusedSpace
      ? focusedSpace.compactLabel
      : null;

  const phaseText = activeExternal
    ? activeExternal.phaseText
    : isMainOnlyRunning
      ? scenario.mainRunningPhase!
      : focusedSpace
        ? focusedSpace.phaseText
        : '执行记录';

  const pixelVariant: PixelStatusVariant = activeExternal
    ? (activeExternal.pixelVariant ?? 'scan')
    : isMainOnlyRunning
      ? (scenario.mainPixelVariant ?? 'pulse')
      : (focusedSpace?.pixelVariant ?? 'ring');

  const showPixelMatrix = isFlowRunning || Boolean(activeExternal);
  const showInlineStop = Boolean(isFlowRunning && !isWaitingHuman && !activeExternal);

  const otherSpaceAttention: 'waiting' | 'running' | null = (() => {
    if (scenario.spaces.some((s) => s.id !== activeId && s.status === 'waiting_human')) {
      return 'waiting';
    }
    if (
      scenario.spaces.some(
        (s) => s.id !== activeId && (s.status === 'running' || s.external),
      )
    ) {
      return 'running';
    }
    return null;
  })();

  const diSpring = reducedMotion
    ? { duration: 0.12 }
    : { type: 'spring' as const, stiffness: 400, damping: 30, mass: 0.8 };

  const popoverTitle = isMainOnlyRunning
    ? '主空间任务'
    : (focusedSpace?.fullTitle ?? activeExternal?.fullTitle ?? '执行记录');
  const popoverSteps = isMainOnlyRunning
    ? (scenario.mainSteps ?? [])
    : (focusedSpace?.steps ?? []);
  const popoverClock = isMainOnlyRunning ? scenario.mainClock : focusedSpace?.clock;

  return (
    <div className="hi0-cap-root" data-shell-theme={shellTheme}>
      <div className="hi0-cap-split-row">
        {/* Left Detached Round Desktop Switcher Button */}
        <ChromeButton
          className="hi0-cap-orb"
          data-hi0-scope={obsidianScope}
          data-shell-theme={shellTheme}
          data-open={overviewOpen ? 'true' : undefined}
          data-serene={isSereneIdle ? 'true' : undefined}
          data-multi={totalSpacesCount > 1 ? 'true' : undefined}
          aria-label="切换桌面"
          onClick={interactive ? onToggleOverview : undefined}
        >
          <LayoutGrid size={isSereneIdle ? 13 : 14} strokeWidth={2} aria-hidden="true" />
          {totalSpacesCount > 1 ? (
            <span className="hi0-cap-orb__count tabular-nums">
              <RollingNumber value={String(totalSpacesCount)} />
            </span>
          ) : null}
          {otherSpaceAttention ? (
            <span
              className="hi0-cap-orb__attention"
              data-attention={otherSpaceAttention}
              aria-hidden="true"
            />
          ) : null}
        </ChromeButton>

        {/* Main Original Morphing Dynamic Island (in-place expansion!) */}
        <m.div
          layout={!reducedMotion}
          transition={{ layout: diSpring }}
          className="hi0-cap-island"
          data-hi0-scope={obsidianScope}
          data-shell-theme={shellTheme}
          data-state={islandState}
          data-serene={isSereneIdle ? 'true' : undefined}
          data-open={interactive && popoverOpen ? 'true' : undefined}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            {!(interactive && popoverOpen) ? (
              <m.div
                key="cap-collapsed"
                layout={reducedMotion ? false : 'position'}
                className="hi0-cap-island__pill-row"
                data-serene={isSereneIdle ? 'true' : undefined}
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: {
                    delay: reducedMotion ? 0 : 0.03,
                    duration: 0.16,
                    ease: [0.16, 1, 0.3, 1],
                  },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <ChromeButton
                  className="hi0-cap-island__main"
                  onClick={interactive ? onTogglePopover : undefined}
                >
                  <span className="hi0-cap-island__left">
                    {activeExternal ? (
                      <span className="hi0-cap-island__avatar" data-working="true" aria-hidden="true">
                        <Bot size={13} strokeWidth={1.9} />
                      </span>
                    ) : isFlowRunning && !isWaitingHuman ? (
                      <span className="hi0-cap-island__avatar" data-working="true" aria-hidden="true">
                        <span className="hi0-cap-island__core-dot" />
                      </span>
                    ) : (
                      <span className="hi0-cap-dot" data-status={dotStatus} aria-hidden="true" />
                    )}

                    {spaceTag ? (
                      <>
                        <span className="hi0-cap-island__space-tag">{spaceTag}</span>
                        <span className="hi0-cap-island__sep" aria-hidden="true">
                          ·
                        </span>
                      </>
                    ) : null}

                    <MorphingLabel text={phaseText} className="hi0-cap-island__phase" title={phaseText} />
                  </span>

                  <span className="hi0-cap-island__right">
                    {showPixelMatrix ? (
                      <PixelStatusMatrix
                        variant={pixelVariant}
                        color={isWaitingHuman ? 'var(--hi0-warning)' : 'var(--hi0-accent-text)'}
                        size={14}
                        active={!reducedMotion}
                      />
                    ) : null}

                    {runningSpaces.length > 1 ? (
                      <span className="hi0-cap-island__badge tabular-nums">
                        <RollingNumber value={String(runningSpaces.length)} />
                      </span>
                    ) : null}

                    {!showInlineStop ? (
                      <ChevronDown
                        size={12}
                        strokeWidth={2.1}
                        className="hi0-cap-island__chevron"
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                </ChromeButton>

                {showInlineStop ? (
                  <ChromeButton
                    className="hi0-cap-island__stop"
                    onClick={interactive ? onTogglePopover : undefined}
                  >
                    <Square size={9} fill="currentColor" aria-hidden="true" />
                    <span>停止</span>
                  </ChromeButton>
                ) : null}
              </m.div>
            ) : (
              <m.div
                key="cap-expanded"
                layout={reducedMotion ? false : 'position'}
                className="hi0-cap-popover"
                initial={{ opacity: 0, scale: reducedMotion ? 1 : 0.97 }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  transition: {
                    delay: reducedMotion ? 0 : 0.04,
                    duration: 0.2,
                    ease: [0.16, 1, 0.3, 1],
                  },
                }}
                exit={{
                  opacity: 0,
                  scale: reducedMotion ? 1 : 0.98,
                  transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
                }}
              >
                <div className="hi0-cap-popover__bar">
                  {internalSpaces.length > 1 ? (
                    <LayoutGroup id="hi0-lab-di-tabs">
                      <div className="hi0-cap-popover__chips">
                        {internalSpaces.map((sp) => {
                          const selected = sp.id === focusedSpace?.id;
                          return (
                            <ChromeButton
                              key={sp.id}
                              className="hi0-cap-popover__chip"
                              data-active={selected ? 'true' : undefined}
                              onClick={() => onSelectActive(sp.id)}
                            >
                              {selected ? (
                                <m.span
                                  layoutId="hi0-lab-di-thumb"
                                  className="hi0-cap-popover__chip-thumb"
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span className="hi0-cap-popover__chip-inner">
                                <span className="hi0-cap-dot" data-status={sp.status} aria-hidden="true" />
                                <span>{sp.compactLabel}</span>
                              </span>
                            </ChromeButton>
                          );
                        })}
                      </div>
                    </LayoutGroup>
                  ) : (
                    <span className="hi0-cap-popover__title">
                      <span className="hi0-cap-dot" data-status={dotStatus} aria-hidden="true" />
                      <span>{popoverTitle}</span>
                    </span>
                  )}

                  <div className="hi0-cap-popover__tools">
                    {popoverClock ? (
                      <span className="hi0-cap-popover__clock tabular-nums">{popoverClock}</span>
                    ) : (
                      <span className="hi0-cap-popover__status">{phaseText}</span>
                    )}
                    <ChromeButton
                      className="hi0-cap-popover__close"
                      aria-label="收起"
                      onClick={onTogglePopover}
                    >
                      <X size={13} strokeWidth={2.2} aria-hidden="true" />
                    </ChromeButton>
                  </div>
                </div>

                {internalSpaces.length > 1 ? (
                  <span className="hi0-cap-popover__subtitle">{popoverTitle}</span>
                ) : null}

                {popoverSteps.length > 0 ? (
                  <ol className="hi0-cap-popover__steps">
                    {popoverSteps.map((st) => (
                      <li key={st.key} className="hi0-cap-popover__step" data-status={st.status}>
                        <span className="hi0-cap-popover__step-icon" aria-hidden="true">
                          {st.status === 'completed' ? (
                            <Check size={12} strokeWidth={2.4} />
                          ) : st.status === 'failed' ? (
                            <AlertCircle size={12} strokeWidth={2.2} />
                          ) : (
                            <span className="hi0-cap-popover__step-dot" />
                          )}
                        </span>
                        <span className="hi0-cap-popover__step-label">{st.label}</span>
                        {st.count && st.count > 1 ? (
                          <span className="hi0-cap-popover__step-count tabular-nums">×{st.count}</span>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                ) : null}

                {focusedSpace?.question ? (
                  <div className="hi0-cap-popover__question">
                    <p className="hi0-cap-popover__qtext">{focusedSpace.question.text}</p>
                    <div className="hi0-cap-popover__qopts">
                      {focusedSpace.question.options.map((opt) => (
                        <Button key={opt} size="sm" variant="secondary" onClick={onTogglePopover}>
                          {opt}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="hi0-cap-popover__footer">
                  {focusedSpace && activeId !== focusedSpace.id ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        onSelectActive(focusedSpace.id);
                        onTogglePopover();
                      }}
                    >
                      <ArrowUpRight size={13} aria-hidden="true" />
                      <span>打开空间</span>
                    </Button>
                  ) : (
                    <span className="hi0-cap-popover__hint">
                      {isFlowRunning ? '交付物完成后自动在当前桌面打开' : '已保留本次执行记录'}
                    </span>
                  )}
                  {isFlowRunning ? (
                    <Button size="sm" variant="danger" onClick={onTogglePopover}>
                      <Square size={10} aria-hidden="true" />
                      <span>停止</span>
                    </Button>
                  ) : null}
                </div>
              </m.div>
            )}
          </AnimatePresence>
        </m.div>
      </div>

      {/* Interactive Mission Control Spaces Band preview */}
      {interactive && overviewOpen ? (
        <div
          className="hi0-cap-overview"
          data-hi0-scope={obsidianScope}
          data-shell-theme={shellTheme}
        >
          <ChromeButton
            className="hi0-cap-overview__card"
            data-active={activeId === 'home' ? 'true' : undefined}
            onClick={() => {
              onSelectActive('home');
              onToggleOverview();
            }}
          >
            <Home size={14} strokeWidth={2} aria-hidden="true" />
            <span>主空间</span>
          </ChromeButton>
          {scenario.spaces.map((sp) => (
            <ChromeButton
              key={sp.id}
              className="hi0-cap-overview__card"
              data-active={activeId === sp.id ? 'true' : undefined}
              onClick={() => {
                onSelectActive(sp.id);
                onToggleOverview();
              }}
            >
              {sp.external ? (
                <Bot size={14} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <span className="hi0-cap-dot" data-status={sp.status} aria-hidden="true" />
              )}
              <span>{sp.compactLabel}</span>
            </ChromeButton>
          ))}
          <ChromeButton className="hi0-cap-overview__card hi0-cap-overview__card--add" onClick={onToggleOverview}>
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            <span>新任务</span>
          </ChromeButton>
        </div>
      ) : null}
    </div>
  );
}

export function TopCapsuleLab() {
  const docTheme = useDocumentTheme();
  const [scenarioId, setScenarioId] = useState<CapsuleScenarioId>('single-running');
  const [backdrop, setBackdrop] = useState<CapsuleBackdropId>('bright-sky');
  const [shellTone, setShellTone] = useState<CapsuleShellTone>('auto');
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);
  const [overviewOpen, setOverviewOpen] = useState<boolean>(false);
  const [activeIdsByScenario, setActiveIdsByScenario] = useState<Record<string, string>>({});

  const scenario = useMemo(
    () => SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0],
    [scenarioId],
  );

  const activeId = activeIdsByScenario[scenario.id] ?? scenario.defaultActiveId;
  const resolvedShellTheme: 'light' | 'dark' = shellTone === 'auto' ? docTheme : shellTone;

  const setActiveId = (nextId: string) => {
    setActiveIdsByScenario((prev) => ({ ...prev, [scenario.id]: nextId }));
  };

  return (
    <div className="hi0-caplab">
      {/* Control Bar */}
      <section className="hi0-caplab__controls" aria-label="原版灵动岛 + 独立切屏圆钮调试台">
        <div className="hi0-caplab__ctrl-group">
          <span className="hi0-caplab__ctrl-label">1. 真实执行场景</span>
          <div className="hi0-caplab__chip-row">
            {SCENARIOS.map((sc) => (
              <ChromeButton
                key={sc.id}
                className="hi0-caplab__chip"
                data-active={scenarioId === sc.id ? 'true' : undefined}
                onClick={() => {
                  setScenarioId(sc.id);
                  setPopoverOpen(false);
                  setOverviewOpen(false);
                }}
              >
                {sc.label}
              </ChromeButton>
            ))}
          </div>
        </div>

        <div className="hi0-caplab__ctrl-group">
          <span className="hi0-caplab__ctrl-label">2. 灵动岛主题材质</span>
          <div className="hi0-caplab__chip-row">
            {(
              [
                { id: 'auto', label: '跟随系统主题（原版）' },
                { id: 'light', label: '浅色瓷白（Cloud）' },
                { id: 'dark', label: '深色黑曜石（Abyss）' },
              ] as const
            ).map((item) => (
              <ChromeButton
                key={item.id}
                className="hi0-caplab__chip"
                data-active={shellTone === item.id ? 'true' : undefined}
                onClick={() => setShellTone(item.id)}
              >
                {item.label}
              </ChromeButton>
            ))}
          </div>
        </div>

        <div className="hi0-caplab__ctrl-group">
          <span className="hi0-caplab__ctrl-label">3. 桌面壁纸背景</span>
          <div className="hi0-caplab__chip-row">
            {BACKDROPS.map((bg) => (
              <ChromeButton
                key={bg.id}
                className="hi0-caplab__chip"
                data-active={backdrop === bg.id ? 'true' : undefined}
                onClick={() => setBackdrop(bg.id)}
              >
                {bg.label}
              </ChromeButton>
            ))}
          </div>
        </div>

        <p className="hi0-caplab__scenario-desc">{scenario.desc}</p>
      </section>

      {/* Live 1:1 Interactive Stage */}
      <section className="hi0-caplab__section" aria-label="1:1 实时交互舞台">
        <div className="hi0-caplab__section-head">
          <div>
            <h2>原版灵动岛（36px / 28px 原地变形 · 浅瓷白 × 深曜石）+ 左侧独立切屏圆钮</h2>
            <p>
              点击右侧灵动岛体验原版原地弹簧展开（无多余悬浮二级框），点击左侧 [⊞ N] 切换桌面总览。
            </p>
          </div>
          <div className="hi0-caplab__stage-toggles">
            <Button
              size="sm"
              variant={overviewOpen ? 'primary' : 'secondary'}
              onClick={() => {
                setPopoverOpen(false);
                setOverviewOpen((v) => !v);
              }}
            >
              {overviewOpen ? '收起切屏总览' : '点左侧 ⊞ 切屏'}
            </Button>
            <Button
              size="sm"
              variant={popoverOpen ? 'primary' : 'secondary'}
              onClick={() => {
                setOverviewOpen(false);
                setPopoverOpen((v) => !v);
              }}
            >
              {popoverOpen ? '收起灵动岛' : '点灵动岛原地展开'}
            </Button>
          </div>
        </div>

        <div className="hi0-caplab__stage" data-backdrop={backdrop}>
          <div className="hi0-caplab__stage-top">
            <SplitDynamicIslandPreview
              scenario={scenario}
              activeId={activeId}
              shellTheme={resolvedShellTheme}
              onSelectActive={setActiveId}
              popoverOpen={popoverOpen}
              onTogglePopover={() => {
                setOverviewOpen(false);
                setPopoverOpen((v) => !v);
              }}
              overviewOpen={overviewOpen}
              onToggleOverview={() => {
                setPopoverOpen(false);
                setOverviewOpen((v) => !v);
              }}
            />
          </div>

          {/* Real 56px top live-subtitle clearance check */}
          <div
            className="hi0-caplab__subtitle-sample"
            data-suppressed={popoverOpen || overviewOpen ? 'true' : undefined}
            data-backdrop={backdrop}
          >
            {scenario.subtitleSample}
          </div>

          <div className="hi0-caplab__stage-orb" aria-hidden="true" />
        </div>
      </section>

      {/* All 5 States At-a-Glance Gallery */}
      <section className="hi0-caplab__section" aria-label="全 5 态横向对照">
        <div className="hi0-caplab__section-head">
          <div>
            <h2>全 5 种真实状态一览（点击任意行即可切换到上方大舞台）</h2>
            <p>
              工作态 36px，静谧完成态自动收细到 28px，浅色模式为原版瓷白 Cloud，深色模式为原版黑曜石 Abyss。
            </p>
          </div>
        </div>

        <div className="hi0-caplab__gallery">
          {SCENARIOS.map((sc) => {
            const selected = sc.id === scenarioId;
            return (
              <div
                key={sc.id}
                className="hi0-caplab__gallery-card"
                data-selected={selected ? 'true' : undefined}
                onClick={() => {
                  setScenarioId(sc.id);
                  setPopoverOpen(false);
                  setOverviewOpen(false);
                }}
              >
                <div className="hi0-caplab__gallery-meta">
                  <strong>{sc.label}</strong>
                  <span>{sc.desc}</span>
                </div>
                <div className="hi0-caplab__gallery-preview" data-backdrop={backdrop}>
                  <SplitDynamicIslandPreview
                    scenario={sc}
                    activeId={sc.defaultActiveId}
                    shellTheme={resolvedShellTheme}
                    onSelectActive={() => undefined}
                    popoverOpen={false}
                    onTogglePopover={() => undefined}
                    overviewOpen={false}
                    onToggleOverview={() => undefined}
                    interactive={false}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
