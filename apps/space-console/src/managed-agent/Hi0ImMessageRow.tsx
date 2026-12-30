import { memo, useCallback } from 'react';
import { ArrowUpRight, Image as ImageIcon, Layers } from 'lucide-react';
import { useI18n } from '../i18n';
import { ChromeButton } from '../ui';
import { ManagedMarkdown } from './ManagedMarkdown';
import type { ManagedMessage } from './types';

const INTRA_CJK_WS_RE =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;
const CJK_BEFORE_PUNCT_WS_RE =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+([，。！？、：；,.!?;:])/g;
const CJK_AFTER_PUNCT_WS_RE =
  /([，。！？、：；])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;

/**
 * Strips spurious intra-CJK WordPiece spaces emitted by live voice ASR/TTS transcripts
 * (`"全力以 最快速度 冲刺"` -> `"全力以最快速度冲刺"`) while preserving English/numeric spacing
 * and leaving user-typed `text` messages untouched.
 */
export function formatImDisplayMessageText(
  raw: string,
  channel?: 'voice' | 'text',
): string {
  const trimmed = raw.trim();
  if (!trimmed || channel !== 'voice') return trimmed;
  return trimmed
    .replace(INTRA_CJK_WS_RE, '$1')
    .replace(CJK_BEFORE_PUNCT_WS_RE, '$1$2')
    .replace(CJK_AFTER_PUNCT_WS_RE, '$1');
}

export interface Hi0ImLinkedArtifactInfo {
  sessionId: string;
  artifactId: string;
  title: string;
  previewUrl?: string | null;
  thumbUrl?: string | null;
}

function formatImTimeDivider(ts: number, locale: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;

  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return locale === 'en' ? `Today ${timeStr}` : `今天 ${timeStr}`;
  }
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYesterday) {
    return locale === 'en' ? `Yesterday ${timeStr}` : `昨天 ${timeStr}`;
  }
  return locale === 'en'
    ? `${d.getMonth() + 1}/${d.getDate()} ${timeStr}`
    : `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;
}

export interface Hi0ImMessageRowProps {
  msg: ManagedMessage;
  showTimeDivider: boolean;
  linkedArtifact: Hi0ImLinkedArtifactInfo | null;
  onOpenArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
}

export const Hi0ImMessageRow = memo(function Hi0ImMessageRow({
  msg,
  showTimeDivider,
  linkedArtifact,
  onOpenArtifact,
}: Hi0ImMessageRowProps) {
  const { t, locale } = useI18n();

  const handleOpenArtifact = useCallback(() => {
    if (!linkedArtifact) return;
    onOpenArtifact?.(linkedArtifact.artifactId, {
      title: linkedArtifact.title,
      previewUrl: linkedArtifact.previewUrl ?? null,
    });
  }, [linkedArtifact, onOpenArtifact]);

  const timeDividerText = showTimeDivider ? formatImTimeDivider(msg.createdAt, locale) : '';
  const displayText = formatImDisplayMessageText(msg.text, msg.channel);

  return (
    <div className="hi0-im__turn">
      {showTimeDivider ? (
        <div className="hi0-im__time-divider" aria-hidden="true">
          <span>{timeDividerText}</span>
        </div>
      ) : null}

      {msg.role === 'user' ? (() => {
        const imageCount =
          typeof msg.imageCount === 'number' && msg.imageCount > 0 ? msg.imageCount : 0;
        return (
          <div className="hi0-im__row hi0-im__row--user">
            <div className="hi0-im__bubble-user">
              {imageCount > 0 ? (
                <div className="hi0-im__attachments-grid">
                  <span className="hi0-im__img-badge">
                    <ImageIcon size={13} strokeWidth={2} aria-hidden="true" />
                    <span>
                      {imageCount === 1
                        ? t('companionDrawer.imageBadgeOne' as never)
                        : t('companionDrawer.imageBadgeMany' as never, {
                            count: imageCount,
                          })}
                    </span>
                  </span>
                </div>
              ) : null}
              {displayText ? <p className="hi0-im__user-text">{displayText}</p> : null}
            </div>
          </div>
        );
      })() : (
        <div className="hi0-im__row hi0-im__row--assistant">
          <div className="hi0-im__prose">
            <ManagedMarkdown text={displayText} />
          </div>
          {linkedArtifact ? (
            <ChromeButton
              className="hi0-im__artifact-card"
              aria-label={t('artifactsLibrary.openDesktopAria' as never, {
                title: linkedArtifact.title,
              })}
              onClick={handleOpenArtifact}
            >
              <div className="hi0-im__artifact-thumb">
                {linkedArtifact.thumbUrl ? (
                  <img
                    src={linkedArtifact.thumbUrl}
                    alt={linkedArtifact.title}
                    loading="lazy"
                  />
                ) : (
                  <span className="hi0-im__artifact-fallback" aria-hidden="true">
                    <Layers size={18} strokeWidth={1.6} />
                  </span>
                )}
              </div>
              <div className="hi0-im__artifact-foot">
                <span className="hi0-im__artifact-title">{linkedArtifact.title}</span>
                <ArrowUpRight size={14} strokeWidth={2} aria-hidden="true" />
              </div>
            </ChromeButton>
          ) : null}
        </div>
      )}
    </div>
  );
});
