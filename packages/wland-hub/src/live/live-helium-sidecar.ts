/**
 * Arbiter-gated Multimodal System-2 Computer Use Grounder (`gemini-helium`, `thinkingLevel: 'MINIMAL'`).
 *
 * Sees BOTH the live screenshot (`inlineData` JPEG) AND Hi0's full `mcpRuntime` `ui_observe`
 * accessibility/DOM tree (`@e` refs, icon buttons, modals, and exact logical `(x, y)` boxes).
 * Every dispatched action executes strictly through `LiveActionArbiter` -> `mcpRuntime.executeTool`
 * so the real `AgentPointerOverlay` cursor glides smoothly to the target control (including
 * unlabeled SVG `×` close buttons, popups, menus, inputs, and native Linux desktop apps).
 */

import {
  resolveAuxiliaryGeminiModels,
  type GeminiAuxiliaryModelCandidate,
} from '@hi0/managed-agent';

export const CONTRADICTORY_ACTION_REFUSAL_RE =
  /(?:\b(?:can'?t|cannot|not able to|unable to)\s+(?:do (?:that|this|it)|change|switch|update|open|access|control|play|adjust|set|see|close|click)\b|\b(?:you'?ll (?:need|want|have) to|please)\s+(?:open|change|switch|do|go to|click|close)\b.{0,45}\byourself\b|\bopen (?:up )?(?:your )?(?:settings|it) yourself\b|无法直接|没办法直接|做不到|不能直接(?:更改|切换|更换|打开|关闭|点掉|操控|操作|控制|点击|玩)|(?:没办法|无法|不能)(?:直接)?(?:操控|操作|控制)(?:鼠标|键盘|游戏|网页|屏幕)|需要你自己(?:打开|更改|切换|设置|操作|玩)|你自己去(?:设置|打开))/i;

/**
 * Normalizes Gemini Live's inter-CJK token spacing (e.g. `"没 办法 直接 操控"` -> `"没办法直接操控"`)
 * before testing `CONTRADICTORY_ACTION_REFUSAL_RE`, so spaced Chinese refusals never slip through.
 */
export function matchesContradictoryActionRefusal(text: string): boolean {
  if (!text) return false;
  const compactCjk = text.replace(/(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '');
  return CONTRADICTORY_ACTION_REFUSAL_RE.test(compactCjk);
}

const HELIUM_SIDECAR_SYSTEM_INSTRUCTION = [
  'You are a strict, ultra-low-latency multimodal Computer Use grounding sidecar for Hi0 Computer.',
  'You receive a live screenshot of the desktop/browser (if open) PLUS the real `ui_observe` interactive element tree (`ref`, `role`, `name`, `x`, `y`, `width`, `height`, `viewport`).',
  'Decide ONLY whether the user’s latest finalized utterance warrants an immediate tool call:',
  '(a) `open_url_or_app`: open a website, search, or desktop app—including (1) polite indirect requests on an empty desktop (`openWindowsCount === 0`) to play/open a specific site/app/game, (2) elliptical follow-ups ("open it first" / "打开它"), and (3) unfulfilled-promise follow-ups when `openWindowsCount === 0`. Always prefer a SINGLE clean direct official `url` over a search query.',
  '(b) `ui_act`: PRIMARY Computer Use tool for ANY button, icon-only `×` popup close button, tutorial overlay, menu, dialog, link, input field, scroll, or desktop app control. Prefer passing exact `ref` from `observedUi.nodes` whenever a matching node exists; if an icon/popup control is visible in the screenshot without a matching node, pass exact logical `x, y` coordinates scaled to `observedUi.viewport`!',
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

interface HeliumSidecarResult {
  functionCall: { name: string; args: Record<string, unknown> } | null;
  model: string;
  llmMs: number;
  error?: string;
}

function buildGeminiRestBaseUrl(rawBaseUrl?: string): string {
  const input = (rawBaseUrl || 'https://generativelanguage.googleapis.com/v1beta').trim();
  const parsed = new URL(input);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/v1beta\/openai$/i, '/v1beta');
  pathname = pathname.replace(/\/v1\/openai$/i, '/v1beta');
  pathname = pathname.replace(/\/openai$/i, '');
  if (!/\/v1(?:beta|alpha)?$/i.test(pathname)) {
    pathname = `${pathname}/v1beta`;
  } else {
    pathname = pathname.replace(/\/v1$/i, '/v1beta');
  }
  parsed.pathname = pathname;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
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
  screenshotJpegBase64?: string | null;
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

  const restBase = buildGeminiRestBaseUrl(options.baseUrl);
  const functionDeclarations: Array<Record<string, unknown>> = [
    {
      name: 'open_url_or_app',
      description:
        'Open a single clean website URL, web search query, or desktop app right now on the Hi0 desktop. Always prefer a direct canonical official URL over a search query whenever known.',
      parameters: {
        type: 'OBJECT',
        properties: {
          url: {
            type: 'STRING',
            description: 'Direct canonical HTTPS URL for a well-known site, web app, or web game.',
          },
          query: {
            type: 'STRING',
            description: 'Web search query ONLY when no direct canonical website URL is known.',
          },
          app: {
            type: 'STRING',
            description: 'Desktop app ID to launch (e.g. "terminal", "chromium", "files").',
          },
          replaceActive: {
            type: 'BOOLEAN',
            description: 'Navigate active tab in-place instead of opening a new tab.',
          },
        },
      },
    },
    {
      name: 'dispatch_or_steer_worker',
      description:
        'Spawn a dedicated Task Desktop (mode="prompt") or steer an active worker (mode="steer") ONLY when explicitly commanded to write/run a script, solver, automation code, or multi-step deep task.',
      parameters: {
        type: 'OBJECT',
        properties: {
          instruction: {
            type: 'STRING',
            description: 'Task instruction in the user’s exact spoken language.',
          },
          mode: {
            type: 'STRING',
            enum: ['prompt', 'steer'],
          },
        },
        required: ['instruction'],
      },
    },
  ];

  if (options.includeBrowserTools) {
    functionDeclarations.push(
      {
        name: 'ui_act',
        description:
          'PRIMARY Computer Use action on the active browser webpage OR desktop app: click/dblclick/fill/type/press/hover/scroll any control (including unlabeled SVG `×` close buttons, tutorial modals, menus, buttons, inputs). Pass `ref` from `observedUi.nodes` when matched, OR logical `(x, y)` coordinates read from the screenshot/viewport.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'scroll'],
            },
            ref: {
              type: 'STRING',
              description: 'Exact node ref from `observedUi.nodes` (e.g. "@e0:s1:n5").',
            },
            query: {
              type: 'STRING',
              description: 'Semantic button/control label if ref is omitted.',
            },
            x: {
              type: 'NUMBER',
              description: 'Logical X coordinate inside `observedUi.viewport` when clicking visually.',
            },
            y: {
              type: 'NUMBER',
              description: 'Logical Y coordinate inside `observedUi.viewport` when clicking visually.',
            },
            text: { type: 'STRING', description: 'Text to fill or type.' },
            key: { type: 'STRING', description: 'Key name for `press` (e.g. "Escape", "Enter").' },
            direction: { type: 'STRING', enum: ['up', 'down'] },
            amount: { type: 'NUMBER' },
            submit: { type: 'BOOLEAN' },
          },
          required: ['action'],
        },
      },
      {
        name: 'ui_pointer',
        description:
          'Direct pointer control (`click`, `dblclick`, `right_click`, `move`, `drag`, `wheel`) at exact logical `(x, y)` coordinates.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['click', 'dblclick', 'right_click', 'move', 'drag', 'wheel'],
            },
            x: { type: 'NUMBER' },
            y: { type: 'NUMBER' },
            endX: { type: 'NUMBER' },
            endY: { type: 'NUMBER' },
            deltaY: { type: 'NUMBER' },
          },
          required: ['action', 'x', 'y'],
        },
      },
      {
        name: 'desktop_input',
        description:
          'Send keyboard keys/sequences, start a continuous casual autonomous key loop (keys + repeat 20-80 + intervalMs 140), type text, or stop an active burst on the open page when explicitly commanded.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['key', 'type', 'stop'],
            },
            key: { type: 'STRING' },
            keys: { type: 'ARRAY', items: { type: 'STRING' } },
            intervalMs: { type: 'NUMBER' },
            repeat: { type: 'NUMBER' },
            text: { type: 'STRING' },
          },
          required: ['action'],
        },
      },
      {
        name: 'close_window',
        description:
          'Close the active browser tab or desktop window when explicitly commanded to close the whole window/tab (never use for in-page modal popups—use `ui_act` instead).',
        parameters: {
          type: 'OBJECT',
          properties: {
            scope: {
              type: 'STRING',
              enum: ['active', 'all'],
            },
          },
        },
      },
    );
  }

  functionDeclarations.push({
    name: 'configure_system',
    description:
      'Immediately update a Hi0 OS system preference (theme, voice, language, wallpaper, or settings panel) ONLY when explicitly commanded.',
    parameters: {
      type: 'OBJECT',
      properties: {
        theme: { type: 'STRING', enum: ['light', 'dark', 'system'] },
        voice: { type: 'STRING' },
        language: { type: 'STRING', enum: ['zh-Hans', 'en'] },
        wallpaper: { type: 'STRING' },
        openSettings: {
          type: 'STRING',
          enum: ['open', 'close', 'general', 'appearance', 'voice', 'network', 'about'],
        },
      },
    },
  });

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
            parts: [{ text: HELIUM_SIDECAR_SYSTEM_INSTRUCTION }],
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
