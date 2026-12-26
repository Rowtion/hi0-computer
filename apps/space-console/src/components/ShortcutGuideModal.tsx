import { X } from 'lucide-react';
import { useMemo } from 'react';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { detectClientHostOs, type ClientHostOs } from '../lib/host-platform';
import {
  formatKeyComboTokens,
  KEYBINDING_CATEGORY_LABEL_KEYS,
  KEYBINDING_CATEGORY_ORDER,
  SPACE_KEYBINDINGS,
  type KeybindingCategory,
  type KeybindingEntry,
} from '../lib/keybindings';
import { Button, ChromeButton, OverlayDialog } from '../ui';
import './shortcut-guide.css';

interface ShortcutCatalogListProps {
  hostOs?: ClientHostOs;
  entries?: readonly KeybindingEntry[];
}

export function ShortcutCatalogList({
  hostOs,
  entries = SPACE_KEYBINDINGS,
}: ShortcutCatalogListProps) {
  const { t } = useI18n();
  const os = hostOs ?? detectClientHostOs();

  const groups = useMemo(() => {
    const byCategory = new Map<KeybindingCategory, KeybindingEntry[]>();
    for (const entry of entries) {
      let list = byCategory.get(entry.category);
      if (!list) {
        list = [];
        byCategory.set(entry.category, list);
      }
      list.push(entry);
    }

    return KEYBINDING_CATEGORY_ORDER.map((category) => ({
      category,
      title: t(KEYBINDING_CATEGORY_LABEL_KEYS[category]),
      items: byCategory.get(category) ?? [],
    })).filter((group) => group.items.length > 0);
  }, [entries, t]);

  return (
    <div className="hi0-shortcut-catalog" data-testid="shortcut-catalog">
      {groups.map((group) => (
        <section
          key={group.category}
          className="hi0-shortcut-catalog__group"
          data-shortcut-category={group.category}
        >
          <h3 className="hi0-shortcut-catalog__heading">{group.title}</h3>
          <div className="hi0-shortcut-catalog__list">
            {group.items.map((entry) => {
              const primaryTokens = formatKeyComboTokens(entry.combo, os);
              const secondaryTokens = entry.secondaryCombo
                ? formatKeyComboTokens(entry.secondaryCombo, os)
                : null;
              return (
                <div
                  key={entry.id}
                  className="hi0-shortcut-catalog__row"
                  data-shortcut-id={entry.id}
                >
                  <span className="hi0-shortcut-catalog__label">{t(entry.labelKey)}</span>
                  <span className="hi0-shortcut-catalog__keys">
                    <span className="hi0-shortcut-catalog__combo">
                      {primaryTokens.map((token, idx) => (
                        <kbd
                          key={`${entry.id}-p-${idx}`}
                          className="hi0-shortcut-catalog__kbd"
                        >
                          {token}
                        </kbd>
                      ))}
                    </span>
                    {secondaryTokens ? (
                      <>
                        <span className="hi0-shortcut-catalog__or">{t('shortcutGuide.or')}</span>
                        <span className="hi0-shortcut-catalog__combo">
                          {secondaryTokens.map((token, idx) => (
                            <kbd
                              key={`${entry.id}-s-${idx}`}
                              className="hi0-shortcut-catalog__kbd"
                            >
                              {token}
                            </kbd>
                          ))}
                        </span>
                      </>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

interface ShortcutGuideModalProps {
  open: boolean;
  onClose: () => void;
  hostOs?: ClientHostOs;
  onOpenSettingsShortcuts?: () => void;
}

export function ShortcutGuideModal({
  open,
  onClose,
  hostOs,
  onOpenSettingsShortcuts,
}: ShortcutGuideModalProps) {
  const { t } = useI18n();

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SHORTCUT_GUIDE, onClose);

  return (
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      aria-label={t('shortcutGuide.dialogAria')}
      className="hi0-shortcut-guide-backdrop"
      onPointerDown={(ev) => {
        if (ev.target === ev.currentTarget) {
          onClose();
        }
      }}
      onEscapeKeyDown={(ev) => {
        if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.SHORTCUT_GUIDE)) {
          ev.preventDefault();
        }
      }}
    >
      <div className="hi0-shortcut-guide" data-testid="shortcut-guide-modal">
        <div className="hi0-shortcut-guide__header">
          <div className="hi0-shortcut-guide__heading">
            <h2 className="hi0-shortcut-guide__title">{t('shortcutGuide.title')}</h2>
            <p className="hi0-shortcut-guide__subtitle">{t('shortcutGuide.subtitle')}</p>
          </div>
          <ChromeButton
            className="hi0-shortcut-guide__close"
            aria-label={t('shortcutGuide.closeAria')}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </ChromeButton>
        </div>

        <div className="hi0-shortcut-guide__body">
          <ShortcutCatalogList hostOs={hostOs} />
        </div>

        <div className="hi0-shortcut-guide__footer">
          {onOpenSettingsShortcuts ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onClose();
                onOpenSettingsShortcuts();
              }}
            >
              {t('shortcutGuide.openSettings')}
            </Button>
          ) : (
            <span />
          )}
          <span className="hi0-shortcut-guide__footer-hint">
            <kbd className="hi0-shortcut-catalog__kbd">Esc</kbd>
            <span>{t('commandPalette.footer.close')}</span>
          </span>
        </div>
      </div>
    </OverlayDialog>
  );
}
