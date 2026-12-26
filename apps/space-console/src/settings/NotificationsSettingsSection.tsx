import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  normalizeDesktopNotificationPreferences,
  type DesktopNotificationCategory,
  type DesktopNotificationPreferences,
} from '@hi0/protocol';
import { Switch } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';

interface NotificationsSettingsSectionProps {
  active: boolean;
}

const CATEGORY_ROWS: Array<{
  key: DesktopNotificationCategory;
  titleKey: MessageKey;
  descKey: MessageKey;
}> = [
  {
    key: 'completions',
    titleKey: 'settings.notifications.completions',
    descKey: 'settings.notifications.completionsDesc',
  },
  {
    key: 'errors',
    titleKey: 'settings.notifications.errors',
    descKey: 'settings.notifications.errorsDesc',
  },
  {
    key: 'budgetStops',
    titleKey: 'settings.notifications.budgetStops',
    descKey: 'settings.notifications.budgetStopsDesc',
  },
  {
    key: 'approvals',
    titleKey: 'settings.notifications.approvals',
    descKey: 'settings.notifications.approvalsDesc',
  },
];

export function NotificationsSettingsSection({ active }: NotificationsSettingsSectionProps) {
  const { t } = useI18n();
  const [prefs, setPrefs] = useState<DesktopNotificationPreferences>(() => ({
    ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  }));
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPreferences = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await hubFetch('/api/notifications/preferences');
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        preferences?: Partial<DesktopNotificationPreferences>;
        notifications?: Partial<DesktopNotificationPreferences>;
      } | null;
      const incoming = data?.preferences ?? data?.notifications;
      if (data?.ok && incoming) {
        setPrefs(normalizeDesktopNotificationPreferences(incoming));
      }
    } catch {
      // Non-fatal: keep defaults when hub is temporarily unreachable.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadPreferences();
  }, [active, loadPreferences]);

  const updatePreferences = useCallback(
    async (patch: Partial<DesktopNotificationPreferences>) => {
      const previous = prefs;
      const next: DesktopNotificationPreferences = { ...prefs, ...patch };
      setPrefs(next);
      setSaving(true);
      setError(null);
      try {
        const res = await hubFetch('/api/notifications/preferences', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          preferences?: Partial<DesktopNotificationPreferences>;
          notifications?: Partial<DesktopNotificationPreferences>;
          error?: string;
        } | null;
        const incoming = data?.preferences ?? data?.notifications;
        if (!res.ok || !data?.ok || !incoming) {
          setPrefs(previous);
          setError(data?.error ?? t('settings.notifications.saveError'));
          return;
        }
        setPrefs(normalizeDesktopNotificationPreferences(incoming));
      } catch {
        setPrefs(previous);
        setError(t('settings.notifications.saveError'));
      } finally {
        setSaving(false);
      }
    },
    [prefs, t],
  );

  return (
    <section className="hi0-macset__section" data-section="general-notifications">
      <h4 className="hi0-macset__section-title">{t('settings.notifications.sectionTitle')}</h4>
      <div className="hi0-macset__group">
        <div className="hi0-macset__row">
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title">{t('settings.notifications.enabled')}</span>
            <span className="hi0-macset__row-sub">{t('settings.notifications.enabledDesc')}</span>
          </div>
          <div className="hi0-macset__row-right">
            <Switch
              data-control="desktop-notifications-master"
              aria-label={t('settings.notifications.enabled')}
              checked={prefs.enabled}
              disabled={loading || saving}
              onCheckedChange={(enabled) => void updatePreferences({ enabled })}
            />
          </div>
        </div>

        {CATEGORY_ROWS.map((row) => (
          <div className="hi0-macset__row" key={row.key}>
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">{t(row.titleKey)}</span>
              <span className="hi0-macset__row-sub">{t(row.descKey)}</span>
            </div>
            <div className="hi0-macset__row-right">
              <Switch
                data-control={`desktop-notifications-${row.key}`}
                aria-label={t(row.titleKey)}
                checked={prefs[row.key]}
                disabled={loading || saving || !prefs.enabled}
                onCheckedChange={(checked) => void updatePreferences({ [row.key]: checked })}
              />
            </div>
          </div>
        ))}
      </div>
      {error ? (
        <div className="hi0-macset__error" role="alert">
          {error}
        </div>
      ) : null}
    </section>
  );
}
