import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { Bold, Check, Code2, Crosshair, Italic, Link2, Pause, Play, Trash2, X } from 'lucide-react';
import { Button, ChromeButton } from '../ui';
import {
  setAgentCursorStyle,
  useAgentCursorStyle,
  USER_AGENT_CURSOR_STYLES,
  type UserAgentCursorStyle,
} from '../lib/agent-cursor-style';
import { AgentWorkflowTheater } from './AgentWorkflowTheater';
import {
  CHROMA_CURSOR_VARIANTS,
  ChromaticRingGlyph,
  CHROMA_PALETTES,
  CHROMA_RING_STATES,
  type ChromaticCursorVariant,
  type ChromaticPaletteId,
  type ChromaticRingState,
} from './ChromaticRingGlyph';
import './chromatic-ring-lab.css';

type LabSurface = 'salt-lagoon' | 'salt-sand' | 'studio-dark';
type CompareBg = 'clean-light' | 'warm-2048' | 'dark-code';

const DEMO_ORDER: readonly ChromaticRingState[] = [
  'pointer',
  'click',
  'inspect',
  'wait',
  'type',
  'drag',
  'scroll',
  'takeover',
];

export function ChromaticRingLab() {
  const persistedStyle = useAgentCursorStyle();
  const [palette, setPalette] = useState<ChromaticPaletteId>('saltlake');
  const [selectedVariant, setSelectedVariant] = useState<ChromaticCursorVariant>(persistedStyle);
  const [compareBg, setCompareBg] = useState<CompareBg>('clean-light');
  const [surface, setSurface] = useState<LabSurface>('salt-sand');
  const [activeState, setActiveState] = useState<ChromaticRingState>('pointer');
  const [slowMo, setSlowMo] = useState<boolean>(false);
  const [autoChoreo, setAutoChoreo] = useState<boolean>(false);
  const [burstSeq, setBurstSeq] = useState<number>(1);

  // Precision Tiny-Button Target Practice Range (1:1 real mouse hotspot feel)
  const targetRangeRef = useRef<HTMLDivElement | null>(null);
  const [rangePos, setRangePos] = useState<{ x: number; y: number } | null>(null);
  const [rangeState, setRangeState] = useState<ChromaticRingState>('pointer');
  const [rangeBurst, setRangeBurst] = useState<number>(1);
  const [hitTargets, setHitTargets] = useState<Record<string, number>>({});
  const [lastHitLabel, setLastHitLabel] = useState<string>('移入下方靶场，用针尖精准点点这些 16~20px 小按钮');
  const rangeClickTimerRef = useRef<number | null>(null);

  // Real-Mouse Interactive 1:1 2048 Sandbox
  const sandboxRef = useRef<HTMLDivElement | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number }>({ x: 52, y: 56 });
  const [sandboxState, setSandboxState] = useState<ChromaticRingState>('pointer');
  const [sandboxLock, setSandboxLock] = useState<ChromaticRingState | null>(null);
  const [sandboxBurst, setSandboxBurst] = useState<number>(1);
  const [sandboxBackdrop, setSandboxBackdrop] = useState<'light-2048' | 'dark-studio'>('light-2048');
  const draggingRef = useRef<boolean>(false);
  const scrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!autoChoreo) return undefined;
    let idx = Math.max(0, DEMO_ORDER.indexOf(activeState));
    const ms = slowMo ? 2600 : 1550;
    const timer = window.setInterval(() => {
      idx = (idx + 1) % DEMO_ORDER.length;
      setActiveState(DEMO_ORDER[idx]);
      setBurstSeq((n) => n + 1);
    }, ms);
    return () => window.clearInterval(timer);
  }, [activeState, autoChoreo, slowMo]);

  useEffect(
    () => () => {
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
      if (rangeClickTimerRef.current !== null) window.clearTimeout(rangeClickTimerRef.current);
    },
    [],
  );

  const handleRangeMove = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    const rect = targetRangeRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    setRangePos({
      x: Math.max(2, Math.min(rect.width - 2, ev.clientX - rect.left)),
      y: Math.max(2, Math.min(rect.height - 2, ev.clientY - rect.top)),
    });
  }, []);

  const triggerRangeClick = useCallback((label: string, key: string) => {
    setRangeState('click');
    setRangeBurst((n) => n + 1);
    setHitTargets((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
    setLastHitLabel(`精准命中「${label}」`);
    if (rangeClickTimerRef.current !== null) window.clearTimeout(rangeClickTimerRef.current);
    rangeClickTimerRef.current = window.setTimeout(() => {
      setRangeState('pointer');
    }, 340);
  }, []);

  const selectHeroState = useCallback((next: ChromaticRingState) => {
    setAutoChoreo(false);
    setActiveState(next);
    setBurstSeq((n) => n + 1);
  }, []);

  const resolveHoverZone = useCallback((xPct: number, yPct: number): ChromaticRingState => {
    if (xPct >= 23 && xPct <= 77 && yPct >= 26 && yPct <= 35) return 'type';
    return 'pointer';
  }, []);

  const handleSandboxMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const rect = sandboxRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const x = Math.max(3, Math.min(97, ((ev.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(5, Math.min(95, ((ev.clientY - rect.top) / rect.height) * 100));
      setCursorPos({ x, y });
      if (sandboxLock) return;
      if (draggingRef.current) {
        setSandboxState('drag');
      } else {
        setSandboxState(resolveHoverZone(x, y));
      }
    },
    [resolveHoverZone, sandboxLock],
  );

  const handleSandboxDown = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    const rect = sandboxRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.max(3, Math.min(97, ((ev.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(5, Math.min(95, ((ev.clientY - rect.top) / rect.height) * 100));
    setCursorPos({ x, y });
    setSandboxLock(null);
    const inBoard = x >= 32 && x <= 68 && y >= 39 && y <= 88;
    if (inBoard) {
      draggingRef.current = true;
      setSandboxState('drag');
    } else if (x >= 23 && x <= 77 && y >= 26 && y <= 35) {
      setSandboxState('type');
    } else {
      setSandboxState('click');
      setSandboxBurst((n) => n + 1);
    }
  }, []);

  const handleSandboxUp = useCallback(() => {
    draggingRef.current = false;
    if (!sandboxLock) {
      setSandboxState(resolveHoverZone(cursorPos.x, cursorPos.y));
    }
  }, [cursorPos.x, cursorPos.y, resolveHoverZone, sandboxLock]);

  const handleSandboxWheel = useCallback(
    (ev: ReactWheelEvent<HTMLDivElement>) => {
      if (Math.abs(ev.deltaY) < 2) return;
      setSandboxLock(null);
      setSandboxState('scroll');
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = window.setTimeout(() => {
        setSandboxState(resolveHoverZone(cursorPos.x, cursorPos.y));
      }, 650);
    },
    [cursorPos.x, cursorPos.y, resolveHoverZone],
  );

  const activeInfo = CHROMA_RING_STATES.find((s) => s.id === activeState) ?? CHROMA_RING_STATES[0];
  const selectedVariantMeta =
    CHROMA_CURSOR_VARIANTS.find((v) => v.id === selectedVariant) ?? CHROMA_CURSOR_VARIANTS[0];
  const liveEffectiveState = sandboxLock ?? sandboxState;
  const isTipAnchored = liveEffectiveState === 'pointer' || liveEffectiveState === 'click';
  const liveAnchorMode =
    selectedVariantMeta.tipStyle === 'dot'
      ? 'center'
      : isTipAnchored
        ? selectedVariantMeta.tipStyle
        : 'center';

  return (
    <div className="hi0-clab" data-surface={surface}>
      {/* SECTION 0 (PRIMARY): Restraint Comparison (A1 / A2 / B / C vs Blunt Baseline) + Sharp-Tip Precision Lab */}
      <section
        className="hi0-cursor-lab__section hi0-crestraint"
        aria-label="克制度 4 方案对比与锐尖精度靶心实验室"
      >
        <div className="hi0-cursor-lab__section-head">
          <div>
            <h2 className="hi0-cursor-lab__section-title">
              一、克制度 4 方案同屏对比 × 锐尖精度靶心检验
            </h2>
            <p className="hi0-cursor-lab__section-note">
              对比「常驻单色克制 + 高光放彩」vs「现版四色钝尖」，并用下方 16px 极小按钮靶场亲手试手感
            </p>
          </div>

          <div className="hi0-clab__ctrl-group">
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={compareBg === 'clean-light' ? 'true' : undefined}
              onClick={() => setCompareBg('clean-light')}
            >
              纯净白界面
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={compareBg === 'warm-2048' ? 'true' : undefined}
              onClick={() => setCompareBg('warm-2048')}
            >
              2048 暖米
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={compareBg === 'dark-code' ? 'true' : undefined}
              onClick={() => setCompareBg('dark-code')}
            >
              深色代码
            </ChromeButton>
            <Button
              size="sm"
              variant={autoChoreo ? 'primary' : 'secondary'}
              onClick={() => setAutoChoreo((v) => !v)}
            >
              {autoChoreo ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
              <span>{autoChoreo ? '暂停 8 态连播' : '全方案同步 8 态连播'}</span>
            </Button>
          </div>
        </div>

        {/* Synchronized 8-State Switcher Bar */}
        <div className="hi0-crestraint__state-bar" role="toolbar" aria-label="同步切换 8 个动作状态">
          {CHROMA_RING_STATES.map((st) => (
            <ChromeButton
              key={st.id}
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={activeState === st.id ? 'true' : undefined}
              onClick={() => selectHeroState(st.id)}
            >
              <span>{st.label}</span>
            </ChromeButton>
          ))}
        </div>

        {/* 6-Card Side-by-Side Comparison Matrix */}
        <div className="hi0-crestraint__grid">
          {CHROMA_CURSOR_VARIANTS.map((v) => {
            const isPicked = selectedVariant === v.id;
            return (
              <ChromeButton
                key={v.id}
                className="hi0-crestraint__card"
                data-active={isPicked ? 'true' : undefined}
                data-variant-id={v.id}
                onClick={() => {
                  setSelectedVariant(v.id);
                  if ((USER_AGENT_CURSOR_STYLES as readonly string[]).includes(v.id)) {
                    setAgentCursorStyle(v.id as UserAgentCursorStyle);
                  }
                  setBurstSeq((n) => n + 1);
                }}
              >
                <div className="hi0-crestraint__card-top">
                  <span className="hi0-crestraint__badge" data-recommended={v.id === 'saltlake-teal' ? 'true' : undefined}>
                    {v.badge}
                  </span>
                  <span className="hi0-crestraint__swatches" aria-hidden="true">
                    {v.swatch.map((c, idx) => (
                      <span key={idx} style={{ background: c }} />
                    ))}
                  </span>
                </div>

                <div className="hi0-crestraint__stage" data-bg={compareBg}>
                  <div className="hi0-crestraint__macro">
                    <ChromaticRingGlyph
                      state={activeState}
                      palette={palette}
                      variant={v.id}
                      size={78}
                      slowMo={slowMo}
                      burstSeq={burstSeq}
                    />
                  </div>
                  <div className="hi0-crestraint__mini-ui" aria-hidden="true">
                    <span className="hi0-crestraint__mini-label">24px 真实比例</span>
                    <div className="hi0-crestraint__mini-bar">
                      <span className="hi0-crestraint__mini-chip">保存</span>
                      <span className="hi0-crestraint__mini-icon">×</span>
                      <span className="hi0-crestraint__mini-cursor">
                        <ChromaticRingGlyph
                          state={activeState}
                          palette={palette}
                          variant={v.id}
                          size={24}
                          slowMo={slowMo}
                          burstSeq={burstSeq}
                        />
                      </span>
                    </div>
                  </div>
                </div>

                <div className="hi0-crestraint__meta">
                  <strong className="hi0-crestraint__name">{v.label}</strong>
                  <span className="hi0-crestraint__desc">{v.tagline}</span>
                </div>
              </ChromeButton>
            );
          })}
        </div>

        {/* Sharp vs Blunt 4x Crosshair Microscope + 1:1 Tiny-Button Precision Range */}
        <div className="hi0-crestraint__precision-grid">
          {/* Left: 4x Crosshair Hotspot Dissection */}
          <div className="hi0-crestraint__dissect">
            <div className="hi0-crestraint__subhead">
              <Crosshair size={14} aria-hidden="true" />
              <strong>尖端锚点 4x 微距剖析（红十字 = 真实 1px 点击落点）</strong>
            </div>
            <div className="hi0-crestraint__dissect-pair" data-bg={compareBg}>
              <div className="hi0-crestraint__dissect-item">
                <div className="hi0-crestraint__reticle-box">
                  <span className="hi0-crestraint__axis-x" style={{ top: '13%' }} />
                  <span className="hi0-crestraint__axis-y" style={{ left: '26%' }} />
                  <ChromaticRingGlyph
                    state="pointer"
                    palette={palette}
                    variant="full-chroma-blunt"
                    size={116}
                  />
                </div>
                <div className="hi0-crestraint__dissect-caption">
                  <strong>旧版钝尖（halo 10 · round）</strong>
                  <span>圆角厚白边把针尖包出 ~3px 钝头，点小钮明显“发肉”</span>
                </div>
              </div>

              <div className="hi0-crestraint__dissect-item">
                <div className="hi0-crestraint__reticle-box">
                  <span className="hi0-crestraint__axis-x" style={{ top: '7.2%' }} />
                  <span className="hi0-crestraint__axis-y" style={{ left: '23.0%' }} />
                  <ChromaticRingGlyph
                    state="pointer"
                    palette={palette}
                    variant={selectedVariant === 'full-chroma-blunt' || selectedVariant === 'minimal-dot' ? 'saltlake-teal' : selectedVariant}
                    size={116}
                  />
                </div>
                <div className="hi0-crestraint__dissect-caption">
                  <strong>新版锐尖（halo 5.4 · miter 单廓）</strong>
                  <span>0.75px 薄贴合白边 + 锐角外尖直指红十字，指哪打哪</span>
                </div>
              </div>
            </div>
          </div>

          {/* Right: 1:1 Real-Mouse Tiny-Button Precision Range */}
          <div className="hi0-crestraint__range-wrap">
            <div className="hi0-crestraint__subhead">
              <strong>1:1 极小按钮手感实测台</strong>
              <span className="hi0-crestraint__range-status">
                当前试用：<b>{selectedVariantMeta.label}</b> · {lastHitLabel}
              </span>
            </div>

            <div
              ref={targetRangeRef}
              className="hi0-crestraint__range"
              data-bg={compareBg}
              onPointerMove={handleRangeMove}
              onPointerLeave={() => setRangePos(null)}
            >
              {/* Tiny Toolbar Row (18px icons) */}
              <div className="hi0-crestraint__tiny-toolbar">
                <span className="hi0-crestraint__tiny-group-label">18px 密集工具栏</span>
                {(
                  [
                    { k: 'bold', label: '加粗', icon: <Bold size={11} /> },
                    { k: 'italic', label: '斜体', icon: <Italic size={11} /> },
                    { k: 'code', label: '代码', icon: <Code2 size={11} /> },
                    { k: 'link', label: '链接', icon: <Link2 size={11} /> },
                    { k: 'del', label: '删除', icon: <Trash2 size={11} /> },
                  ] as const
                ).map((btn) => (
                  <ChromeButton
                    key={btn.k}
                    className="hi0-crestraint__tiny-btn"
                    data-hit={hitTargets[btn.k] ? 'true' : undefined}
                    onClick={() => triggerRangeClick(btn.label, btn.k)}
                    aria-label={btn.label}
                  >
                    {btn.icon}
                  </ChromeButton>
                ))}
              </div>

              {/* Tiny Tab Chips with 14px close buttons */}
              <div className="hi0-crestraint__tiny-tabs">
                <span className="hi0-crestraint__tiny-group-label">14px 标签关闭钮</span>
                {['App.tsx', 'proxy-fetch.ts', '2048.html'].map((name) => (
                  <span key={name} className="hi0-crestraint__tiny-tab">
                    <span>{name}</span>
                    <ChromeButton
                      className="hi0-crestraint__tiny-close"
                      data-hit={hitTargets[`close-${name}`] ? 'true' : undefined}
                      onClick={() => triggerRangeClick(`关闭 ${name}`, `close-${name}`)}
                      aria-label={`关闭 ${name}`}
                    >
                      <X size={9} />
                    </ChromeButton>
                  </span>
                ))}
              </div>

              {/* Tiny Checkboxes + Precision Bullseyes */}
              <div className="hi0-crestraint__tiny-row">
                <span className="hi0-crestraint__tiny-group-label">14px 复选框 &amp; 靶心</span>
                {['c1', 'c2', 'c3'].map((cid, idx) => (
                  <ChromeButton
                    key={cid}
                    className="hi0-crestraint__tiny-check"
                    data-hit={hitTargets[cid] ? 'true' : undefined}
                    onClick={() => triggerRangeClick(`复选框 #${idx + 1}`, cid)}
                    aria-label={`复选框 ${idx + 1}`}
                  >
                    {hitTargets[cid] ? <Check size={9} strokeWidth={3} /> : null}
                  </ChromeButton>
                ))}
                {[12, 16, 20].map((px) => (
                  <ChromeButton
                    key={px}
                    className="hi0-crestraint__bullseye"
                    style={{ width: `${px}px`, height: `${px}px` }}
                    data-hit={hitTargets[`bull-${px}`] ? 'true' : undefined}
                    onClick={() => triggerRangeClick(`${px}px 靶心`, `bull-${px}`)}
                    aria-label={`${px}px 靶心`}
                  >
                    <span className="hi0-crestraint__bullseye-dot" />
                  </ChromeButton>
                ))}
              </div>

              {rangePos ? (
                <div
                  className="hi0-crestraint__range-cursor"
                  data-anchor={selectedVariantMeta.tipStyle}
                  style={{ left: `${rangePos.x}px`, top: `${rangePos.y}px` }}
                >
                  <ChromaticRingGlyph
                    state={rangeState}
                    palette={palette}
                    variant={selectedVariant}
                    size={26}
                    slowMo={slowMo}
                    burstSeq={rangeBurst}
                  />
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      {/* Global Palette & Speed Controls (Shared Across All Sections) */}
      <section className="hi0-clab__controls" aria-label="四色 AI Agent 指针全局控制条">
        <div className="hi0-clab__ctrl-group">
          <span className="hi0-clab__ctrl-label">四色盘</span>
          {(Object.keys(CHROMA_PALETTES) as ChromaticPaletteId[]).map((pid) => (
            <ChromeButton
              key={pid}
              className="hi0-cursor-lab__pill-btn"
              data-active={palette === pid ? 'true' : undefined}
              onClick={() => setPalette(pid)}
            >
              <span className="hi0-clab__swatch" aria-hidden="true">
                {CHROMA_PALETTES[pid].colors.map((c, idx) => (
                  <span key={idx} style={{ background: c }} />
                ))}
              </span>
              <span>{CHROMA_PALETTES[pid].label}</span>
            </ChromeButton>
          ))}
        </div>

        <div className="hi0-clab__ctrl-group">
          <ChromeButton
            className="hi0-cursor-lab__pill-btn"
            data-active={slowMo ? 'true' : undefined}
            onClick={() => setSlowMo((v) => !v)}
          >
            {slowMo ? '慢放模式：已开启' : '1x 真实节奏'}
          </ChromeButton>
        </div>
      </section>

      {/* SECTION 1 (PRIMARY): Live End-to-End Hi0 Agent Workflow Theater */}
      <AgentWorkflowTheater palette={palette} variant={selectedVariant} slowMo={slowMo} />

      {/* SECTION 2: 8-State Seamless Microscope Stage */}
      <section className="hi0-cursor-lab__section" aria-label="8 态无缝一体显微镜">
        <div className="hi0-cursor-lab__section-head">
          <div>
            <h2 className="hi0-cursor-lab__section-title">
              二、8 态无缝一体显微镜（单态放大检验与弹簧连播）
            </h2>
            <p className="hi0-cursor-lab__section-note">
              点击右侧任意状态观察同一套 4 段闭合贝塞尔的实时弹簧变形与零压盖切缝
            </p>
          </div>
          <div className="hi0-clab__ctrl-group">
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={surface === 'salt-sand' ? 'true' : undefined}
              onClick={() => setSurface('salt-sand')}
            >
              阳光盐滩白
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={surface === 'salt-lagoon' ? 'true' : undefined}
              onClick={() => setSurface('salt-lagoon')}
            >
              晴海松石青
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={surface === 'studio-dark' ? 'true' : undefined}
              onClick={() => setSurface('studio-dark')}
            >
              深曜暗夜
            </ChromeButton>
            <Button
              size="sm"
              variant={autoChoreo ? 'primary' : 'secondary'}
              onClick={() => setAutoChoreo((v) => !v)}
            >
              {autoChoreo ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
              <span>{autoChoreo ? '暂停连播' : '8 态连续变形演示'}</span>
            </Button>
          </div>
        </div>

        <div className="hi0-clab__stage" data-surface={surface}>
          <div className="hi0-clab__hero-col">
            <div className="hi0-clab__hero-card">
              <div className="hi0-clab__hero-badge-row">
                <span className="hi0-clab__hero-pill">零拼凑 · 8 态完整 AI Agent 语义</span>
                <span className="hi0-clab__hero-pill">同一套 4 色无缝切分实时变形</span>
              </div>

              <div className="hi0-clab__microscope">
                <ChromaticRingGlyph
                  state={activeState}
                  palette={palette}
                  variant={selectedVariant}
                  size={126}
                  slowMo={slowMo}
                  burstSeq={burstSeq}
                />
              </div>

              <div className="hi0-clab__hero-footer">
                <div className="hi0-clab__hero-caption">
                  <strong className="hi0-clab__hero-state-name">
                    {activeInfo.label} · {activeInfo.enLabel}
                  </strong>
                  <span className="hi0-clab__hero-state-note">{activeInfo.note}</span>
                </div>

                <div className="hi0-clab__actual-size">
                  <span className="hi0-clab__actual-label">28px 实寸</span>
                  <ChromaticRingGlyph
                    state={activeState}
                    palette={palette}
                    variant={selectedVariant}
                    size={28}
                    slowMo={slowMo}
                    burstSeq={burstSeq}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="hi0-clab__list-card">
            {CHROMA_RING_STATES.map((item) => {
              const selected = activeState === item.id;
              return (
                <ChromeButton
                  key={item.id}
                  className="hi0-clab__row"
                  data-active={selected ? 'true' : undefined}
                  onClick={() => selectHeroState(item.id)}
                >
                  <span className="hi0-clab__row-icon">
                    <ChromaticRingGlyph
                      state={item.id}
                      palette={palette}
                      variant={selectedVariant}
                      size={32}
                      slowMo={slowMo}
                      burstSeq={selected ? burstSeq : 0}
                    />
                  </span>
                  <span className="hi0-clab__row-text">
                    <span className="hi0-clab__row-title">
                      {item.label}
                      <span className="hi0-clab__row-en">{item.enLabel}</span>
                    </span>
                    <span className="hi0-clab__row-note">{item.note}</span>
                  </span>
                </ChromeButton>
              );
            })}
          </div>
        </div>
      </section>

      {/* SECTION 3: Real-Mouse 1:1 Sandbox */}
      <section className="hi0-cursor-lab__section" aria-label="真鼠标 1:1 沉浸实操台">
        <div className="hi0-cursor-lab__section-head">
          <div>
            <h2 className="hi0-cursor-lab__section-title">
              三、真鼠标 1:1 手感实操台（移进画布亲自试用）
            </h2>
            <p className="hi0-cursor-lab__section-note">
              空白处 <strong>四色折纸指针</strong> · 地址栏 <strong>一体工字光标</strong> · 点击 <strong>针尖星芒</strong> · 棋盘按住拖 <strong>四向拖拽</strong> · 滚轮 <strong>一体 ⌃ ⌄</strong>
            </p>
          </div>
          <div className="hi0-clab__ctrl-group">
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={sandboxLock === 'wait' ? 'true' : undefined}
              onClick={() => setSandboxLock((v) => (v === 'wait' ? null : 'wait'))}
            >
              {sandboxLock === 'wait' ? '已锁定 · 思考环' : '模拟思考态'}
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={sandboxLock === 'inspect' ? 'true' : undefined}
              onClick={() => setSandboxLock((v) => (v === 'inspect' ? null : 'inspect'))}
            >
              {sandboxLock === 'inspect' ? '已锁定 · 扫描框' : '模拟扫描读屏'}
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={sandboxLock === 'takeover' ? 'true' : undefined}
              onClick={() => setSandboxLock((v) => (v === 'takeover' ? null : 'takeover'))}
            >
              {sandboxLock === 'takeover' ? '已锁定 · 待接手' : '模拟等待接手'}
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={sandboxBackdrop === 'light-2048' ? 'true' : undefined}
              onClick={() => setSandboxBackdrop('light-2048')}
            >
              浅色 2048
            </ChromeButton>
            <ChromeButton
              className="hi0-cursor-lab__pill-btn hi0-cursor-lab__pill-btn--compact"
              data-active={sandboxBackdrop === 'dark-studio' ? 'true' : undefined}
              onClick={() => setSandboxBackdrop('dark-studio')}
            >
              深色工作台
            </ChromeButton>
          </div>
        </div>

        <div
          ref={sandboxRef}
          className="hi0-clab__sandbox"
          data-backdrop={sandboxBackdrop}
          onPointerMove={handleSandboxMove}
          onPointerDown={handleSandboxDown}
          onPointerUp={handleSandboxUp}
          onPointerLeave={() => {
            draggingRef.current = false;
          }}
          onWheel={handleSandboxWheel}
        >
          <div className="hi0-replab__big-mock" aria-hidden="true">
            <span className="hi0-replab__big-brand">
              {sandboxBackdrop === 'light-2048' ? '2048' : 'Hi0 Sandbox Studio'}
            </span>
            <div className="hi0-replab__big-scores">
              <span>SCORE 2648</span>
              <span>BEST 13564</span>
            </div>
            <div
              className="hi0-replab__big-target-btn"
              style={{ left: '68.5%', top: '16.5%', width: '14.5%', height: '7.2%' }}
            >
              New Game
            </div>
            <div
              className="hi0-replab__big-url"
              style={{ left: '24%', top: '27.5%', width: '52%', height: '6.4%' }}
            >
              https://play2048.co（悬停此处变一体四色 I-beam 输入光标）
            </div>
            <div
              className="hi0-replab__big-board"
              style={{ left: '33.5%', top: '40%', width: '33%', height: '47%' }}
            >
              {['8', '32', '128', '512', '4', '16', '64', '2', '', '4', '8', '2', '', '', '2', ''].map(
                (v, idx) => (
                  <span
                    key={idx}
                    className="hi0-replab__big-cell"
                    data-hot={v === '512' || v === '128' ? 'true' : undefined}
                  >
                    {v}
                  </span>
                ),
              )}
            </div>
            <div
              className="hi0-replab__big-undo"
              style={{ left: '72%', top: '56%', width: '11%', height: '6.6%' }}
            >
              撤销一步
            </div>
          </div>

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

          <div
            className="hi0-clab__live-actor"
            data-tip-anchored={isTipAnchored ? 'true' : undefined}
            data-anchor={liveAnchorMode}
            style={{
              left: `${cursorPos.x}%`,
              top: `${cursorPos.y}%`,
            }}
          >
            <ChromaticRingGlyph
              state={liveEffectiveState}
              palette={palette}
              variant={selectedVariant}
              size={30}
              slowMo={slowMo}
              burstSeq={sandboxBurst}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
