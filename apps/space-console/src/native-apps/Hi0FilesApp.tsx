import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGroup, motion, useReducedMotion } from 'motion/react';
import { FolderOpen } from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../chat/space-types';
import { SpaceOutputsBoard, type OutputSortMode } from '../components/SpaceOutputsBoard';
import { useI18n } from '../i18n';
import { detectClientHostOs } from '../lib/host-platform';
import { normalizeWorkspaceRel } from './activity-helpers';

export interface Hi0FilesAppProps {
  demoMode?: boolean;
  initialPath?: string;
  recentOutputs?: LiveWorkspaceOutput[];
  onOpenInPreview: (relPath: string, siblings?: LiveWorkspaceOutput[]) => void;
}

export function Hi0FilesApp({
  demoMode = false,
  recentOutputs = [],
  onOpenInPreview,
}: Hi0FilesAppProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const hostOs = detectClientHostOs();

  const [sortMode, setSortMode] = useState<OutputSortMode>('created');
  const [filter, setFilter] = useState('');
  const [optimisticRemoved, setOptimisticRemoved] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  // Sync optimistic removal set whenever fresh server outputs arrive
  useEffect(() => {
    setOptimisticRemoved((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(recentOutputs.map((o) => normalizeWorkspaceRel(o.path)));
      const next = new Set<string>();
      for (const p of prev) {
        if (present.has(p)) next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [recentOutputs]);

  // Keyboard shortcuts: Cmd/Ctrl+F focuses filter, Esc clears filter (only when this window is focused)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const winEl = root.closest('.hi0-window--native');
      if (winEl && winEl.getAttribute('data-focused') === 'false') return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        filterInputRef.current?.focus();
        filterInputRef.current?.select();
        return;
      }
      if (ev.key === 'Escape' && filter) {
        setFilter('');
        if (document.activeElement === filterInputRef.current) {
          filterInputRef.current?.blur();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filter]);

  const visibleOutputs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return recentOutputs.filter((o) => {
      if (o.isDirectory) return false;
      const rel = normalizeWorkspaceRel(o.path);
      if (optimisticRemoved.has(rel)) return false;
      if (!q) return true;
      return (
        (o.title ?? '').toLowerCase().includes(q) ||
        o.name.toLowerCase().includes(q) ||
        (o.ownerDisplayName ?? '').toLowerCase().includes(q)
      );
    });
  }, [filter, optimisticRemoved, recentOutputs]);

  const handleOpenOutput = useCallback(
    (item: LiveWorkspaceOutput, orderedSiblings: LiveWorkspaceOutput[]) => {
      const rel = normalizeWorkspaceRel(item.path);
      onOpenInPreview(rel, orderedSiblings);
    },
    [onOpenInPreview],
  );

  const handleRemoveOutput = useCallback(async (item: LiveWorkspaceOutput) => {
    const rel = normalizeWorkspaceRel(item.path);
    setOptimisticRemoved((prev) => new Set(prev).add(rel));
    try {
      await fetch(`/api/outputs?path=${encodeURIComponent(item.path)}`, {
        method: 'DELETE',
      });
    } catch {
      // Revert optimistic removal on network failure
      setOptimisticRemoved((prev) => {
        const next = new Set(prev);
        next.delete(rel);
        return next;
      });
    }
  }, []);

  const openHostLabel =
    hostOs === 'windows'
      ? t('outputs.host.openExplorer')
      : hostOs === 'linux'
        ? t('outputs.host.openFolder')
        : t('outputs.host.openFinder');

  const sortTabs: ReadonlyArray<{ id: OutputSortMode; label: string }> = [
    { id: 'created', label: t('outputs.sort.created') },
    { id: 'modified', label: t('outputs.sort.modified') },
    { id: 'user', label: t('outputs.sort.user') },
    { id: 'type', label: t('outputs.sort.type') },
  ];

  const springThumb = reducedMotion
    ? { duration: 0 }
    : { type: 'spring' as const, stiffness: 460, damping: 34, mass: 0.72 };

  return (
      <div ref={rootRef} className="hi0-outboard-shell">
        <header className="hi0-outboard-topbar">
          <LayoutGroup id="hi0-outputs-sort-tabs">
            <div
              className="hi0-outboard-sorts"
              role="tablist"
              aria-label={t('outputs.sort.aria')}
            >
              {sortTabs.map((tab) => {
                const active = sortMode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="hi0-outboard-sort-tab"
                    data-active={active}
                    onClick={() => setSortMode(tab.id)}
                  >
                    {active ? (
                      <motion.span
                        layoutId="hi0-outputs-sort-thumb"
                        className="hi0-outboard-sort-tab__thumb"
                        transition={springThumb}
                        aria-hidden="true"
                      />
                    ) : null}
                    <span className="hi0-outboard-sort-tab__label">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </LayoutGroup>

          <div className="hi0-outboard-topbar-right">
            <input
              ref={filterInputRef}
              type="search"
              className="hi0-napp-input"
              style={{ width: 150, height: 28 }}
              aria-label={t('files.filterPlaceholder')}
              placeholder={t('files.filterPlaceholder')}
              value={filter}
              onChange={(ev) => setFilter(ev.target.value)}
            />
            {!demoMode ? (
              <button
                type="button"
                className="hi0-outboard-os-btn"
                title={openHostLabel}
                onClick={() => void openInFinder('')}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>{openHostLabel}</span>
              </button>
            ) : null}
          </div>
        </header>

        <SpaceOutputsBoard
          outputs={visibleOutputs}
          sortMode={sortMode}
          emptyTitle={
            filter.trim() ? t('outputs.empty.noMatch') : t('outputs.empty.declared')
          }
          onOpenOutput={handleOpenOutput}
          onRemoveOutput={(item) => void handleRemoveOutput(item)}
          onOpenHostFileManager={demoMode ? undefined : () => void openInFinder('')}
        />
      </div>
  );
}
