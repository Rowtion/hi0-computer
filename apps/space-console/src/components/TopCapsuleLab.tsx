import { useMemo, useState } from 'react';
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
import { Button, ChromeButton } from '../ui';
import './top-capsule-lab.css';

type CapsuleVariantId =
  | 'frosted-3zone'
  | 'split-dual-island'
  | 'obsidian-dynamic'
  | 'focused-compact';

type CapsuleScenarioId =
  | 'single-running'
  | 'multi-parallel'
  | 'all-idle'
  | 'main-running'
  | 'waiting-human';

type CapsuleBackdropId = 'bright-sky' | 'abyss-night' | 'split-horizon';

interface MockSpaceItem {
  id: string;
  compactLabel: string;
  fullTitle: string;
  status: 'running' | 'waiting_human' | 'delivered' | 'idle' | 'external';
  external?: boolean;
  phaseText: string;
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
  mainClock?: string;
  mainSteps?: MockSpaceItem['steps'];
  subtitleSample: string;
}

const SCENARIOS: readonly ScenarioConfig[] = [
  {
    id: 'single-running',
    label: '单任务运行中',
    desc: '经典场景：「2048 冲高分」自动压缩为「2048」，中区实时显示执行阶段',
    defaultActiveId: 'task-2048',
    subtitleSample: '向右合并，先把 512 锁在角落里。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'running',
        phaseText: '操控实时画面…',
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
    desc: '2 个后台任务 + 外部 Claude Code 共存，检验多标签溢出与主次层次',
    defaultActiveId: 'task-2048',
    subtitleSample: '两个桌面都在跑，你可以随时切过去看进展。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'running',
        phaseText: '执行浏览器脚本…',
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
        phaseText: '作品已交付到桌面',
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
        phaseText: '正在运行测试…',
        steps: [],
      },
    ],
  },
  {
    id: 'all-idle',
    label: '无运行中（看记录）',
    desc: '所有任务结束后中间依然常驻，点开可回看刚才的执行流记录（无误报红停按钮）',
    defaultActiveId: 'task-2048',
    subtitleSample: '两项任务都做好了，随时点上面查看记录。',
    spaces: [
      {
        id: 'task-2048',
        compactLabel: '2048',
        fullTitle: '2048 冲高分',
        status: 'idle',
        phaseText: '执行已完成',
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
        phaseText: '作品已交付到桌面',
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
    desc: '无后台 Task Desktop 时，主空间直接执行操作也会优雅浮现顶部胶囊',
    defaultActiveId: 'home',
    subtitleSample: '正在帮你整理桌面文件，很快就好。',
    spaces: [],
    mainRunningPhase: '正在执行脚本与整理结果…',
    mainClock: '0:09',
    mainSteps: [
      { key: 'mr1', label: '扫描工作区目录', status: 'completed', count: 1 },
      { key: 'mr2', label: '正在执行脚本与整理结果…', status: 'running', count: 1 },
    ],
  },
  {
    id: 'waiting-human',
    label: '等待人工确认',
    desc: '后台任务卡在关键决策点，中区亮起柔和琥珀点，点击直接弹出选项按钮',
    defaultActiveId: 'home',
    subtitleSample: '竞品报告那边需要你确认一下导出格式。',
    spaces: [
      {
        id: 'task-report',
        compactLabel: '竞品报告',
        fullTitle: '2026 Q4 竞品调研报告',
        status: 'waiting_human',
        phaseText: '需要你确认一下才能继续',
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

interface VariantSpec {
  id: CapsuleVariantId;
  badge: string;
  title: string;
  subtitle: string;
  pros: string;
}

const CAPSULE_VARIANTS: readonly VariantSpec[] = [
  {
    id: 'frosted-3zone',
    badge: '方案 A · 现行精修',
    title: '云雾三段磨砂（Frosted 3-Zone）',
    subtitle: '左桌面极简标签 | 中常驻执行流 | 右切屏数标',
    pros: '跟当前你喜欢的磨砂质感一脉相承，三区清晰、双主题自适应、结构最稳。',
  },
  {
    id: 'split-dual-island',
    badge: '方案 B · 呼吸感推荐',
    title: '透气双岛分治（Split Dual-Island）',
    subtitle: '左岛：空间切换 + ⊞ ｜ 右岛：独立执行流胶囊',
    pros: '把「切空间」和「看执行」拆成两个间距 8px 的轻盈浮岛，多任务永不拥挤。',
  },
  {
    id: 'obsidian-dynamic',
    badge: '方案 C · 抗壁纸最强',
    title: '深曜灵动岛（Obsidian Dynamic Pill）',
    subtitle: '不着色中性深蓝黑曜石底 + 0.5px 冷月白顶光沿',
    pros: '借鉴 MiniDock / Glance 灵动岛：无论极亮雪山天空还是深色壁纸都保持满分锐利对比度。',
  },
  {
    id: 'focused-compact',
    badge: '方案 D · 极窄零遮挡',
    title: '聚焦极窄单岛（Focused Compact）',
    subtitle: '左区只显当前空间标签，其余全部收敛进右侧 ⊞(N)',
    pros: '总宽永远锁定在 280px 左右，多开 6 个桌面也不挤占屏幕顶栏或遮挡字幕。',
  },
];

const BACKDROPS: readonly { id: CapsuleBackdropId; label: string }[] = [
  { id: 'bright-sky', label: '亮白天空白雪山' },
  { id: 'abyss-night', label: '深海曜黑夜空' },
  { id: 'split-horizon', label: '高反差明暗地平线' },
];

interface CapsulePreviewProps {
  variant: CapsuleVariantId;
  scenario: ScenarioConfig;
  activeId: string;
  onSelectActive: (id: string) => void;
  popoverOpen: boolean;
  onTogglePopover: () => void;
  overviewOpen: boolean;
  onToggleOverview: () => void;
  compactCard?: boolean;
}

function CapsuleSpecimen({
  variant,
  scenario,
  activeId,
  onSelectActive,
  popoverOpen,
  onTogglePopover,
  overviewOpen,
  onToggleOverview,
  compactCard = false,
}: CapsulePreviewProps) {
  const internalSpaces = scenario.spaces.filter((s) => !s.external);
  const externalSpaces = scenario.spaces.filter((s) => s.external);
  const totalSpacesCount = 1 + scenario.spaces.length;

  const runningSpaces = internalSpaces.filter(
    (s) => s.status === 'running' || s.status === 'waiting_human',
  );
  const focusedSpace =
    internalSpaces.find((s) => s.id === activeId) ??
    runningSpaces[0] ??
    internalSpaces[0] ??
    null;

  const isMainOnlyRunning = !focusedSpace && Boolean(scenario.mainRunningPhase);
  const isFlowRunning =
    isMainOnlyRunning ||
    focusedSpace?.status === 'running' ||
    focusedSpace?.status === 'waiting_human';

  const flowDotStatus = isMainOnlyRunning
    ? 'running'
    : focusedSpace?.status ?? 'idle';

  const flowPillText = isMainOnlyRunning
    ? scenario.mainRunningPhase!
    : focusedSpace
      ? focusedSpace.status === 'running' || focusedSpace.status === 'waiting_human'
        ? focusedSpace.phaseText
        : focusedSpace.status === 'delivered'
          ? '已交付'
          : '已完成'
      : '执行记录';

  const activeSpaceMeta =
    activeId === 'home'
      ? { label: '主空间', status: isMainOnlyRunning ? 'running' : 'idle', isHome: true }
      : (() => {
          const found = scenario.spaces.find((s) => s.id === activeId);
          return {
            label: found?.compactLabel ?? '主空间',
            status: found?.status ?? 'idle',
            isHome: false,
          };
        })();

  const renderSpaceTabs = () => {
    if (variant === 'focused-compact') {
      return (
        <ChromeButton
          className="hi0-cap__tab hi0-cap__tab--active"
          data-active="true"
          onClick={() => onToggleOverview()}
        >
          {activeSpaceMeta.isHome ? (
            <Home size={13} strokeWidth={2.1} aria-hidden="true" />
          ) : (
            <span className="hi0-cap__dot" data-status={activeSpaceMeta.status} aria-hidden="true" />
          )}
          <span className="hi0-cap__label">{activeSpaceMeta.label}</span>
        </ChromeButton>
      );
    }

    return (
      <>
        <ChromeButton
          className="hi0-cap__tab"
          data-active={activeId === 'home' ? 'true' : undefined}
          onClick={() => onSelectActive('home')}
        >
          <Home size={13} strokeWidth={activeId === 'home' ? 2.15 : 1.8} aria-hidden="true" />
          <span className="hi0-cap__label">主空间</span>
        </ChromeButton>
        {internalSpaces.map((sp) => {
          const active = activeId === sp.id;
          return (
            <div key={sp.id} className="hi0-cap__item" data-active={active ? 'true' : undefined}>
              <ChromeButton
                className="hi0-cap__tab"
                data-active={active ? 'true' : undefined}
                title={sp.fullTitle}
                onClick={() => onSelectActive(sp.id)}
              >
                <span className="hi0-cap__dot" data-status={sp.status} aria-hidden="true" />
                <span className="hi0-cap__label">{sp.compactLabel}</span>
              </ChromeButton>
              {!compactCard ? (
                <ChromeButton
                  className="hi0-cap__close"
                  aria-label={`关闭 ${sp.fullTitle}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onSelectActive('home');
                  }}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              ) : null}
            </div>
          );
        })}
        {externalSpaces.map((ext) => {
          const active = activeId === ext.id;
          return (
            <ChromeButton
              key={ext.id}
              className="hi0-cap__tab"
              data-active={active ? 'true' : undefined}
              onClick={() => onSelectActive(ext.id)}
            >
              <Bot size={13} strokeWidth={1.9} aria-hidden="true" />
              <span className="hi0-cap__label">{ext.compactLabel}</span>
              <span className="hi0-cap__dot" data-status="external" aria-hidden="true" />
            </ChromeButton>
          );
        })}
      </>
    );
  };

  const renderFlowTrigger = () => (
    <ChromeButton
      className="hi0-cap__flow"
      data-running={isFlowRunning ? 'true' : undefined}
      data-open={popoverOpen ? 'true' : undefined}
      onClick={(ev) => {
        ev.stopPropagation();
        onTogglePopover();
      }}
    >
      <span className="hi0-cap__dot" data-status={flowDotStatus} aria-hidden="true" />
      <span className="hi0-cap__flow-text">{flowPillText}</span>
      {runningSpaces.length > 1 ? (
        <span className="hi0-cap__badge tabular-nums">{runningSpaces.length}</span>
      ) : null}
      <ChevronDown size={12} strokeWidth={2.1} aria-hidden="true" />
    </ChromeButton>
  );

  const renderSwitcherButton = () => (
    <ChromeButton
      className="hi0-cap__switcher"
      data-open={overviewOpen ? 'true' : undefined}
      aria-label="切换桌面"
      onClick={(ev) => {
        ev.stopPropagation();
        onToggleOverview();
      }}
    >
      <LayoutGrid size={13} strokeWidth={2} aria-hidden="true" />
      {totalSpacesCount > 1 ? (
        <span className="hi0-cap__switcher-count tabular-nums">{totalSpacesCount}</span>
      ) : null}
    </ChromeButton>
  );

  const steps = isMainOnlyRunning ? (scenario.mainSteps ?? []) : (focusedSpace?.steps ?? []);
  const popTitle = isMainOnlyRunning ? '主空间' : (focusedSpace?.fullTitle ?? '执行记录');
  const popClock = isMainOnlyRunning ? scenario.mainClock : focusedSpace?.clock;
  const popPhase = isMainOnlyRunning
    ? scenario.mainRunningPhase!
    : (focusedSpace?.phaseText ?? '执行已完成');

  return (
    <div className="hi0-cap-wrap" data-variant={variant}>
      {variant === 'split-dual-island' ? (
        <div className="hi0-cap-dual">
          <div className="hi0-cap-bar hi0-cap-bar--spaces">
            <div className="hi0-cap__zone hi0-cap__zone--spaces">{renderSpaceTabs()}</div>
            <span className="hi0-cap__divider" aria-hidden="true" />
            {renderSwitcherButton()}
          </div>
          <div
            className="hi0-cap-bar hi0-cap-bar--flow"
            data-running={isFlowRunning ? 'true' : undefined}
          >
            {renderFlowTrigger()}
          </div>
        </div>
      ) : (
        <div className="hi0-cap-bar" data-variant={variant}>
          <div className="hi0-cap__zone hi0-cap__zone--spaces">{renderSpaceTabs()}</div>
          <span className="hi0-cap__divider" aria-hidden="true" />
          <div className="hi0-cap__zone hi0-cap__zone--flow">{renderFlowTrigger()}</div>
          <span className="hi0-cap__divider" aria-hidden="true" />
          <div className="hi0-cap__zone hi0-cap__zone--switcher">{renderSwitcherButton()}</div>
        </div>
      )}

      {popoverOpen ? (
        <div className="hi0-cap-popover" data-variant={variant} onClick={(e) => e.stopPropagation()}>
          <div className="hi0-cap-popover__head">
            <div className="hi0-cap-popover__title-row">
              <span className="hi0-cap__dot" data-status={flowDotStatus} aria-hidden="true" />
              <strong className="hi0-cap-popover__title">{popTitle}</strong>
            </div>
            {isFlowRunning && popClock ? (
              <span className="hi0-cap-popover__clock tabular-nums">{popClock}</span>
            ) : null}
          </div>
          <p className="hi0-cap-popover__phase">{popPhase}</p>
          {steps.length > 0 ? (
            <ol className="hi0-cap-popover__steps">
              {steps.map((st) => (
                <li key={st.key} className="hi0-cap-popover__step" data-status={st.status}>
                  <span className="hi0-cap-popover__step-icon" aria-hidden="true">
                    {st.status === 'completed' ? (
                      <Check size={11} strokeWidth={2.4} />
                    ) : st.status === 'failed' ? (
                      <AlertCircle size={11} strokeWidth={2.2} />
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
          <div className="hi0-cap-popover__foot">
            {focusedSpace && activeId !== focusedSpace.id ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  onSelectActive(focusedSpace.id);
                  onTogglePopover();
                }}
              >
                <ArrowUpRight size={12} aria-hidden="true" />
                <span>查看空间</span>
              </Button>
            ) : (
              <span className="hi0-cap-popover__hint">
                {isFlowRunning ? '成品完成后自动展开' : '执行流历史记录'}
              </span>
            )}
            {isFlowRunning ? (
              <Button size="sm" variant="danger" onClick={onTogglePopover}>
                <Square size={10} aria-hidden="true" />
                <span>停止</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {overviewOpen ? (
        <div
          className="hi0-cap-overview-tray"
          data-variant={variant}
          onClick={(e) => e.stopPropagation()}
        >
          <ChromeButton
            className="hi0-cap-overview-card"
            data-active={activeId === 'home' ? 'true' : undefined}
            onClick={() => {
              onSelectActive('home');
              onToggleOverview();
            }}
          >
            <Home size={13} aria-hidden="true" />
            <span>主空间</span>
          </ChromeButton>
          {scenario.spaces.map((sp) => (
            <ChromeButton
              key={sp.id}
              className="hi0-cap-overview-card"
              data-active={activeId === sp.id ? 'true' : undefined}
              onClick={() => {
                onSelectActive(sp.id);
                onToggleOverview();
              }}
            >
              <span className="hi0-cap__dot" data-status={sp.status} aria-hidden="true" />
              <span>{sp.compactLabel}</span>
            </ChromeButton>
          ))}
          <ChromeButton className="hi0-cap-overview-card hi0-cap-overview-card--add" onClick={onToggleOverview}>
            <Plus size={13} aria-hidden="true" />
            <span>新任务</span>
          </ChromeButton>
        </div>
      ) : null}
    </div>
  );
}

export function TopCapsuleLab() {
  const [selectedVariant, setSelectedVariant] = useState<CapsuleVariantId>('frosted-3zone');
  const [scenarioId, setScenarioId] = useState<CapsuleScenarioId>('single-running');
  const [backdrop, setBackdrop] = useState<CapsuleBackdropId>('bright-sky');
  const [activeByCard, setActiveByCard] = useState<Record<string, string>>({});
  const [stageActiveId, setStageActiveId] = useState<string>('task-2048');
  const [stagePopoverOpen, setStagePopoverOpen] = useState<boolean>(false);
  const [stageOverviewOpen, setStageOverviewOpen] = useState<boolean>(false);
  const [showSubtitles, setShowSubtitles] = useState<boolean>(true);

  const scenario = useMemo(
    () => SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0],
    [scenarioId],
  );
  const selectedVariantSpec = useMemo(
    () => CAPSULE_VARIANTS.find((v) => v.id === selectedVariant) ?? CAPSULE_VARIANTS[0],
    [selectedVariant],
  );

  const handleSelectScenario = (nextId: CapsuleScenarioId) => {
    setScenarioId(nextId);
    const next = SCENARIOS.find((s) => s.id === nextId) ?? SCENARIOS[0];
    setStageActiveId(next.defaultActiveId);
    setActiveByCard({});
    setStagePopoverOpen(nextId === 'waiting-human');
    setStageOverviewOpen(false);
  };

  return (
    <div className="hi0-caplab">
      {/* Control Strip */}
      <section className="hi0-caplab__controls" aria-label="顶部胶囊测试场景与壁纸控制">
        <div className="hi0-caplab__ctrl-group">
          <span className="hi0-caplab__ctrl-label">1. 运行场景态</span>
          <div className="hi0-caplab__chip-row">
            {SCENARIOS.map((sc) => (
              <ChromeButton
                key={sc.id}
                className="hi0-caplab__chip"
                data-active={scenarioId === sc.id ? 'true' : undefined}
                onClick={() => handleSelectScenario(sc.id)}
              >
                {sc.label}
              </ChromeButton>
            ))}
          </div>
        </div>

        <div className="hi0-caplab__ctrl-group">
          <span className="hi0-caplab__ctrl-label">2. 壁纸对比度压力测试</span>
          <div className="hi0-caplab__chip-row">
            {BACKDROPS.map((bp) => (
              <ChromeButton
                key={bp.id}
                className="hi0-caplab__chip"
                data-active={backdrop === bp.id ? 'true' : undefined}
                onClick={() => setBackdrop(bp.id)}
              >
                {bp.label}
              </ChromeButton>
            ))}
            <ChromeButton
              className="hi0-caplab__chip"
              data-active={showSubtitles ? 'true' : undefined}
              onClick={() => setShowSubtitles((v) => !v)}
            >
              {showSubtitles ? '已开 · 顶部字幕共存检验' : '显示顶部字幕'}
            </ChromeButton>
          </div>
        </div>

        <p className="hi0-caplab__scenario-note">{scenario.desc}</p>
      </section>

      {/* 2x2 Live Comparison Gallery */}
      <section className="hi0-caplab__section" aria-label="4 套顶部胶囊方案同屏对比">
        <div className="hi0-caplab__section-head">
          <div>
            <h2 className="hi0-caplab__section-title">
              一、4 套顶部胶囊结构与材质方案（点击卡片切入下方 1:1 全宽桌面舞台）
            </h2>
            <p className="hi0-caplab__section-sub">
              每张卡片内的胶囊均支持直接点选标签体验切换节奏
            </p>
          </div>
        </div>

        <div className="hi0-caplab__grid">
          {CAPSULE_VARIANTS.map((v) => {
            const cardActive = activeByCard[v.id] ?? scenario.defaultActiveId;
            return (
              <div
                key={v.id}
                className="hi0-caplab__card"
                data-selected={selectedVariant === v.id ? 'true' : undefined}
                onClick={() => {
                  setSelectedVariant(v.id);
                  setStagePopoverOpen(false);
                  setStageOverviewOpen(false);
                }}
              >
                <div className="hi0-caplab__card-stage" data-backdrop={backdrop}>
                  <CapsuleSpecimen
                    variant={v.id}
                    scenario={scenario}
                    activeId={cardActive}
                    onSelectActive={(id) =>
                      setActiveByCard((prev) => ({ ...prev, [v.id]: id }))
                    }
                    popoverOpen={false}
                    onTogglePopover={() => {
                      setSelectedVariant(v.id);
                      setStagePopoverOpen(true);
                      setStageOverviewOpen(false);
                    }}
                    overviewOpen={false}
                    onToggleOverview={() => {
                      setSelectedVariant(v.id);
                      setStageOverviewOpen(true);
                      setStagePopoverOpen(false);
                    }}
                    compactCard
                  />
                  {showSubtitles ? (
                    <div className="hi0-caplab__card-sub" data-backdrop={backdrop}>
                      {scenario.subtitleSample}
                    </div>
                  ) : null}
                </div>

                <div className="hi0-caplab__card-meta">
                  <div className="hi0-caplab__card-head">
                    <span className="hi0-caplab__badge">{v.badge}</span>
                    <strong className="hi0-caplab__card-title">{v.title}</strong>
                  </div>
                  <p className="hi0-caplab__card-subline">{v.subtitle}</p>
                  <p className="hi0-caplab__card-pros">{v.pros}</p>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Full-width 1:1 Desktop Simulation Stage */}
      <section className="hi0-caplab__section" aria-label="1:1 真实桌面仿真舞台">
        <div className="hi0-caplab__section-head">
          <div>
            <h2 className="hi0-caplab__section-title">
              二、1:1 全宽桌面舞台实测 · {selectedVariantSpec.title}
            </h2>
            <p className="hi0-caplab__section-sub">
              直接点击顶部胶囊的「中区执行流」弹出步骤面板，或点「右区 ⊞」切屏，实时观察与顶部字幕、2048 窗口的间距关系
            </p>
          </div>
          <div className="hi0-caplab__chip-row">
            <Button
              size="sm"
              variant={stagePopoverOpen ? 'primary' : 'secondary'}
              onClick={() => {
                setStageOverviewOpen(false);
                setStagePopoverOpen((v) => !v);
              }}
            >
              {stagePopoverOpen ? '收起执行流弹窗' : '展开执行流弹窗'}
            </Button>
            <Button
              size="sm"
              variant={stageOverviewOpen ? 'primary' : 'secondary'}
              onClick={() => {
                setStagePopoverOpen(false);
                setStageOverviewOpen((v) => !v);
              }}
            >
              {stageOverviewOpen ? '收起空间切换器' : '展开空间切换器'}
            </Button>
          </div>
        </div>

        <div
          className="hi0-caplab__desktop-sim"
          data-backdrop={backdrop}
          onClick={() => {
            setStagePopoverOpen(false);
            setStageOverviewOpen(false);
          }}
        >
          {/* Top Capsule at real top: 12px */}
          <div className="hi0-caplab__sim-top">
            <CapsuleSpecimen
              variant={selectedVariant}
              scenario={scenario}
              activeId={stageActiveId}
              onSelectActive={(id) => {
                setStageActiveId(id);
                setStagePopoverOpen(false);
              }}
              popoverOpen={stagePopoverOpen}
              onTogglePopover={() => {
                setStageOverviewOpen(false);
                setStagePopoverOpen((v) => !v);
              }}
              overviewOpen={stageOverviewOpen}
              onToggleOverview={() => {
                setStagePopoverOpen(false);
                setStageOverviewOpen((v) => !v);
              }}
            />
          </div>

          {/* Live Subtitles Band (auto-fades when top popover opens!) */}
          {showSubtitles ? (
            <div
              className="hi0-caplab__sim-subtitles"
              data-backdrop={backdrop}
              data-suppressed={stagePopoverOpen || stageOverviewOpen ? 'true' : undefined}
            >
              {scenario.subtitleSample}
            </div>
          ) : null}

          {/* Mock 2048 Browser Window */}
          <div className="hi0-caplab__sim-window" aria-hidden="true">
            <div className="hi0-caplab__sim-chrome">
              <span className="hi0-caplab__sim-url">play2048.co</span>
            </div>
            <div className="hi0-caplab__sim-body">
              <div className="hi0-caplab__sim-score-bar">
                <strong>2048</strong>
                <span className="hi0-caplab__sim-stat">SCORE 2648</span>
                <span className="hi0-caplab__sim-stat">BEST 13564</span>
              </div>
              <div className="hi0-caplab__sim-grid">
                {['8', '32', '128', '512', '4', '16', '64', '2', '', '4', '8', '2', '', '', '2', ''].map(
                  (n, idx) => (
                    <span
                      key={idx}
                      className="hi0-caplab__sim-tile"
                      data-hot={n === '512' || n === '128' ? 'true' : undefined}
                    >
                      {n}
                    </span>
                  ),
                )}
              </div>
            </div>
          </div>

          {/* Bottom Spirit Orb Reference */}
          <div className="hi0-caplab__sim-orb" aria-hidden="true">
            <span className="hi0-caplab__sim-orb-eye" />
            <span className="hi0-caplab__sim-orb-eye" />
          </div>
        </div>
      </section>
    </div>
  );
}
