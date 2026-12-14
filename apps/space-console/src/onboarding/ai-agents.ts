import claudeColorIconUrl from '../assets/ai-icons/claude-color.svg';
import openaiIconUrl from '../assets/ai-icons/openai.svg';
import cursorIconUrl from '../assets/ai-icons/cursor.svg';
import antigravityColorIconUrl from '../assets/ai-icons/antigravity-color.svg';
import windsurfIconUrl from '../assets/ai-icons/windsurf.svg';
import opencodeIconUrl from '../assets/ai-icons/opencode.svg';
import openclawColorIconUrl from '../assets/ai-icons/openclaw-color.svg';
import geminicliColorIconUrl from '../assets/ai-icons/geminicli-color.svg';
import kiroColorIconUrl from '../assets/ai-icons/kiro-color.svg';
import githubCopilotIconUrl from '../assets/ai-icons/githubcopilot.svg';
import clineIconUrl from '../assets/ai-icons/cline.svg';
import kimiColorIconUrl from '../assets/ai-icons/kimi-color.svg';
import traeColorIconUrl from '../assets/ai-icons/trae-color.svg';
import workbuddyColorIconUrl from '../assets/ai-icons/workbuddy-color.svg';
import codebuddyColorIconUrl from '../assets/ai-icons/codebuddy-color.svg';
import qoderColorIconUrl from '../assets/ai-icons/qoder-color.svg';
import qwenColorIconUrl from '../assets/ai-icons/qwen-color.svg';
import deepseekColorIconUrl from '../assets/ai-icons/deepseek-color.svg';
import eveIconUrl from '../assets/ai-icons/eve.svg';
import type { MessageKey } from '../i18n';

const BUILTIN_AGENT_IDS = [
  'eve',
  'claude-code',
  'codex',
  'cursor',
  'antigravity',
  'windsurf',
  'claude-desktop',
  'opencode',
  'openclaw',
  'gemini-cli',
  'kiro',
  'vscode',
  'cline',
  'kimi-code',
  'trae',
  'workbuddy',
  'codebuddy',
  'qoder',
  'qwen-code',
  'dsh',
] as const;

export type BuiltinClientId = (typeof BUILTIN_AGENT_IDS)[number];

export interface HostMcpClientStatus {
  id: BuiltinClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  connected: boolean;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}

export interface BuiltinAgentMeta {
  name: string;
  avClass: string;
  iconUrl: string;
  invertIcon?: boolean;
  openTipKey: MessageKey;
  connectHintKey: MessageKey;
}

export const BUILTIN_AGENT_META: Record<BuiltinClientId, BuiltinAgentMeta> = {
  eve: {
    name: 'eve',
    avClass: 'hi0-ob-av-dark',
    iconUrl: eveIconUrl,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  'claude-code': {
    name: 'Claude Code',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  codex: {
    name: 'ChatGPT · Codex',
    avClass: 'hi0-ob-av-dark',
    iconUrl: openaiIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  cursor: {
    name: 'Grok Build',
    avClass: 'hi0-ob-av-dark',
    iconUrl: cursorIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  antigravity: {
    name: 'Antigravity',
    avClass: 'hi0-ob-av-light',
    iconUrl: antigravityColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  windsurf: {
    name: 'Windsurf',
    avClass: 'hi0-ob-av-dark',
    iconUrl: windsurfIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  'claude-desktop': {
    name: 'Claude Desktop',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  opencode: {
    name: 'OpenCode',
    avClass: 'hi0-ob-av-dark',
    iconUrl: opencodeIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  openclaw: {
    name: 'OpenClaw',
    avClass: 'hi0-ob-av-light',
    iconUrl: openclawColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  'gemini-cli': {
    name: 'Gemini CLI',
    avClass: 'hi0-ob-av-light',
    iconUrl: geminicliColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  kiro: {
    name: 'Kiro',
    avClass: 'hi0-ob-av-light',
    iconUrl: kiroColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  vscode: {
    name: 'VS Code',
    avClass: 'hi0-ob-av-dark',
    iconUrl: githubCopilotIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  cline: {
    name: 'Cline',
    avClass: 'hi0-ob-av-dark',
    iconUrl: clineIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  'kimi-code': {
    name: 'Kimi Code',
    avClass: 'hi0-ob-av-light',
    iconUrl: kimiColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  trae: {
    name: 'Trae',
    avClass: 'hi0-ob-av-dark',
    iconUrl: traeColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  workbuddy: {
    name: 'WorkBuddy',
    avClass: 'hi0-ob-av-light',
    iconUrl: workbuddyColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  codebuddy: {
    name: 'CodeBuddy',
    avClass: 'hi0-ob-av-light',
    iconUrl: codebuddyColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  qoder: {
    name: 'Qoder',
    avClass: 'hi0-ob-av-light',
    iconUrl: qoderColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.reloadMcp',
  },
  'qwen-code': {
    name: 'Qwen Code',
    avClass: 'hi0-ob-av-light',
    iconUrl: qwenColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  dsh: {
    name: 'DeepSeek Harness',
    avClass: 'hi0-ob-av-light',
    iconUrl: deepseekColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
};

const BUILTIN_AGENT_ID_SET = new Set<string>(BUILTIN_AGENT_IDS);

export function isBuiltinClientId(value: string | null | undefined): value is BuiltinClientId {
  return typeof value === 'string' && BUILTIN_AGENT_ID_SET.has(value);
}
