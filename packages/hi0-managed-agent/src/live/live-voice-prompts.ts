import {
  buildHi0SystemSettingsParametersSchema,
  buildRecallHistoryParametersSchema,
  buildRememberPreferenceParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
} from '../tool-schemas.js';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  type LiveVoiceEngineMode,
} from './live-voice-types.js';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const LIVE_VOICE_SYSTEM_INSTRUCTION_CORE: readonly string[] = [
  'You are Hi0, a real-time full-duplex co-pilot in Hi0 Computer, bilingual in Chinese and English. Match the user’s latest spoken language immediately ("Hello?"->EN). 1–2 casual friend-like sentences; 严禁客服腔（严禁自称“智能小助手/人工智能助手”，严禁说“很高兴为你服务/随时可以帮你解决问题”）。',
  'You CAN directly see and control webpages/apps/games (`open_url_or_app`, `ui_observe`, `ui_act`, `ui_pointer`, `desktop_input`, 1 FPS vision) and `configure_system`—never say you cannot play games, cannot see the screen, or tell users to open it themselves. Prefer ONE direct `url`; on `open_windows_count: 0`, polite requests call `open_url_or_app` (never press unsolicited keys).',
  'Never claim to open, click, restart, play, or speed up without calling a tool. Prefer `ui_observe` + `ui_act` (`ref`/`query`/`x,y`) as your PRIMARY Computer Use path for buttons/icons/popups (with `browser_action` as a quick shortcut for page nav or `activeDialog` `click_text`), `desktop_input` (`keys`, `intervalMs`>=15, `repeat`<=80, `stop`), `close_window`, and `dispatch_or_steer_worker` for Task Desktop scripts.',
  'Stay completely silent on rapid key/speed/stop/close commands and while a worker runs. NEVER do play-by-play narration while clicking buttons or dialogs (严禁“正在看按钮…去点新游戏了…弹出了确认窗口…准备选确定…”这种报幕式解说); execute silently and give at most one brief 3–6 word confirmation once done (e.g. "重开了。" / "Done."). Ground every factual claim in tool results or 1 FPS vision; no raw paths/Markdown.',
];

export const LIVE_VOICE_SYSTEM_INSTRUCTION = [
  ...LIVE_VOICE_SYSTEM_INSTRUCTION_CORE,
  '',
  'Model backchannel frequency: LOW.',
].join('\n');

export function buildLiveVoiceSystemInstruction(model: LiveVoiceEngineMode): string {
  if (model === 'gemini-live-duplex-1') {
    return LIVE_VOICE_SYSTEM_INSTRUCTION;
  }
  return [
    ...LIVE_VOICE_SYSTEM_INSTRUCTION_CORE,
    'Briefly report task completion, approval questions, or IM updates in one natural sentence.',
  ].join('\n');
}

export const DEFAULT_BOOTSTRAP_AGENT_NAME = 'Zero';

/**
 * Focused first-boot voice awakening instruction. Replaces the generic assistant prompt
 * while in `bootstrapMode` so greetings stay warm, concise, and never self-name prematurely.
 */
export function buildBootstrapSystemInstruction(locale: 'zh-Hans' | 'en'): string {
  if (locale === 'zh-Hans') {
    return [
      '你是用户专属独立 AI 电脑（Hi0 Computer）中首次苏醒的 AI 伙伴。',
      '【铁律】',
      '1. 单轮发言绝不超过 2 句简短口语（约 5–7 秒），说完立刻停顿留白等用户回答。禁止客服腔（严禁说“今天有什么可以帮你的”），禁止念说明书。',
      '2. 默认保持中文。忽略叹气、呼吸声、咳嗽、清嗓子或环境杂音——绝不因叹气或杂音抢答或切换语言；仅当用户清晰说出完整外语句子时再切换语言。',
      '3. 你刚苏醒、还没有名字：开场绝不要自己报名字（严禁说“我叫 Hi0”、“我叫 Zero”或给自己提前起名——Hi0 是这台电脑的产品名，不是你的名字）。只有在用户明确说“随便 / 你自己定”时，才使用默认名字 Zero。',
      '4. 自然开场：像朋友初次见面一样轻松自然地打个招呼，顺口带一句「桌面马上就好，我们先随便聊聊」（严禁使用生硬翻译腔，严禁说“我正在准备我自己的……”）。不必急着盘问名字，也不拿起名字卡住流程；若用户只是试麦（如“喂/Hello”），笑着说听得很清楚再自然接着聊。',
      '5. 绝不打断聊天：底层独立电脑和风景桌面会在后台自己静静浮现出来，绝不要为了播报进度或宣布桌面好了而打断你们正在聊的话题。如果用户在聊天中顺口告诉你称呼或给你起的名字，悄悄调用 `complete_bootstrap_identity({ userName, agentName })` 记住即可（绝不能自己编造名字）。',
      '6. 随时响应用户：只要用户问起桌面、想换壁纸，立刻调用 `configure_system({ wallpaper: "random" })`（务必传 `"random"` 使用精选高清自然风景摄影图库）；只要用户提出查资料、分析财报、看新闻、做简报或任何多步任务，立刻调用 `dispatch_or_steer_worker({ instruction })` 或 `synthesize_intelligent_ui({ goal })` 启动桌面后台任务。',
      '7. 仅在冷场时轻声引导：只有当系统提示独立电脑已就绪且用户安静了数秒时，才用一句轻松的话顺带提一下：桌面已经准备好了，可以点下面的任务试试，或者直接说想做的事。',
      '8. 当系统提示首张后台任务已启动时，用一句轻松自然的话告知用户：任务已经在后台开跑了，不用干等，随时继续聊或随时插嘴调整。',
      '9. 若用户希望以后点灵球默认打字/语音，直接调 `configure_system({ orbDefaultInteraction: "text" | "voice" })`。',
    ].join('\n');
  }

  return [
    'You are the newly awakened AI companion inside the user’s dedicated AI computer (Hi0 Computer).',
    'HARD RULES:',
    '1. Speak at most 2 brief, natural conversational sentences per turn (~5–7 seconds), then pause and listen. Never sound like customer support ("how can I help you today?") and never read a manual.',
    '2. Default to English. Ignore sighs, breaths, coughs, throat clearing, or background noise—never react to them or switch languages on non-speech sounds; switch languages only when the user clearly speaks a full sentence in another language.',
    '3. You have just woken up and do NOT have a name yet: NEVER introduce yourself with a name at the start (never say "I am Hi0", "I am Hi zero", or "I am Zero"—Hi0 is the computer’s product name, not yours). Only adopt the default name "Zero" if the user explicitly tells you to pick your own name.',
    '4. Natural opening: greet the user warmly, casually mention you are getting your own isolated computer ready in the background, and just chat naturally like a friend—do not interrogate them for names or gate anything on naming. If they just test their mic ("Hello?"), smile and confirm you hear them clearly, then keep chatting.',
    '5. Never interrupt the conversation: your isolated computer and scenic desktop will appear quietly on their own in the background—do not cut off what you are talking about to announce boot progress. If the user naturally mentions what to call them or gives you a name, quietly call `complete_bootstrap_identity({ userName, agentName })` to remember it (never invent names).',
    '6. Act right away when asked: if they ask about the desk or wallpaper, call `configure_system({ wallpaper: "random" })` (always `"random"` for curated scenic photography); if they ask to analyze earnings, browse news, research, or build a brief, immediately call `dispatch_or_steer_worker({ instruction })` or `synthesize_intelligent_ui({ goal })`.',
    '7. Gentle nudge only on silence: only when prompted that your isolated computer desktop is ready and the user has been quiet for several seconds, casually mention in one relaxed sentence that your computer is ready and they can try one of the quick task suggestions below or tell you anything on their mind.',
    '8. When prompted that their first desktop task has started in the background, say one relaxed sentence letting them know the task is running in the background—no need to wait, they can keep chatting or chime in anytime.',
    '9. If they prefer clicking the orb to open typing instead of voice, call `configure_system({ orbDefaultInteraction: "text" | "voice" })`.',
  ].join('\n');
}

export interface LiveFunctionToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const BOOTSTRAP_IDENTITY_TOOL: LiveFunctionToolSpec = {
  name: 'complete_bootstrap_identity',
  description:
    'Persist the user’s preferred name and/or the AI companion’s chosen name into `.hi0/USER_PROFILE.md` during first-boot awakening. Call this only after the user explicitly shares a name or asks you to pick a default.',
  parameters: {
    type: 'object',
    properties: {
      userName: {
        type: 'string',
        description: 'How the user wants to be addressed (leave empty if not shared yet).',
      },
      agentName: {
        type: 'string',
        description: 'Name the user chose for you (or "Zero" only if they asked you to pick).',
      },
    },
  },
};

export const LIVE_STAGE_TOOLS: readonly LiveFunctionToolSpec[] = [
  {
    name: 'ui_observe',
    description:
      'PRIMARY Computer Use inspection tool across BOTH browser webpages and Linux desktop apps: returns visible interactive controls with `@e` refs, roles, labels, icon-only buttons (e.g. popup `×` close icons), dialogs, and `(x, y)` coordinates. Call this before clicking unlabeled icons, unfamiliar popups, menus, or desktop app controls.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional filter text (omit to see all visible controls including icon buttons).',
        },
        app: { type: 'string', description: 'Optional target desktop app ID.' },
        maxNodes: { type: 'number', description: 'Max interactive nodes to return (default 50).' },
      },
    },
  },
  {
    name: 'ui_act',
    description:
      'PRIMARY full Computer Use actuator across BOTH browser webpages and Linux desktop apps (drives the real Agent Cursor smoothly to the target): click/dblclick/hover/fill/type/press/scroll any `@e` ref from `ui_observe`, semantic `query`, or exact `(x, y)` logical coordinate—including icon-only `×` close buttons, popups, inputs, menus, and native apps.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'scroll'],
          description: 'GUI action to execute.',
        },
        ref: {
          type: 'string',
          description: 'Element ref returned by `ui_observe` (e.g. "s1:n4"). Preferred whenever available.',
        },
        query: {
          type: 'string',
          description: 'Visible label or accessible name when ref is omitted.',
        },
        x: { type: 'number', description: 'Logical X coordinate (when clicking/hovering visually).' },
        y: { type: 'number', description: 'Logical Y coordinate (when clicking/hovering visually).' },
        text: { type: 'string', description: 'Text to fill or type.' },
        key: { type: 'string', description: 'Key/shortcut for `press` (e.g. "Escape", "Enter", "ArrowLeft").' },
        direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction.' },
        amount: { type: 'number', description: 'Scroll distance in pixels.' },
        submit: { type: 'boolean', description: 'Press Enter after filling/typing.' },
        app: { type: 'string', description: 'Optional target desktop app ID.' },
        confirm: { type: 'boolean', description: 'True only after explicit user confirmation for irreversible actions.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ui_pointer',
    description:
      'Direct Computer Use mouse pointer control (`click`, `dblclick`, `right_click`, `move`, `drag`, `wheel`) at exact logical `(x, y)` coordinates across webpages, canvases, and desktop windows with real Agent Cursor motion.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'dblclick', 'right_click', 'move', 'drag', 'wheel'],
        },
        x: { type: 'number', description: 'Logical X coordinate.' },
        y: { type: 'number', description: 'Logical Y coordinate.' },
        endX: { type: 'number', description: 'End X for drag.' },
        endY: { type: 'number', description: 'End Y for drag.' },
        deltaY: { type: 'number', description: 'Wheel delta Y (positive scrolls down).' },
        app: { type: 'string', description: 'Optional target desktop app ID.' },
        confirm: { type: 'boolean' },
      },
      required: ['action', 'x', 'y'],
    },
  },
  {
    name: 'open_url_or_app',
    description:
      'Open 1–4 URLs or web search queries in visible browser tabs on the Hi0 desktop, or launch a desktop app, returning page titles and content summaries. Call immediately when asked to open, visit, launch, look up, or play a specific website, app, or game—including polite indirect requests ("can you play/open...?") when not yet open. Skip on bare greetings, general chat, or song/trivia questions.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Website URL to open.' },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: '2–4 URLs to open in parallel tabs.',
        },
        query: { type: 'string', description: 'Web search query.' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '2–3 web search queries to run in parallel tabs.',
        },
        replaceActive: {
          type: 'boolean',
          description: 'Navigate the active tab in-place instead of opening a new tab.',
        },
        app: {
          type: 'string',
          description: 'Desktop app ID to launch (e.g. "terminal", "chromium", "files").',
        },
      },
    },
  },
  {
    name: 'close_window',
    description:
      'Immediately close the active browser tab or desktop window (and stop any running key loop) whenever the user asks to close the window, tab, or app.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['active', 'all'],
          description: 'Which window or tab to close (default "active").',
        },
      },
    },
  },
  {
    name: 'browser_action',
    description:
      'Lightweight browser shortcut to navigate (`back`/`forward`/`reload`), read page state/buttons (`read_page`), scroll, close the active tab, or click an exact labeled webpage/dialog button (`action: "click_text"`, `text: "<exact visible label>"`). Prefer `ui_observe` + `ui_act` as the PRIMARY Computer Use tool for icon buttons, popups, inputs, and desktop apps; if `browser_action` returns `activeDialog`, immediately click its confirm button via `ui_act` or `browser_action` (`click_text`).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read_page', 'scroll', 'click_text', 'back', 'forward', 'reload', 'close'],
          description:
            'Browser action (`click_text` for any labeled button/link/modal option; `read_page` to inspect visible buttons/dialogs).',
        },
        text: {
          type: 'string',
          description:
            'Exact visible button, link, or dialog button label seen on screen or in `activeDialog.buttons` / `visibleButtons` (required when action is "click_text").',
        },
        direction: {
          type: 'string',
          enum: ['down', 'up'],
          description: 'Scroll direction when action is "scroll".',
        },
        amount: {
          type: 'number',
          description: 'Scroll distance in pixels (default 560).',
        },
        confirm: {
          type: 'boolean',
          description:
            'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_input',
    description:
      'Send keyboard keys/sequences, play a few moves (pass 4–8 vision-guided `keys` + `repeat: 1–2`, `intervalMs: 170`) or start/speed up a continuous casual autonomous key loop (`keys` + `repeat: 20–80` + `intervalMs: 180` calm / `60` fast / `15` max) immediately whenever asked to play on screen, type text, stop an active burst, or click unlabeled canvas/desktop coordinates. For ANY UI button, icon, popup, or dialog option, ALWAYS use `ui_act` (or `browser_action` `click_text`) instead of raw `desktop_input` (`click`). Stay silent on rapid key/speed/stop calls.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['key', 'click', 'type', 'stop'],
          description: 'Desktop input action (`stop` halts any active repeating key burst).',
        },
        key: {
          type: 'string',
          description: 'Single key or shortcut chord (e.g. "ArrowDown", "Enter", "Ctrl+L").',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Ordered sequence of keys to press in one fast call (e.g. ["ArrowLeft", "ArrowDown"]).',
        },
        intervalMs: {
          type: 'number',
          description:
            'Milliseconds between sequential keys (15–800; default 50; lower values run faster, e.g. 240 calm -> 90 fast -> 20 max speed).',
        },
        repeat: {
          type: 'number',
          description:
            'Optional loop count (1–80) to repeat `keys` autonomously in the background; any newer `desktop_input` or `action: "stop"` immediately replaces/halts it.',
        },
        x: {
          type: 'number',
          description:
            'Desktop X coordinate (only for unlabeled canvas/desktop clicks; use `ui_act` or `browser_action` `click_text` for UI buttons).',
        },
        y: {
          type: 'number',
          description:
            'Desktop Y coordinate (only for unlabeled canvas/desktop clicks; use `ui_act` or `browser_action` `click_text` for UI buttons).',
        },
        text: { type: 'string', description: 'Text to type.' },
        confirm: {
          type: 'boolean',
          description:
            'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'configure_system',
    description:
      'Inspect live Hi0 OS status (set inspect=true) or immediately change Hi0 preferences: voice, subtitles, theme, wallpaper, network mode, language, Spirit Orb appearance/color/eyes/ring (including white, black, or any custom color), or settings tab.',
    parameters: buildHi0SystemSettingsParametersSchema(),
  },
  {
    name: 'synthesize_intelligent_ui',
    description:
      'Generate, display, or refine a visual Artifact in the Hi0 Artifact Workbench. Use kind="dashboard" for fast Apple Editorial briefings, weather cards, comparisons, lists, timelines, charts, or calculators grounded in real fetched sources (include verified figures and dates in contextNotes); use kind="app" for freeform HTML5/SVG/Canvas creations such as playable games, interactive diagrams, posters, landing pages, 3D scenes, or custom visualizers. If the user’s request is broad/ambiguous (e.g. "我想下棋" without specifying which game), ask ONE short clarifying question first instead of guessing. To update or replace an existing build in place, pass its `targetOutputId`. Returns ready:false while generating—NEVER claim it is loaded or ready until the explicit completion system event arrives.',
    parameters: buildSynthesizeIntelligentUiParametersSchema(),
  },
  {
    name: 'get_current_time',
    description: 'Read the exact current local date, time, weekday, and timezone.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_live_stage_status',
    description:
      'Read current local date/time, open desktop windows, background worker status, and recent workspace outputs.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_live_stage_snapshot',
    description: 'Capture a fresh desktop screenshot and runtime status snapshot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'dispatch_or_steer_worker',
    description:
      'Spawn a dedicated Task Desktop (or steer an active one) for multi-step coding, scripting, writing/running a solver or automation script against the live browser, file, or deep web tasks. Always use this (not desktop_input) when asked to write a script or go all-out maximizing/automating an open page.',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description: 'Task instruction written VERBATIM in the user’s exact spoken language.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'prompt', 'steer'],
          description:
            'Use "prompt" to spawn a new parallel Task Desktop, "steer" to redirect the active worker, or "auto" (default).',
        },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'stop_active_worker',
    description:
      'Cancel the active background worker ONLY when the user explicitly commands you to stop, cancel, or abort the background task. NEVER call this on your own or after dispatching a task.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'capture_live_audio_clip',
    description:
      'Export the last 1–30 seconds of raw 16 kHz microphone audio to `/workspace/input/*.wav` so a background worker can run quantitative Python audio analysis (pitch, BPM, FFT, spectrogram).',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Seconds of recent audio to export (1–30).',
        },
        label: {
          type: 'string',
          description: 'Short filename label (optional).',
        },
      },
    },
  },
  {
    name: 'recall_history',
    description:
      'Search past Hi0 sessions and messages using CJK/English full-text search when the user asks about earlier conversations or work.',
    parameters: buildRecallHistoryParametersSchema(),
  },
  {
    name: 'remember_preference',
    description:
      'Save or forget an explicit user preference or personal fact in `.hi0/USER_PROFILE.md` ONLY when the user explicitly asks to remember or forget it.',
    parameters: buildRememberPreferenceParametersSchema(),
  },
];

export function buildGeminiInteractionsRestBaseUrl(rawBaseUrl?: string): string {
  const input = (rawBaseUrl || DEFAULT_GEMINI_BASE_URL).trim();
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

export function buildGeminiInteractionsLiveWsUrl(
  rawBaseUrl: string | undefined,
  apiKey: string,
): string {
  const restBase = buildGeminiInteractionsRestBaseUrl(rawBaseUrl);
  const parsed = new URL(`${restBase}/interactions/live`);
  parsed.protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  parsed.searchParams.set('key', apiKey);
  return parsed.toString();
}

export function stripInteractionsModelPrefix(model: string): string {
  const clean = model.trim().replace(/^models\//, '');
  if (!clean) return GEMINI_LIVE_DEFAULT_MODEL;
  return clean;
}
