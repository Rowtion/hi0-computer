import { Check, Copy, KeyRound, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { Alert, Badge, Button, Input, PasswordField, Tooltip } from '../ui';

interface EgressViolationDto {
  id: string;
  timestamp: number;
  method: string;
  host: string;
  port: number;
  reason: string;
  detail: string;
}

interface CredentialBindingDto {
  id: string;
  envVar: string;
  sentinel: string;
  allowedHosts: string[];
  allowedMethods: string[];
  updatedAt: number;
}

export interface CredentialBindingsSectionProps {
  active: boolean;
  demoMode?: boolean;
  onQuickAllowDomain?: (host: string) => Promise<void> | void;
}

export function CredentialBindingsSection({
  active,
  demoMode = false,
  onQuickAllowDomain,
}: CredentialBindingsSectionProps) {
  const { t, tDynamic } = useI18n();
  const [violations, setViolations] = useState<EgressViolationDto[]>([]);
  const [bindings, setBindings] = useState<CredentialBindingDto[]>([]);
  const [envVar, setEnvVar] = useState('');
  const [hostsDraft, setHostsDraft] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [vRes, bRes] = await Promise.all([
        fetch('/api/system/egress/violations?limit=10'),
        fetch('/api/credentials/bindings'),
      ]);
      if (vRes.ok) {
        const vj = (await vRes.json()) as { ok?: boolean; violations?: EgressViolationDto[] };
        if (vj.ok && Array.isArray(vj.violations)) {
          setViolations(vj.violations);
        }
      }
      if (bRes.ok) {
        const bj = (await bRes.json()) as { ok?: boolean; bindings?: CredentialBindingDto[] };
        if (bj.ok && Array.isArray(bj.bindings)) {
          setBindings(bj.bindings);
        }
      }
    } catch {
      // Transient fetch error
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadData();
    const timer = window.setInterval(() => {
      void loadData();
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [active, loadData]);

  const handleClearViolations = async () => {
    if (demoMode) return;
    await fetch('/api/system/egress/violations', { method: 'DELETE' }).catch(() => null);
    setViolations([]);
  };

  const handleAddBinding = async () => {
    if (demoMode || saving) return;
    const cleanEnv = envVar.trim().toUpperCase();
    const hosts = hostsDraft
      .split(/[\s,;]+/)
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    const val = secretValue.trim();
    if (!cleanEnv || hosts.length === 0 || !val) {
      setErrorMsg(t('settings.credentials.validationError'));
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/credentials/bindings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: cleanEnv.toLowerCase(),
          envVar: cleanEnv,
          realValue: val,
          allowedHosts: hosts,
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error || t('settings.credentials.saveFailed'));
        return;
      }
      setEnvVar('');
      setHostsDraft('');
      setSecretValue('');
      await loadData();
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBinding = async (id: string) => {
    if (demoMode || saving) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await fetch(`/api/credentials/bindings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await loadData();
    } finally {
      setSaving(false);
    }
  };

  const handleCopySentinel = async (binding: CredentialBindingDto) => {
    try {
      await navigator.clipboard.writeText(binding.sentinel);
      setCopiedId(binding.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === binding.id ? null : cur));
      }, 1_500);
    } catch {
      // Ignore clipboard failure
    }
  };

  // Deduplicate blocked domains by host for clean 1-click allow UI
  const uniqueBlockedHosts = Array.from(
    new Map(violations.map((v) => [v.host, v])).values(),
  ).slice(0, 8);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {uniqueBlockedHosts.length > 0 ? (
        <div>
          <div
            className="hi0-macset__section-label"
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ShieldAlert size={13} aria-hidden="true" />
              <span>{t('settings.network.blockedDomains')}</span>
            </span>
            {!demoMode ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleClearViolations()}
              >
                {t('settings.network.clearViolations')}
              </Button>
            ) : null}
          </div>
          <div className="hi0-macset__group">
            {uniqueBlockedHosts.map((v) => (
              <div key={v.id} className="hi0-macset__row" style={{ alignItems: 'center', gap: 8 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                  <span className="hi0-macset__row-title hi0-macset__mono">{v.host}</span>
                  <span className="hi0-macset__row-sub">
                    {tDynamic(`settings.network.reason.${v.reason}`, v.reason)}
                  </span>
                </div>
                {v.reason === 'domain_not_allowlisted' && onQuickAllowDomain && !demoMode ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      void Promise.resolve(onQuickAllowDomain(v.host)).then(() => loadData());
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>{t('settings.network.addDomain')}</span>
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div>
        <div
          className="hi0-macset__section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <KeyRound size={13} aria-hidden="true" />
            <span>{t('settings.credentials.section')}</span>
          </span>
          {bindings.length > 0 ? (
            <Badge size="sm" tone="neutral">
              {bindings.length}
            </Badge>
          ) : null}
        </div>

        <div className="hi0-macset__group">
          {bindings.map((b) => (
            <div key={b.id} className="hi0-macset__row" style={{ alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                <span className="hi0-macset__row-title hi0-macset__mono">{b.envVar}</span>
                <span className="hi0-macset__row-sub hi0-macset__mono">
                  {b.allowedHosts.join(', ')}
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <Tooltip content={t('settings.credentials.copySentinel')}>
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={t('settings.credentials.copySentinel')}
                    onClick={() => void handleCopySentinel(b)}
                  >
                    {copiedId === b.id ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Copy size={12} aria-hidden="true" />
                    )}
                  </Button>
                </Tooltip>
                {!demoMode ? (
                  <Tooltip content={t('settings.credentials.revoke')}>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      aria-label={t('settings.credentials.revoke')}
                      onClick={() => void handleDeleteBinding(b.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </Button>
                  </Tooltip>
                ) : null}
              </div>
            </div>
          ))}

          {!demoMode ? (
            <div className="hi0-macset__row hi0-macset__row--col" style={{ gap: 10 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(130px, 1fr) minmax(180px, 2fr)', gap: 8, width: '100%' }}>
                <Input
                  label={t('settings.credentials.envVarLabel')}
                  className="hi0-macset__mono"
                  value={envVar}
                  disabled={saving}
                  placeholder={t('settings.credentials.envVarPlaceholder')}
                  onChange={(ev) => setEnvVar(ev.currentTarget.value)}
                />
                <Input
                  label={t('settings.credentials.hostsLabel')}
                  className="hi0-macset__mono"
                  value={hostsDraft}
                  disabled={saving}
                  placeholder={t('settings.credentials.hostsPlaceholder')}
                  onChange={(ev) => setHostsDraft(ev.currentTarget.value)}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <PasswordField
                    label={t('settings.credentials.secretLabel')}
                    className="hi0-macset__mono"
                    value={secretValue}
                    disabled={saving}
                    autoComplete="off"
                    placeholder={t('settings.credentials.secretPlaceholder')}
                    messages={{
                      showPassword: t('settings.agent.showKey'),
                      hidePassword: t('settings.agent.hideKey'),
                    }}
                    onChange={(ev) => setSecretValue(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter') {
                        ev.preventDefault();
                        void handleAddBinding();
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  loading={saving}
                  disabled={!envVar.trim() || !hostsDraft.trim() || !secretValue.trim()}
                  onClick={() => void handleAddBinding()}
                >
                  {t('settings.credentials.add')}
                </Button>
              </div>
            </div>
          ) : null}

          {errorMsg ? (
            <div className="hi0-macset__row">
              <Alert tone="danger" title={errorMsg} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
