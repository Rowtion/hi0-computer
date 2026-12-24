import { memo, useEffect, useMemo, useRef } from 'react';
import { ArrowUpRight, Terminal } from 'lucide-react';
import type { LiveActivityEntry } from '../types/activity';
import { useI18n } from '../i18n';
import { useActivityOutputTail } from '../stores/activity-store';
import { useLiveAnnouncer } from '../ui';
import './stage-live-stream.css';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strip ANSI terminal escape sequences
const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function extractLiveTailLines(
  entry: LiveActivityEntry | null,
  maxLines = 2,
  outputTailOverride?: string,
): string[] {
  if (!entry) return [];
  const raw = (outputTailOverride ?? entry.outputTail ?? '').replace(ANSI_STRIP_RE, '');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length > 0) {
    return lines.slice(-maxLines);
  }
  if (entry.command?.trim()) {
    return [`$ ${entry.command.trim()}`];
  }
  return [];
}

export interface StageLiveStreamStripProps {
  entry: LiveActivityEntry | null;
  visible: boolean;
  onOpenActivity: () => void;
}

export const StageLiveStreamStrip = memo(function StageLiveStreamStrip({
  entry,
  visible,
  onOpenActivity,
}: StageLiveStreamStripProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const lastAnnouncedActionIdRef = useRef<string | null>(null);
  const liveOutputTail = useActivityOutputTail(
    visible ? entry?.actionId : null,
    entry?.outputTail ?? '',
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: omitted render-scope helpers/refs are intentionally excluded from hook dependencies
  const lines = useMemo(
    () => extractLiveTailLines(entry, 2, liveOutputTail),
    [entry?.actionId, liveOutputTail, entry?.command],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on entry actionId, command, and tool fields rather than the entry object reference
  useEffect(() => {
    if (!visible || !entry?.actionId) {
      if (!entry) {
        lastAnnouncedActionIdRef.current = null;
      }
      return;
    }
    if (lastAnnouncedActionIdRef.current === entry.actionId) return;
    lastAnnouncedActionIdRef.current = entry.actionId;
    const toolLabel =
      entry.tool === 'hi0_execute' ? t('mcpTool.hi0_execute') : t('mcpTool.shell_exec');
    const cmd = entry.command?.trim();
    announce(cmd ? `${toolLabel}: ${cmd}` : toolLabel, {
      politeness: 'polite',
      dedupeKey: `live-stream:${entry.actionId}`,
    });
  }, [announce, entry?.actionId, entry?.command, entry?.tool, t, visible]);

  if (!visible || !entry || lines.length === 0) return null;

  return (
    <div className="hi0-live-stream">
      <div className="hi0-live-stream__head">
        <span className="hi0-live-stream__dot" aria-hidden="true" />
        <Terminal size={12.5} strokeWidth={1.9} aria-hidden="true" />
        <span className="hi0-live-stream__title">
          {entry.tool === 'hi0_execute' ? t('mcpTool.hi0_execute') : t('mcpTool.shell_exec')}
        </span>
        <button
          type="button"
          className="hi0-live-stream__expand"
          onClick={onOpenActivity}
          aria-label={t('stream.openFullActivity')}
        >
          <span>{t('stream.openFullActivity')}</span>
          <ArrowUpRight size={12} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>
      <pre className="hi0-live-stream__tail">{lines.join('\n')}</pre>
    </div>
  );
});
