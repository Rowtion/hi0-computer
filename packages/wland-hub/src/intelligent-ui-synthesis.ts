import { randomUUID } from 'node:crypto';
import {
  buildGroundedFallbackHi0UiDocument,
  extractInteractiveHtmlFromStream,
  extractRawHi0UiJsonFromStream,
  inferIntelligentUiSynthesisMode,
  normalizeHi0UiDocument,
  sanitizeInteractiveHtmlApp,
  shouldAutoGroundDashboardGoal,
  StreamingHi0UiFenceExtractor,
  stripVoiceChatbotButtons,
  type IntelligentUiSynthesisRequest,
  type SynthesizableStageSource,
  type UiSynthesisMilestone,
  type UiSynthesisPhase,
  type UiSynthesisProgressEvent,
} from '@hi0/managed-agent';
import { isSearchEnginePageUrl, normalizeComparableUrl } from './managed-live-reflex.js';
import { redactSecretText, StreamingSecretRedactor } from './redaction.js';

const TARGET_OUTPUT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const INTERACTIVE_HTML_TAG_RE = /<(?:div|canvas|svg|main|section|body|script|table)\b/i;
const RECENT_SEARCH_WINDOW_MS = 10 * 60 * 1000;

interface UiSynthesisWebSearchRecord {
  readonly query: string;
  readonly answer: string;
  readonly sources: readonly { readonly title: string; readonly url: string; readonly snippet?: string }[];
  readonly timestamp: number;
}

interface UiSynthesisArtifactRecord {
  readonly outputId: string;
  readonly kind: 'html' | 'hi0-ui';
  readonly title: string;
  readonly content: string;
}

export interface UiSynthesisCardSource {
  readonly label: string;
  readonly url: string;
  readonly domain: string;
}

export interface UiSynthesisOutputFrame {
  readonly sessionId: string;
  readonly outputId: string;
  readonly kind: 'html' | 'hi0-ui';
  readonly title?: string;
  readonly status: 'synthesizing' | 'streaming' | 'completed';
  readonly phase?: UiSynthesisPhase;
  readonly milestone?: UiSynthesisMilestone;
  readonly charsReceived?: number;
  readonly attempt?: number;
  readonly delta: string;
  readonly text?: string;
  readonly html?: string;
  readonly previewUrl?: string;
  readonly savedOutputPath?: string;
  readonly sources?: UiSynthesisCardSource[];
  readonly final: boolean;
  readonly timestamp: number;
}

type UiSynthesisRunner = (
  sessionId: string,
  options: IntelligentUiSynthesisRequest & {
    outputId?: string;
    signal?: AbortSignal;
    onDelta?: (delta: string, accumulated: string) => void;
    onProgress?: (progress: UiSynthesisProgressEvent) => void | Promise<void>;
    progressThrottleMs?: number;
  },
) => Promise<{
  ok: boolean;
  outputId: string;
  sessionId: string;
  mode?: 'dashboard' | 'app';
  rawText: string;
  safeHtml?: string;
  durationMs: number;
  model: string;
}>;

interface PrepareIntelligentUiSynthesisInput {
  readonly goal: string;
  readonly title?: string;
  readonly kind?: 'auto' | 'app' | 'dashboard';
  readonly targetOutputId?: string;
  readonly contextNotes?: string;
  readonly recentUserTranscript?: string;
  readonly theme: 'light' | 'dark';
  readonly saveToOutputs?: boolean;
  readonly getPreviousArtifact: (outputId: string) => UiSynthesisArtifactRecord | null;
}

export interface PreparedIntelligentUiSynthesis {
  readonly cleanTargetId: string;
  readonly previousArtifact: UiSynthesisArtifactRecord | null;
  readonly isInPlaceUpdate: boolean;
  readonly outputId: string;
  readonly cleanTitle?: string;
  readonly cleanGoal: string;
  readonly cleanContextNotes?: string;
  readonly dedupeKey: string;
  readonly synthMode: 'app' | 'dashboard';
  readonly deliverableKind: 'html' | 'hi0-ui';
  readonly displayLabel: string;
  readonly theme: 'light' | 'dark';
  readonly saveToOutputs?: boolean;
  readonly recentUserTranscript?: string;
}

export interface IntelligentUiSynthesisTransportAdapter {
  readonly signal: AbortSignal;
  readonly synthesize: UiSynthesisRunner;
  readonly saveGenerationByOutputId: Map<string, number>;
  readonly resolveSourceDomain: (url: string, title?: string) => string;
  readonly isStopped: () => boolean;
  readonly isOutputOpen: () => boolean;
  readonly emitFrame: (frame: UiSynthesisOutputFrame, priority?: 'droppable') => void;
  readonly hydrateBrowserStageSources?: () => Promise<SynthesizableStageSource[]>;
  readonly collectOpenWindows?: () => Promise<IntelligentUiSynthesisRequest['openWindows'] | null>;
  readonly getRecentWebSearches?: (
    sessionId: string,
    maxAgeMs: number,
  ) => readonly UiSynthesisWebSearchRecord[];
  readonly runAutoGroundWebSearch?: (query: string) => Promise<UiSynthesisWebSearchRecord | null>;
  readonly emitSources?: (sources: UiSynthesisCardSource[]) => void;
  readonly includeSourcesOnStreaming?: boolean;
  readonly rememberArtifact: (entry: UiSynthesisArtifactRecord) => void;
  readonly onHtmlReady?: (params: { safeHtml: string }) => void;
  readonly notifyCompletion?: (params: { kind: 'html' | 'hi0-ui' }) => void;
  readonly saveOutput?: (input: {
    title: string;
    content: string;
    filename?: string;
    sessionId: string;
  }) => Promise<{ readonly path?: string; readonly previewUrl?: string } | null>;
  readonly saveHtmlWhenSaveDisabled?: boolean;
  readonly onHtmlSaved?: (saved: { savedPath?: string; previewUrl?: string }) => void;
  readonly canEmitSavedHtmlMetadata: (outputId: string, saveGen: number) => boolean;
  readonly fallbackAppToDashboardSynthesis?: boolean;
  readonly onDashboardPersisted?: (params: { finalFencedText: string }) => void;
}

type IntelligentUiSynthesisPipelineResult =
  | { readonly status: 'aborted'; readonly outputId: string }
  | {
      readonly status: 'completed';
      readonly outputId: string;
      readonly mode: 'app' | 'dashboard';
      readonly inPlaceUpdate: boolean;
      readonly title: string;
      readonly savedOutputPath?: string;
    };

export function buildHtmlAppFilename(titleOrGoal: string, outputId: string): string {
  const slug = titleOrGoal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const fallback = outputId.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'interactive-app';
  return `${slug || fallback}.html`;
}

export function prepareIntelligentUiSynthesis(
  input: PrepareIntelligentUiSynthesisInput,
): PreparedIntelligentUiSynthesis {
  const cleanTargetId =
    typeof input.targetOutputId === 'string' && TARGET_OUTPUT_ID_RE.test(input.targetOutputId.trim())
      ? input.targetOutputId.trim()
      : '';
  const previousArtifact = cleanTargetId ? input.getPreviousArtifact(cleanTargetId) : null;
  const isInPlaceUpdate = Boolean(cleanTargetId);
  const outputId = cleanTargetId || `iui_${randomUUID().slice(0, 8)}`;
  const cleanTitle =
    (typeof input.title === 'string' && input.title.trim()
      ? redactSecretText(input.title).trim()
      : undefined) ?? previousArtifact?.title;
  const cleanGoal = redactSecretText(input.goal).trim();
  const cleanContextNotes =
    typeof input.contextNotes === 'string' && input.contextNotes.trim()
      ? redactSecretText(input.contextNotes).trim()
      : undefined;
  const dedupeKey = (cleanTitle || cleanGoal).toLowerCase().replace(/\s+/g, ' ').slice(0, 80);

  const effectiveKind: 'auto' | 'app' | 'dashboard' | undefined =
    input.kind && input.kind !== 'auto'
      ? input.kind
      : previousArtifact
        ? previousArtifact.kind === 'html'
          ? 'app'
          : 'dashboard'
        : input.kind;

  const synthMode = inferIntelligentUiSynthesisMode({
    goal: cleanGoal,
    ...(effectiveKind ? { kind: effectiveKind } : {}),
    ...(cleanTitle ? { title: cleanTitle } : {}),
    ...(cleanContextNotes ? { contextNotes: cleanContextNotes } : {}),
    ...(input.recentUserTranscript ? { recentUserTranscript: input.recentUserTranscript } : {}),
  });
  const deliverableKind: 'html' | 'hi0-ui' = synthMode === 'app' ? 'html' : 'hi0-ui';
  const displayLabel = cleanTitle || cleanGoal.slice(0, 48) || 'Interactive UI';

  return {
    cleanTargetId,
    previousArtifact,
    isInPlaceUpdate,
    outputId,
    ...(cleanTitle ? { cleanTitle } : {}),
    cleanGoal,
    ...(cleanContextNotes ? { cleanContextNotes } : {}),
    dedupeKey,
    synthMode,
    deliverableKind,
    displayLabel,
    theme: input.theme,
    ...(typeof input.saveToOutputs === 'boolean' ? { saveToOutputs: input.saveToOutputs } : {}),
    ...(input.recentUserTranscript ? { recentUserTranscript: input.recentUserTranscript } : {}),
  };
}

export async function runIntelligentUiSynthesisPipeline(
  sessionId: string,
  plan: PreparedIntelligentUiSynthesis,
  adapter: IntelligentUiSynthesisTransportAdapter,
): Promise<IntelligentUiSynthesisPipelineResult> {
  const {
    outputId,
    previousArtifact,
    isInPlaceUpdate,
    cleanTitle,
    cleanGoal,
    cleanContextNotes,
    synthMode,
    deliverableKind,
    displayLabel,
    theme,
    saveToOutputs,
    recentUserTranscript,
  } = plan;
  const titleField = cleanTitle ? { title: cleanTitle } : {};

  // Immediately announce synthesizing skeleton card synchronously before first await
  adapter.emitFrame({
    sessionId,
    outputId,
    kind: deliverableKind,
    ...titleField,
    status: 'synthesizing',
    delta: '',
    text: '',
    final: false,
    timestamp: Date.now(),
  });

  const browserStageSources: SynthesizableStageSource[] =
    synthMode === 'app' || !adapter.hydrateBrowserStageSources
      ? []
      : await adapter.hydrateBrowserStageSources().catch(() => []);
  if (adapter.isStopped()) return { status: 'aborted', outputId };

  let recentSearches: UiSynthesisWebSearchRecord[] =
    synthMode === 'app'
      ? []
      : [...(adapter.getRecentWebSearches?.(sessionId, RECENT_SEARCH_WINDOW_MS) ?? [])];

  // Zero-Hallucination Auto-Grounding Guard for factual/financial/research dashboards
  if (
    synthMode === 'dashboard' &&
    browserStageSources.length === 0 &&
    recentSearches.length === 0 &&
    adapter.runAutoGroundWebSearch &&
    shouldAutoGroundDashboardGoal(cleanGoal, cleanTitle)
  ) {
    const autoQuery =
      cleanTitle && cleanTitle.length >= 4 && !cleanGoal.includes(cleanTitle)
        ? `${cleanTitle} ${cleanGoal}`.slice(0, 180)
        : cleanGoal.slice(0, 180);
    const autoRecord = await adapter.runAutoGroundWebSearch(autoQuery).catch(() => null);
    if (autoRecord) recentSearches = [autoRecord];
  }

  if (adapter.isStopped()) return { status: 'aborted', outputId };

  const mergedSources: SynthesizableStageSource[] = [...browserStageSources];
  const seenSourceKeys = new Set(
    browserStageSources.map((s) => normalizeComparableUrl(s.url) || s.url),
  );
  const searchFactSections: string[] = [];

  for (const rec of recentSearches.slice(-3)) {
    if (rec.answer) {
      searchFactSections.push(
        `[Verified Web Lookup: "${redactSecretText(rec.query).slice(0, 120)}"]\n${redactSecretText(rec.answer).slice(0, 1400)}`,
      );
    }
    for (const src of rec.sources.slice(0, 5)) {
      const normKey = normalizeComparableUrl(src.url) || src.url;
      if (!normKey || seenSourceKeys.has(normKey)) continue;
      seenSourceKeys.add(normKey);
      const cleanDomain = adapter.resolveSourceDomain(src.url, src.title);
      mergedSources.push({
        url: src.url,
        domain: cleanDomain,
        title: redactSecretText(src.title || cleanDomain).slice(0, 140),
        ...(src.snippet
          ? { textPreview: redactSecretText(src.snippet).slice(0, 420) }
          : rec.answer
            ? { textPreview: redactSecretText(rec.answer).slice(0, 420) }
            : {}),
      });
    }
  }

  const stageSources = mergedSources.slice(0, 8);
  const cardSources: UiSynthesisCardSource[] = stageSources
    .filter((s) => !isSearchEnginePageUrl(s.url))
    .slice(0, 6)
    .map((s) => ({
      label: (s.title || s.domain).slice(0, 84),
      url: s.url,
      domain: s.domain,
    }));

  if (synthMode === 'dashboard' && cardSources.length > 0 && adapter.isOutputOpen()) {
    adapter.emitSources?.(cardSources);
  }

  const combinedContextNotes = [cleanContextNotes ?? '', ...searchFactSections]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 2400);

  const openWindows =
    synthMode === 'app' || !adapter.collectOpenWindows
      ? null
      : await adapter.collectOpenWindows().catch(() => null);
  if (adapter.isStopped()) return { status: 'aborted', outputId };

  const synthReq: IntelligentUiSynthesisRequest = {
    goal: cleanGoal,
    kind: synthMode,
    theme,
    ...titleField,
    ...(combinedContextNotes ? { contextNotes: combinedContextNotes } : {}),
    ...(previousArtifact?.content ? { previousContent: previousArtifact.content } : {}),
    ...(recentUserTranscript ? { recentUserTranscript } : {}),
    stageSources,
    ...(openWindows ? { openWindows } : {}),
    ...(typeof saveToOutputs === 'boolean' ? { saveToOutputs } : {}),
  };

  if (synthMode === 'app') {
    let safeHtml = '';
    try {
      const synthRes = await adapter.synthesize(sessionId, {
        ...synthReq,
        outputId,
        signal: adapter.signal,
        onProgress: (progress) => {
          if (!adapter.isOutputOpen()) return;
          adapter.emitFrame(
            {
              sessionId,
              outputId,
              kind: 'html',
              ...titleField,
              status: 'streaming',
              phase: progress.phase,
              ...(progress.milestone ? { milestone: progress.milestone } : {}),
              ...(typeof progress.charsReceived === 'number'
                ? { charsReceived: progress.charsReceived }
                : {}),
              ...(typeof progress.attempt === 'number' ? { attempt: progress.attempt } : {}),
              delta: '',
              final: false,
              timestamp: Date.now(),
            },
            'droppable',
          );
        },
      });
      if (adapter.isStopped()) return { status: 'aborted', outputId };
      const preSanitized = typeof synthRes.safeHtml === 'string' ? synthRes.safeHtml : undefined;
      if (preSanitized !== undefined) {
        if (INTERACTIVE_HTML_TAG_RE.test(preSanitized)) safeHtml = preSanitized;
      } else {
        const extractedHtml = extractInteractiveHtmlFromStream(synthRes.rawText).html;
        if (extractedHtml) {
          const hardened = sanitizeInteractiveHtmlApp(extractedHtml, theme);
          if (INTERACTIVE_HTML_TAG_RE.test(hardened)) safeHtml = hardened;
        }
      }
    } catch {
      safeHtml = '';
    }

    if (!adapter.isOutputOpen()) return { status: 'aborted', outputId };

    if (safeHtml) {
      adapter.rememberArtifact({ outputId, kind: 'html', title: displayLabel, content: safeHtml });
      adapter.onHtmlReady?.({ safeHtml });

      // Deliver validated HTML immediately before awaiting disk or SQLite persistence
      adapter.emitFrame({
        sessionId,
        outputId,
        kind: 'html',
        ...titleField,
        status: 'completed',
        delta: '',
        text: '',
        html: safeHtml,
        final: true,
        timestamp: Date.now(),
      });
      adapter.notifyCompletion?.({ kind: 'html' });

      const shouldSaveHtml =
        Boolean(adapter.saveOutput) &&
        (adapter.saveHtmlWhenSaveDisabled || saveToOutputs !== false);
      if (shouldSaveHtml || adapter.onHtmlSaved) {
        const saveGen = (adapter.saveGenerationByOutputId.get(outputId) ?? 0) + 1;
        adapter.saveGenerationByOutputId.set(outputId, saveGen);
        const savePromise = shouldSaveHtml
          ? adapter
              .saveOutput!({
                title: cleanTitle || cleanGoal.slice(0, 72),
                content: safeHtml,
                filename: buildHtmlAppFilename(cleanTitle || cleanGoal, outputId),
                sessionId,
              })
              .catch(() => null)
          : Promise.resolve(null);

        void savePromise.then((saved) => {
          const savedPath = saved?.path || undefined;
          const previewUrl = saved?.previewUrl || undefined;
          adapter.onHtmlSaved?.({ savedPath, previewUrl });
          if ((savedPath || previewUrl) && adapter.canEmitSavedHtmlMetadata(outputId, saveGen)) {
            adapter.emitFrame({
              sessionId,
              outputId,
              kind: 'html',
              ...titleField,
              status: 'completed',
              delta: '',
              ...(previewUrl ? { previewUrl } : {}),
              ...(savedPath ? { savedOutputPath: savedPath } : {}),
              final: true,
              timestamp: Date.now(),
            });
          }
        });
      }

      return {
        status: 'completed',
        outputId,
        mode: 'app',
        inPlaceUpdate: isInPlaceUpdate,
        title: displayLabel,
      };
    }
  }

  const emittedUiChunks: string[] = [];
  let finalFencedText = '';

  if (synthMode === 'dashboard' || adapter.fallbackAppToDashboardSynthesis) {
    const fenceExtractor = new StreamingHi0UiFenceExtractor();
    const streamRedactor = new StreamingSecretRedactor();
    try {
      const synthRes = await adapter.synthesize(sessionId, {
        ...synthReq,
        kind: 'dashboard',
        outputId,
        signal: adapter.signal,
        onDelta: (rawDelta) => {
          if (!adapter.isOutputOpen()) return;
          const fencedDelta = fenceExtractor.push(rawDelta);
          if (!fencedDelta) return;
          const safeDelta = streamRedactor.push(fencedDelta);
          if (!safeDelta) return;
          emittedUiChunks.push(safeDelta);
          adapter.emitFrame(
            {
              sessionId,
              outputId,
              kind: 'hi0-ui',
              ...titleField,
              status: 'streaming',
              delta: safeDelta,
              ...(adapter.includeSourcesOnStreaming && cardSources.length > 0
                ? { sources: cardSources }
                : {}),
              final: false,
              timestamp: Date.now(),
            },
            'droppable',
          );
        },
      });

      if (adapter.isStopped()) return { status: 'aborted', outputId };

      const flushedDelta = streamRedactor.flush();
      if (flushedDelta) emittedUiChunks.push(flushedDelta);

      const { jsonBody } = extractRawHi0UiJsonFromStream(synthRes.rawText);
      let parsedDoc = null;
      if (jsonBody) {
        try {
          const normalized = normalizeHi0UiDocument(JSON.parse(jsonBody));
          parsedDoc = normalized ? stripVoiceChatbotButtons(normalized) : null;
        } catch {
          parsedDoc = null;
        }
      }
      if (parsedDoc) {
        finalFencedText = redactSecretText(
          `\`\`\`hi0-ui\n${JSON.stringify(parsedDoc, null, 2)}\n\`\`\``,
        );
      }
    } catch {
      // Fallback to grounded structured hi0-ui document below if not aborted
    }
  }

  if (!adapter.isOutputOpen()) return { status: 'aborted', outputId };

  if (!finalFencedText) {
    const fallbackDoc = buildGroundedFallbackHi0UiDocument(synthReq);
    finalFencedText = redactSecretText(
      `\`\`\`hi0-ui\n${JSON.stringify(fallbackDoc, null, 2)}\n\`\`\``,
    );
  }

  let savedPath: string | undefined;
  if (saveToOutputs !== false && adapter.saveOutput) {
    const saved = await adapter
      .saveOutput({
        title: cleanTitle || cleanGoal.slice(0, 72),
        content: finalFencedText,
        sessionId,
      })
      .catch(() => null);
    if (saved?.path) savedPath = saved.path;
  }

  adapter.rememberArtifact({
    outputId,
    kind: 'hi0-ui',
    title: displayLabel,
    content: finalFencedText,
  });
  adapter.onDashboardPersisted?.({ finalFencedText });

  const lastEmittedUiText = emittedUiChunks.join('');
  const finalDelta = finalFencedText.startsWith(lastEmittedUiText)
    ? finalFencedText.slice(lastEmittedUiText.length)
    : '';

  adapter.emitFrame({
    sessionId,
    outputId,
    kind: 'hi0-ui',
    ...titleField,
    status: 'completed',
    delta: finalDelta,
    text: finalFencedText,
    ...(cardSources.length > 0 ? { sources: cardSources } : {}),
    ...(savedPath ? { savedOutputPath: savedPath } : {}),
    final: true,
    timestamp: Date.now(),
  });
  adapter.notifyCompletion?.({ kind: 'hi0-ui' });

  return {
    status: 'completed',
    outputId,
    mode: 'dashboard',
    inPlaceUpdate: isInPlaceUpdate,
    title: displayLabel,
    ...(savedPath ? { savedOutputPath: savedPath } : {}),
  };
}
