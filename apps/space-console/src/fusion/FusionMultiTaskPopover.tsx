import type { FusionCorner } from '@hi0/protocol';
import { MessageSquare, Square, X } from 'lucide-react';
import { useEffect } from 'react';
import { useI18n } from '../i18n';
import type { ManagedSessionSummary } from '../managed-agent/types';
import { Button, IconButton } from '../ui';
import { useAnimatedPresence } from './fusion-orb-helpers';

interface FusionMultiTaskPopoverProps {
  open: boolean;
  corner: FusionCorner;
  sessions: readonly ManagedSessionSummary[];
  onViewInChat: (sessionId: string) => void;
  onCancelSession: (sessionId: string) => void;
  onClose: () => void;
}

/**
 * Compact frosted concurrency popover toggled from the Dynamic Island task label.
 * Lists active running sessions so users can jump straight to Chat or cancel individual
 * background runs without leaving their current desktop space.
 */
export function FusionMultiTaskPopover({
  open,
  corner,
  sessions,
  onViewInChat,
  onCancelSession,
  onClose,
}: FusionMultiTaskPopoverProps) {
  const { t } = useI18n();
  const visible = open && sessions.length > 0;
  const { rendered, exiting } = useAnimatedPresence(visible, 180);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, visible]);

  if (!rendered) return null;

  const orientation = corner.startsWith('top-') ? 'top' : 'bottom';

  return (
    <section
      className="hi0-fusion-tasks-popover"
      aria-label={t('fusion.tasks.popoverTitle', { count: String(sessions.length) })}
      data-orientation={orientation}
      data-exiting={exiting ? 'true' : 'false'}
      data-testid="fusion-multi-task-popover"
    >
      <header className="hi0-fusion-tasks-popover__head">
        <span className="hi0-fusion-tasks-popover__title">
          {t('fusion.tasks.popoverTitle', { count: String(sessions.length) })}
        </span>
        <IconButton
          size="sm"
          variant="ghost"
          aria-label={t('fusion.tasks.closePopover')}
          title={t('fusion.tasks.closePopover')}
          onClick={onClose}
        >
          <X size={12} aria-hidden="true" />
        </IconButton>
      </header>

      <ul className="hi0-fusion-tasks-popover__list">
        {sessions.map((session, idx) => {
          const title = session.title || session.id;
          return (
            <li key={session.id} className="hi0-fusion-tasks-popover__row">
              <span
                className="hi0-fusion-tasks-popover__dot"
                data-seg={String((idx % 3) + 1)}
                aria-hidden="true"
              />
              <span className="hi0-fusion-tasks-popover__name" title={title}>
                {title}
              </span>
              <span className="hi0-fusion-tasks-popover__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onViewInChat(session.id)}
                >
                  <MessageSquare size={11} aria-hidden="true" />
                  <span>{t('fusion.tasks.viewInChat')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onCancelSession(session.id)}
                >
                  <Square size={10} aria-hidden="true" />
                  <span>{t('fusion.tasks.cancelTask')}</span>
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
