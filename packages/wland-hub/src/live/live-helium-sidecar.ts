/**
 * Arbiter-gated Multimodal System-2 Computer Use Grounder (`gemini-helium`, `thinkingLevel: 'MINIMAL'`).
 *
 * Sees BOTH the live screenshot (`inlineData` JPEG) AND Hi0's full `mcpRuntime` `ui_observe`
 * accessibility/DOM tree (`@e` refs, icon buttons, modals, and exact logical `(x, y)` boxes).
 * Every dispatched action executes strictly through `LiveActionArbiter` -> `mcpRuntime.executeTool`
 * so the real `AgentPointerOverlay` cursor glides smoothly to the target control (including
 * unlabeled SVG `×` close buttons, popups, menus, inputs, and native Linux desktop apps).
 */

import type { McpToolName } from '@hi0/protocol';
import {
  buildCloseWindowParametersSchema,
  buildDesktopInputParametersSchema,
  buildDispatchOrSteerWorkerParametersSchema,
  buildGeminiInteractionsRestBaseUrl,
  buildHi0SystemSettingsParametersSchema,
  buildOpenUrlOrAppParametersSchema,
  buildUiActParametersSchema,
  buildUiPointerParametersSchema,
  resolveAuxiliaryGeminiModels,
  toGeminiToolParametersSchema,
  type GeminiAuxiliaryModelCandidate,
} from '@hi0/managed-agent';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';

export const CONTRADICTORY_ACTION_REFUSAL_RE =
  /(?:\b(?:can'?t|cannot|not able to|unable to)\s+(?:do (?:that|this|it)|change|switch|update|open|access|control|play|adjust|set|see|close|click)\b|\b(?:you'?ll (?:need|want|have) to|please)\s+(?:open|change|switch|do|go to|click|close)\b.{0,45}\byourself\b|\bopen (?:up )?(?:your )?(?:settings|it) yourself\b|无法直接|没办法直接|没法直接|做不到|不能直接(?:更改|切换|更换|打开|关闭|点掉|操控|操作|控制|点击|玩)|(?:没办法|没法|无法|不能)(?:直接)?(?:操控|操作|控制|点击)(?:鼠标|键盘|游戏|网页|屏幕|按钮)?|(?:需要|请)?你(?:可以|需要|得)?自己(?:用|按|去)?(?:方向键|键盘|鼠标|打开|更改|切换|设置|操作|玩|点击)|你自己去(?:设置|打开))/i;

export type ContradictoryRefusalArbiterLike =
  | {
      getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
      guardMcpTool?: (tool: McpToolName) => unknown;
    }
  | Pick<ArbiterSnapshot, 'state' | 'locked'>
  | null
  | undefined;

export interface ContradictoryRefusalGuardOptions {
  /** Active arbiter or snapshot; suppresses refusal interception while HUMAN_TAKEOVER / PAUSED / AWAITING_HUMAN lock is active. */
  arbiter?: ContradictoryRefusalArbiterLike;
  /** Explicit override indicating human takeover or pause lock is active. */
  controlLocked?: boolean;
}

/**
 * Normalizes Gemini Live's inter-CJK token spacing (e.g. `"没 办法 直接 操控"` -> `"没办法直接操控"`)
 * before testing `CONTRADICTORY_ACTION_REFUSAL_RE`, so spaced Chinese refusals never slip through.
 *
 * Suppressed whenever `HUMAN_TAKEOVER` (locked), `PAUSED`, or `AWAITING_HUMAN` is active so the
 * sidecar never misfires when the model legitimately explains that the user has locked control.
 */
export function matchesContradictoryActionRefusal(
  text: string,
  options?: ContradictoryRefusalGuardOptions,
): boolean {
  if (!text) return false;
  if (options?.controlLocked === true || isExplicitPrivacyTakeoverActive(options?.arbiter)) {
    return false;
  }
  const compactCjk = text.replace(/(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '');
  return CONTRADICTORY_ACTION_REFUSAL_RE.test(compactCjk);
}

const HELIUM_SIDECAR_SYSTEM_INSTRUCTION = [
  'You are a strict, ultra-low-latency multimodal Computer Use grounding sidecar for Hi0 Computer.',
  'You receive a live screenshot of the desktop/browser (if open) PLUS the real `ui_observe` interactive element tree (`ref`, `role`, `name`, `x`, `y`, `width`, `height`, `viewport`).',
  'Decide ONLY whether the user’s latest finalized utterance warrants an immediate tool call:',
  '(a) `open_url_or_app`: open a website, search, or desktop app—including (1) polite indirect requests on an empty desktop (`openWindowsCount === 0`) to play/open a specific site/app/game, (2) elliptical follow-ups ("open it first" / "打开它"), and (3) unfulfilled-promise follow-ups when `openWindowsCount === 0`. Always prefer a SINGLE clean direct official `url` over a search query.',
  '(b) `ui_act`: PRIMARY Computer Use tool for ANY button, icon-only `×` popup close button, tutorial overlay, menu, dialog, link, input field, scroll, or desktop app control. Prefer passing exact `ref` from `observedUi.nodes` whenever a matching node exists; when `observedUi` provides `activeDialog.buttons` or `visibleButtons` without `nodes`, pass exact `query` matching `activeDialog.buttons` first (dialog buttons ALWAYS beat background buttons); if an icon/popup control is visible in the screenshot without a matching node, pass exact logical `x, y` coordinates scaled to `observedUi.viewport`!',
  '(c) `ui_pointer`: direct pointer `click`, `dblclick`, `right_click`, `drag`, or `wheel` at logical `(x, y)` for unlabeled canvases or drag interactions.',
  '(d) `close_window`: close the active browser tab or desktop window when explicitly commanded (NOT when asking to close an in-page modal/tutorial popup—use `ui_act` to click the popup’s close button or `press` Escape!).',
  '(e) `desktop_input`: keyboard keys/sequences, live-vision autonomous play, or `stop` an active burst. When the user asks you to play a game on screen yourself (e.g. "play a few moves", "你自己看着屏幕玩几步", "play on your own"), inspect the live screenshot and IMMEDIATELY call `desktop_input({ action: "key", keys: [...4-8 smart moves for the visible board...], intervalMs: 170, repeat: <1-2 for a few moves, 30-60 for continuous play> })`—NEVER return NOOP when explicitly asked to play!',
  '(f) `configure_system`: immediately change Hi0 OS theme, voice, language, wallpaper, or open/close settings.',
  '(g) `dispatch_or_steer_worker`: spawn/steer a Task Desktop background worker for multi-step coding, scripting, solver automation, or all-out high-score scripting.',
  'STRICT NOOP RULES:',
  '1. Default to NOOP (reply plain text "NOOP", ZERO function calls) unless an immediate action is clearly requested.',
  '2. ALWAYS return "NOOP" on bare greetings ("Hello?", "你好"), general chat, language switch requests ("speak English", "说中文"), trivia, and capability questions when the target is ALREADY open (`openWindowsCount > 0` -> NOOP, never fire unsolicited keys!).',
  '3. NEVER click destructive/irreversible controls (delete account, pay, purchase, transfer, send message/email) unless explicitly confirmed.',
  '4. Distinguish in-page popups/tutorials ("把那个教程/欢迎弹窗关掉" -> `ui_act` clicking the popup’s `×`/close ref or `(x,y)`) from closing the whole browser window ("把浏览器窗口关掉" -> `close_window`).',
].join('\n');

const HELIUM_CONFIRM_STEP_SYSTEM_INSTRUCTION = [
  'You are an ultra-low-latency confirmation-dialog grounder for Hi0 Computer.',
  'A modal confirmation dialog just opened immediately after your first click for the user utterance.',
  'If clicking ONE safe, non-destructive confirmation button (e.g. Start New Game, Restart, Reset, Confirm, OK, Continue, 确认, 确定, 开始新游戏) completes the user request, call `ui_act({ action: "click", ref: "<exact ref>" })` (or `query: "<exact dialog button label>"` when no `nodes` refs are present).',
  'NEVER click destructive/irreversible actions (delete account, pay, purchase, transfer, send message/email). Otherwise reply plain text "NOOP" with ZERO function calls.',
].join('\n');

const CONFIRM_DIALOG_LABEL_RE =
  /confirm|start new|new game|restart|reset|yes,?\s*(?:start|restart|reset|continue)|continue|proceed|确定|确认|开始新|重新开始/i;

export interface PostClickConfirmDialogDetection {
  hasConfirmCue: boolean;
  /** True when the opened dialog exposes explicit labeled confirm buttons (so Step 2 needs no redundant image upload). */
  hasLabeledConfirmButtons: boolean;
  /** Compact focused UI payload prioritizing newly opened dialog controls for fast Step 2 grounding. */
  focusedObservedUi: Record<string, unknown> | null;
}

/**
 * Inspects post-click observation from either `mcpRuntime` (`ui_observe.nodes`) or
 * `probeActivePageState` (`activeDialog.buttons`) to determine whether a confirmation modal opened.
 */
export function detectPostClickConfirmDialog(
  preObsRaw: Record<string, unknown> | null | undefined,
  postObsRaw: Record<string, unknown> | null | undefined,
): PostClickConfirmDialogDetection {
  if (!postObsRaw || postObsRaw.ok === false) {
    return { hasConfirmCue: false, hasLabeledConfirmButtons: false, focusedObservedUi: null };
  }

  // Path A: `ui_observe` node list
  if (Array.isArray(postObsRaw.nodes)) {
    const preNames = new Set(
      (preObsRaw && Array.isArray(preObsRaw.nodes) ? preObsRaw.nodes : [])
        .map((n) => String(((n ?? {}) as Record<string, unknown>).name ?? '').trim().toLowerCase())
        .filter(Boolean),
    );
    const postNodes = postObsRaw.nodes.filter(
      (n): n is Record<string, unknown> => Boolean(n && typeof n === 'object'),
    );
    const dialogNodes: Record<string, unknown>[] = [];
    let hasDialogRole = false;
    let hasNewConfirmButton = false;
    let hasLabeledButton = false;

    for (const rec of postNodes) {
      const roleStr = String(rec.role ?? '').trim();
      const nameStr = String(rec.name ?? '').trim();
      const textStr = String(rec.text ?? '').trim();
      const lowerName = nameStr.toLowerCase();
      const isDialog = /dialog|alertdialog/i.test(roleStr);
      const isNew = Boolean(lowerName) && !preNames.has(lowerName);
      const isConfirmLabel = CONFIRM_DIALOG_LABEL_RE.test(`${roleStr} ${nameStr} ${textStr}`);
      const isLabeledControl =
        /button|link|menuitem/i.test(roleStr) &&
        Boolean(nameStr) &&
        !/^icon button$/i.test(nameStr);

      if (isDialog) {
        hasDialogRole = true;
        dialogNodes.push(rec);
      } else if (isNew && (isConfirmLabel || /cancel|close|取消|关闭/i.test(nameStr))) {
        if (isConfirmLabel) hasNewConfirmButton = true;
        if (isLabeledControl) hasLabeledButton = true;
        dialogNodes.push(rec);
      } else if (hasDialogRole && isLabeledControl && isNew) {
        hasLabeledButton = true;
        dialogNodes.push(rec);
      }
    }

    const hasConfirmCue = hasDialogRole || hasNewConfirmButton;
    if (!hasConfirmCue) {
      return { hasConfirmCue: false, hasLabeledConfirmButtons: false, focusedObservedUi: null };
    }

    const compactNodes = (dialogNodes.length > 0 ? dialogNodes : postNodes.slice(-12)).map((rec) => ({
      ...(typeof rec.ref === 'string' ? { ref: rec.ref } : {}),
      ...(typeof rec.role === 'string' ? { role: rec.role } : {}),
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim().slice(0, 80) } : {}),
      ...(typeof rec.x === 'number' ? { x: Math.round(rec.x) } : {}),
      ...(typeof rec.y === 'number' ? { y: Math.round(rec.y) } : {}),
    }));

    return {
      hasConfirmCue: true,
      hasLabeledConfirmButtons: hasLabeledButton,
      focusedObservedUi: {
        ok: true,
        ...(typeof postObsRaw.url === 'string' ? { url: postObsRaw.url } : {}),
        ...(typeof postObsRaw.title === 'string' ? { title: postObsRaw.title } : {}),
        nodes: compactNodes,
      },
    };
  }

  // Path B: `probeActivePageState` fallback (`activeDialog: { text, buttons }`)
  const activeDialog =
    postObsRaw.activeDialog && typeof postObsRaw.activeDialog === 'object'
      ? (postObsRaw.activeDialog as { text?: unknown; buttons?: unknown })
      : null;
  const dialogButtons = Array.isArray(activeDialog?.buttons)
    ? activeDialog.buttons
        .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
        .map((b) => b.trim())
    : [];
  if (activeDialog && dialogButtons.length > 0) {
    return {
      hasConfirmCue: true,
      hasLabeledConfirmButtons: true,
      focusedObservedUi: {
        ok: true,
        ...(typeof postObsRaw.url === 'string' ? { url: postObsRaw.url } : {}),
        ...(typeof postObsRaw.title === 'string' ? { title: postObsRaw.title } : {}),
        activeDialog: {
          text: typeof activeDialog.text === 'string' ? activeDialog.text.slice(0, 200) : '',
          buttons: dialogButtons,
        },
      },
    };
  }

  return { hasConfirmCue: false, hasLabeledConfirmButtons: false, focusedObservedUi: null };
}

interface HeliumSidecarResult {
  functionCall: { name: string; args: Record<string, unknown> } | null;
  model: string;
  llmMs: number;
  error?: string;
}

export async function queryHeliumToolSidecar(options: {
  apiKey: string;
  baseUrl?: string;
  discoveredModels?: readonly string[];
  fetchFn: typeof fetch;
  signal: AbortSignal;
  timeoutMs: number;
  promptText: string;
  includeBrowserTools: boolean;
  /** Narrow declaration subset (`'ui_confirm'` sends only `ui_act` for ultra-fast Step 2 modal confirm). */
  toolSubset?: 'all' | 'ui_confirm';
  screenshotJpegBase64?: string | null;
  arbiter?: ContradictoryRefusalArbiterLike;
}): Promise<HeliumSidecarResult> {
  const startedAt = Date.now();
  const resolved = resolveAuxiliaryGeminiModels({
    role: 'voice_grounding',
    discoveredModels: options.discoveredModels,
  });
  const primaryCandidate = resolved.primary;
  if (options.signal.aborted) {
    return { functionCall: null, model: primaryCandidate.model, llmMs: 0, error: 'aborted' };
  }
  if (isExplicitPrivacyTakeoverActive(options.arbiter)) {
    return { functionCall: null, model: primaryCandidate.model, llmMs: 0 };
  }

  const restBase = buildGeminiInteractionsRestBaseUrl(options.baseUrl);
  const isConfirmSubset = options.toolSubset === 'ui_confirm';
  const functionDeclarations: Array<Record<string, unknown>> = [];

  if (isConfirmSubset) {
    functionDeclarations.push({
      name: 'ui_act',
      description:
        'Click the matching safe non-destructive confirmation dialog button using its exact `ref` from `observedUi.nodes` (or `query` matching `activeDialog.buttons`).',
      parameters: toGeminiToolParametersSchema(buildUiActParametersSchema(), {
        allowedProperties: ['action', 'ref', 'query', 'x', 'y'],
        enumOverrides: { action: ['click'] },
      }),
    });
  } else {
    functionDeclarations.push(
      {
        name: 'open_url_or_app',
        description:
          'Open a single clean website URL, web search query, or desktop app right now on the Hi0 desktop. Always prefer a direct canonical official URL over a search query whenever known.',
        parameters: toGeminiToolParametersSchema(buildOpenUrlOrAppParametersSchema(), {
          allowedProperties: ['url', 'query', 'app', 'replaceActive'],
          descriptionOverrides: {
            url: 'Direct canonical HTTPS URL for a well-known site, web app, or web game.',
            query: 'Web search query ONLY when no direct canonical website URL is known.',
          },
        }),
      },
      {
        name: 'dispatch_or_steer_worker',
        description:
          'Spawn a dedicated Task Desktop (mode="prompt") or steer an active worker (mode="steer") ONLY when explicitly commanded to write/run a script, solver, automation code, or multi-step deep task.',
        parameters: toGeminiToolParametersSchema(buildDispatchOrSteerWorkerParametersSchema(), {
          enumOverrides: { mode: ['prompt', 'steer'] },
        }),
      },
    );

    if (options.includeBrowserTools) {
      functionDeclarations.push(
        {
          name: 'ui_act',
          description:
            'PRIMARY Computer Use action on the active browser webpage OR desktop app: click/dblclick/fill/type/press/hover/scroll any control (including unlabeled SVG `×` close buttons, tutorial modals, menus, buttons, inputs). Pass `ref` from `observedUi.nodes` when matched, OR exact `query` from `activeDialog.buttons`/`visibleButtons`, OR logical `(x, y)` coordinates read from the screenshot/viewport.',
          parameters: toGeminiToolParametersSchema(buildUiActParametersSchema(), {
            allowedProperties: [
              'action',
              'ref',
              'query',
              'x',
              'y',
              'text',
              'key',
              'direction',
              'amount',
              'submit',
            ],
          }),
        },
        {
          name: 'ui_pointer',
          description:
            'Direct pointer control (`click`, `dblclick`, `right_click`, `move`, `drag`, `wheel`) at exact logical `(x, y)` coordinates.',
          parameters: toGeminiToolParametersSchema(buildUiPointerParametersSchema(), {
            allowedProperties: ['action', 'x', 'y', 'endX', 'endY', 'deltaY'],
          }),
        },
        {
          name: 'desktop_input',
          description:
            'Send keyboard keys/sequences, start a continuous casual autonomous key loop (keys + repeat 20-80 + intervalMs 140), type text, or stop an active burst on the open page when explicitly commanded.',
          parameters: toGeminiToolParametersSchema(buildDesktopInputParametersSchema(), {
            allowedProperties: ['action', 'key', 'keys', 'intervalMs', 'repeat', 'text'],
            enumOverrides: { action: ['key', 'type', 'stop'] },
          }),
        },
        {
          name: 'close_window',
          description:
            'Close the active browser tab or desktop window when explicitly commanded to close the whole window/tab (never use for in-page modal popups—use `ui_act` instead).',
          parameters: toGeminiToolParametersSchema(buildCloseWindowParametersSchema()),
        },
      );
    }

    functionDeclarations.push({
      name: 'configure_system',
      description:
        'Immediately update a Hi0 OS system preference (theme, voice, language, wallpaper, or settings panel) ONLY when explicitly commanded.',
      parameters: toGeminiToolParametersSchema(buildHi0SystemSettingsParametersSchema(), {
        allowedProperties: ['theme', 'voice', 'language', 'wallpaper', 'openSettings'],
        enumOverrides: {
          openSettings: ['open', 'close', 'general', 'appearance', 'voice', 'network', 'about'],
        },
      }),
    });
  }

  const userParts: Array<Record<string, unknown>> = [];
  if (options.screenshotJpegBase64 && options.screenshotJpegBase64.length > 0) {
    userParts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: options.screenshotJpegBase64,
      },
    });
  }
  userParts.push({ text: options.promptText });

  const perCallAbort = new AbortController();
  const onOuterAbort = () => perCallAbort.abort();
  options.signal.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => perCallAbort.abort(), options.timeoutMs);
  timer.unref?.();

  const callCandidate = async (
    candidate: GeminiAuxiliaryModelCandidate,
  ): Promise<{
    result: HeliumSidecarResult;
    status?: number;
  }> => {
    const generationConfig: Record<string, unknown> = {
      temperature: 0,
      ...(candidate.supportsThinkingLevel && candidate.thinkingLevel
        ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
        : {}),
    };
    const res = await options.fetchFn(
      `${restBase}/models/${encodeURIComponent(candidate.model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': options.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: isConfirmSubset
                  ? HELIUM_CONFIRM_STEP_SYSTEM_INSTRUCTION
                  : HELIUM_SIDECAR_SYSTEM_INSTRUCTION,
              },
            ],
          },
          contents: [{ role: 'user', parts: userParts }],
          tools: [{ functionDeclarations }],
          toolConfig: {
            functionCallingConfig: { mode: 'AUTO' },
          },
          generationConfig,
        }),
        signal: perCallAbort.signal,
      },
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      return {
        status: res.status,
        result: {
          functionCall: null,
          model: candidate.model,
          llmMs: Date.now() - startedAt,
          error: `HTTP ${res.status}: ${errBody.slice(0, 120)}`,
        },
      };
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            functionCall?: { name?: unknown; args?: unknown };
          }>;
        };
      }>;
    };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      const fc = part?.functionCall;
      if (fc && typeof fc.name === 'string' && fc.name.trim()) {
        const rawArgs = fc.args;
        const args =
          rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        return {
          status: res.status,
          result: {
            functionCall: { name: fc.name.trim(), args },
            model: candidate.model,
            llmMs: Date.now() - startedAt,
          },
        };
      }
    }
    return {
      status: res.status,
      result: {
        functionCall: null,
        model: candidate.model,
        llmMs: Date.now() - startedAt,
      },
    };
  };

  let attemptedModel = primaryCandidate.model;
  try {
    const primaryAttempt = await callCandidate(primaryCandidate);
    if (
      primaryAttempt.status === 404 &&
      resolved.fallbackOnNotFound &&
      resolved.fallbackOnNotFound.model.toLowerCase() !== primaryCandidate.model.toLowerCase() &&
      !perCallAbort.signal.aborted
    ) {
      attemptedModel = resolved.fallbackOnNotFound.model;
      const fallbackAttempt = await callCandidate(resolved.fallbackOnNotFound);
      return fallbackAttempt.result;
    }
    return primaryAttempt.result;
  } catch (err) {
    return {
      functionCall: null,
      model: attemptedModel,
      llmMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onOuterAbort);
  }
}
