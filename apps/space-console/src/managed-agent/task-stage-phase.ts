import type { ManagedStreamingTurnState, ManagedTurnHeartbeat } from './types';

export function resolveLiveTaskPhaseLabel(
  streaming: ManagedStreamingTurnState | null,
  heartbeat: ManagedTurnHeartbeat | null,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const activeTool = streaming?.tools
    ? [...streaming.tools].reverse().find((tr) => tr.status === 'running')
    : null;
  const toolName = (activeTool?.toolName || heartbeat?.activeToolName || '').toLowerCase();

  if (toolName === 'hi0_artifact_publish') {
    return t('taskStage.phasePublishingArtifact');
  }
  if (toolName === 'hi0_artifact_check') {
    return t('taskStage.phaseVerifyingArtifact');
  }
  if (toolName === 'hi0_execute') {
    return t('taskStage.phaseExecutingScript');
  }
  if (toolName.includes('browser') || toolName.includes('web') || toolName.includes('search')) {
    return t('taskStage.phaseBrowsing');
  }
  if (toolName) {
    return t('taskStage.phaseRunningTool', { tool: toolName });
  }
  if (heartbeat?.detail?.trim()) {
    return heartbeat.detail.trim();
  }
  if (streaming?.text?.trim()) {
    return t('taskStage.phaseWritingReply');
  }
  if (streaming?.thought?.trim() || heartbeat?.phase === 'thinking') {
    return t('taskStage.phaseDesigning');
  }
  return t('taskStage.phaseStarting');
}
