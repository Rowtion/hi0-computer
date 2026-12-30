import {
  extractInteractiveHtmlFromStream,
  sanitizeInteractiveHtmlApp,
  type IntelligentUiSynthesisRequest,
  type UiSynthesisMilestone,
  type UiSynthesisPhase,
  type UiSynthesisProgressEvent,
} from '@hi0/managed-agent';
import { withTimeoutOrNull } from '../async-timeout.js';

const HTML_APP_STRUCTURE_RE = /<(?:div|canvas|svg|main|section|body|script|table)\b/i;

interface PublishedHtmlArtifact {
  artifactId: string;
  version: number;
  previewUrl?: string;
  title?: string;
}

interface SavedHtmlOutput {
  path?: string;
  relPath?: string;
  title?: string;
  previewUrl?: string;
}

interface HtmlStreamingProgressPayload {
  sessionId: string;
  outputId: string;
  kind: 'html';
  title?: string;
  status: 'streaming';
  phase: UiSynthesisPhase;
  milestone?: UiSynthesisMilestone;
  charsReceived?: number;
  attempt?: number;
  delta: '';
  final: false;
  timestamp: number;
}

interface HtmlUiSynthesisPipelineOptions {
  sessionId: string;
  outputId: string;
  cleanTitle?: string;
  request: IntelligentUiSynthesisRequest;
  signal: AbortSignal;
  synthesize: (
    sessionId: string,
    req: IntelligentUiSynthesisRequest & {
      outputId?: string;
      signal?: AbortSignal;
      onProgress?: (event: UiSynthesisProgressEvent) => void;
    },
  ) => Promise<{ rawText: string; safeHtml?: string }>;
  isAborted: () => boolean;
  isClientOpen?: () => boolean;
  hasActiveSynthesis: (outputId: string) => boolean;
  saveGenerationByOutputId: Map<string, number>;
  onStreamingProgress: (payload: HtmlStreamingProgressPayload) => void;
  onSafeHtmlReady: (safeHtml: string) => void;
  publishArtifact?: (input: {
    artifactId?: string;
    baseVersion?: number;
    title: string;
    html: string;
    sessionId: string;
  }) => Promise<PublishedHtmlArtifact | null>;
  existingArtifactId?: string;
  existingArtifactVersion?: number;
  publishTitle: string;
  publishTimeoutMs?: number;
  returnEarlyOnPublish?: boolean;
  reserveSaveGenerationBeforePublish?: boolean;
  onCompleted: (result: { safeHtml: string; published: PublishedHtmlArtifact | null }) => void;
  saveOutput?: (input: {
    title: string;
    content: string;
    filename: string;
    sessionId: string;
  }) => Promise<SavedHtmlOutput | null>;
  saveTitle: string;
  filenameSource: string;
  filenameOptions?: { prefixOutputId?: boolean; preserveCjk?: boolean };
  alwaysRunSaveLifecycle?: boolean;
  onSaveSettled?: (result: {
    saved: SavedHtmlOutput | null;
    published: PublishedHtmlArtifact | null;
  }) => void;
  onSaveMetadataReady?: (result: {
    savedPath?: string;
    previewUrl?: string;
    published: PublishedHtmlArtifact | null;
  }) => void;
}

type HtmlUiSynthesisPipelineResult =
  | { status: 'aborted' }
  | { status: 'empty' }
  | { status: 'published_early'; safeHtml: string; published: PublishedHtmlArtifact }
  | { status: 'completed'; safeHtml: string; published: PublishedHtmlArtifact | null };

function buildHtmlAppFilename(
  titleOrGoal: string,
  outputId: string,
  options?: { prefixOutputId?: boolean; preserveCjk?: boolean },
): string {
  const pattern = options?.preserveCjk ? /[^a-z0-9\u4e00-\u9fff]+/g : /[^a-z0-9]+/g;
  const slug = titleOrGoal
    .toLowerCase()
    .replace(pattern, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (options?.prefixOutputId) {
    return `${outputId}_${slug || outputId}.html`;
  }
  const fallback = outputId.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'interactive-app';
  return `${slug || fallback}.html`;
}

function resolveSanitizedHtmlApp(
  synthRes: { rawText: string; safeHtml?: string },
  theme?: 'light' | 'dark',
): string {
  const preSanitized = typeof synthRes.safeHtml === 'string' ? synthRes.safeHtml : undefined;
  if (preSanitized !== undefined) {
    return HTML_APP_STRUCTURE_RE.test(preSanitized) ? preSanitized : '';
  }
  const extractedHtml = extractInteractiveHtmlFromStream(synthRes.rawText).html;
  if (!extractedHtml) {
    return '';
  }
  const hardened = sanitizeInteractiveHtmlApp(extractedHtml, theme);
  return HTML_APP_STRUCTURE_RE.test(hardened) ? hardened : '';
}

/**
 * Shared `synthMode === 'app'` HTML synthesis, sanitization, artifact publication,
 * filename generation, and stale-write guarded persistence pipeline used by both
 * Live Voice (`LiveUiSynthesisBridge`) and the text agent (`shared-runtime-capabilities`).
 */
export async function runHtmlUiSynthesisPipeline(
  options: HtmlUiSynthesisPipelineOptions,
): Promise<HtmlUiSynthesisPipelineResult> {
  let safeHtml = '';
  try {
    const synthRes = await options.synthesize(options.sessionId, {
      ...options.request,
      outputId: options.outputId,
      signal: options.signal,
      onProgress: (progress) => {
        if (options.isAborted() || (options.isClientOpen && !options.isClientOpen())) {
          return;
        }
        options.onStreamingProgress({
          sessionId: options.sessionId,
          outputId: options.outputId,
          kind: 'html',
          ...(options.cleanTitle ? { title: options.cleanTitle } : {}),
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
        });
      },
    });
    if (options.isAborted()) {
      return { status: 'aborted' };
    }
    safeHtml = resolveSanitizedHtmlApp(synthRes, options.request.theme);
  } catch {
    safeHtml = '';
  }

  if (options.isAborted() || (options.isClientOpen && !options.isClientOpen())) {
    return { status: 'aborted' };
  }

  if (!safeHtml) {
    return { status: 'empty' };
  }

  options.onSafeHtmlReady(safeHtml);

  let saveGen: number | undefined;
  if (options.reserveSaveGenerationBeforePublish) {
    saveGen = (options.saveGenerationByOutputId.get(options.outputId) ?? 0) + 1;
    options.saveGenerationByOutputId.set(options.outputId, saveGen);
  }

  let published: PublishedHtmlArtifact | null = null;
  if (options.publishArtifact) {
    const publishPromise = options
      .publishArtifact({
        ...(options.existingArtifactId ? { artifactId: options.existingArtifactId } : {}),
        ...(typeof options.existingArtifactVersion === 'number'
          ? { baseVersion: options.existingArtifactVersion }
          : {}),
        title: options.publishTitle,
        html: safeHtml,
        sessionId: options.sessionId,
      })
      .catch(() => null);
    published =
      typeof options.publishTimeoutMs === 'number'
        ? await withTimeoutOrNull(publishPromise, options.publishTimeoutMs)
        : await publishPromise;
    if (options.isAborted()) {
      return { status: 'aborted' };
    }
  }

  if (published && options.returnEarlyOnPublish) {
    return { status: 'published_early', safeHtml, published };
  }

  options.onCompleted({ safeHtml, published });

  if (options.saveOutput || options.alwaysRunSaveLifecycle) {
    if (saveGen === undefined) {
      saveGen = (options.saveGenerationByOutputId.get(options.outputId) ?? 0) + 1;
      options.saveGenerationByOutputId.set(options.outputId, saveGen);
    }
    const reservedGen = saveGen;
    const filename = buildHtmlAppFilename(
      options.filenameSource,
      options.outputId,
      options.filenameOptions,
    );
    const savePromise = options.saveOutput
      ? options
          .saveOutput({
            title: options.saveTitle,
            content: safeHtml,
            filename,
            sessionId: options.sessionId,
          })
          .catch(() => null)
      : Promise.resolve(null);

    void savePromise.then((saved) => {
      options.onSaveSettled?.({ saved, published });
      if (
        options.isAborted() ||
        options.hasActiveSynthesis(options.outputId) ||
        options.saveGenerationByOutputId.get(options.outputId) !== reservedGen ||
        (options.isClientOpen && !options.isClientOpen())
      ) {
        return;
      }
      const savedPath = saved?.path || undefined;
      const previewUrl = published?.previewUrl || saved?.previewUrl || undefined;
      options.onSaveMetadataReady?.({
        ...(savedPath ? { savedPath } : {}),
        ...(previewUrl ? { previewUrl } : {}),
        published,
      });
    });
  }

  return { status: 'completed', safeHtml, published };
}
