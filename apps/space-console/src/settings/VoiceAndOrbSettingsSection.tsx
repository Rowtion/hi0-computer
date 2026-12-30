import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, AlertCircle, Check, FlaskConical, Info, MessageSquareText } from 'lucide-react';
import { Button, RadioGroup, Switch, useLiveAnnouncer } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import {
  CLIENT_LIVE_VOICE_IDS,
  patchLiveSubtitleStyle,
  setPreferredLiveVoice,
  useLiveSubtitleStyle,
  usePreferredLiveVoice,
  type Hi0ClientVoiceId,
} from '../managed-agent/live-subtitle-style';
import {
  requestLiveVoiceReconnect,
  resolvePreferredLiveVoiceModel,
  useExperimentalDuplexEnabled,
  useLiveVoiceSessionState,
  writePersistedExperimentalDuplexEnabled,
} from '../managed-agent/live-voice-preferences';
import {
  useDevTelemetryEnabled,
  writePersistedDevTelemetryEnabled,
} from '../managed-agent/human-input-coordinator';
import {
  getViewportSize,
  resolveRailForMagneticAnchor,
  resolveSafeRailPoint,
  SPIRIT_ORB_ANCHOR_LABEL_KEYS,
  SPIRIT_ORB_MAGNETIC_ANCHORS,
  usePersistedOrbRail,
  writePersistedRail,
  type SpiritOrbAnchor,
} from '../managed-agent/spirit-orb-geometry';

async function persistLiveVoicePreferences(
  liveVoice: Record<string, unknown>,
): Promise<boolean> {
  try {
    const res = await hubFetch('/api/system/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ liveVoice }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const VOICE_LABEL_KEYS: Record<Hi0ClientVoiceId, MessageKey> = {
  Zephyr: 'settings.appearance.voice.Zephyr',
  Aoede: 'settings.appearance.voice.Aoede',
  Kore: 'settings.appearance.voice.Kore',
  Leda: 'settings.appearance.voice.Leda',
  Puck: 'settings.appearance.voice.Puck',
  Charon: 'settings.appearance.voice.Charon',
  Orus: 'settings.appearance.voice.Orus',
  Fenrir: 'settings.appearance.voice.Fenrir',
};

interface VoiceAndOrbSettingsSectionProps {
  theme?: 'light' | 'dark';
}

export function VoiceAndOrbSettingsSection(_props: VoiceAndOrbSettingsSectionProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const preferredVoice = usePreferredLiveVoice();
  const subtitleStyle = useLiveSubtitleStyle();
  const experimentalDuplex = useExperimentalDuplexEnabled();
  const preferredModel = resolvePreferredLiveVoiceModel(experimentalDuplex);
  const liveSession = useLiveVoiceSessionState();
  const devTelemetry = useDevTelemetryEnabled();
  const orbRail = usePersistedOrbRail();
  const currentOrbAnchor = resolveSafeRailPoint(orbRail, getViewportSize(), {
    topIslandVisible: false,
  }).anchor;

  const [saveErrorScope, setSaveErrorScope] = useState<'general' | 'model' | null>(null);
  const [retryingSave, setRetryingSave] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const pendingSavePatchRef = useRef<Record<string, unknown> | null>(null);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const savePreferences = useCallback(
    async (patch: Record<string, unknown>, scope: 'general' | 'model') => {
      const mergedPatch = { ...(pendingSavePatchRef.current ?? {}), ...patch };
      pendingSavePatchRef.current = mergedPatch;
      const seq = ++saveSeqRef.current;
      const ok = await persistLiveVoicePreferences(mergedPatch);
      if (!mountedRef.current || saveSeqRef.current !== seq) return;
      if (ok) {
        pendingSavePatchRef.current = null;
        setSaveErrorScope(null);
      } else {
        setSaveErrorScope(scope);
      }
    },
    [],
  );

  const handleRetrySave = useCallback(async () => {
    const patch = pendingSavePatchRef.current;
    if (!patch || retryingSave) return;
    setRetryingSave(true);
    const seq = ++saveSeqRef.current;
    const ok = await persistLiveVoicePreferences(patch);
    if (!mountedRef.current || saveSeqRef.current !== seq) return;
    setRetryingSave(false);
    if (ok) {
      pendingSavePatchRef.current = null;
      setSaveErrorScope(null);
    }
  }, [retryingSave]);

  const hasEngineMismatch =
    liveSession.active &&
    Boolean(liveSession.activeModel) &&
    liveSession.activeModel !== preferredModel;

  const handleReconnect = useCallback(async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await requestLiveVoiceReconnect(preferredModel);
    } finally {
      if (mountedRef.current) {
        setReconnecting(false);
      }
    }
  }, [preferredModel, reconnecting]);

  const renderSaveErrorNotice = () => (
    <div
      className="hi0-macset__voice-notice hi0-macset__voice-notice--error"
      data-notice="voice-prefs-save-error"
      role="alert"
    >
      <div className="hi0-macset__voice-notice-copy">
        <AlertCircle
          size={16}
          className="hi0-macset__voice-notice-icon"
          aria-hidden="true"
        />
        <p className="hi0-macset__voice-notice-text">{t('settings.voice.saveError')}</p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="hi0-macset__voice-notice-cta"
        loading={retryingSave}
        disabled={retryingSave}
        data-action="retry-save-voice-prefs"
        onClick={() => void handleRetrySave()}
      >
        {t('settings.voice.retrySave')}
      </Button>
    </div>
  );

  return (
    <div className="hi0-macset__stack" data-section="voice-orb">
      {saveErrorScope === 'general' ? renderSaveErrorNotice() : null}

      {/* 1. Voice Persona */}
      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.voice.sectionVoice')}</h3>
        <div className="hi0-macset__group">
          <RadioGroup.Root
            className="hi0-macset__voice-grid"
            aria-label={t('settings.appearance.voiceLabel')}
            value={preferredVoice}
            onValueChange={(next) => {
              const applied = setPreferredLiveVoice(next);
              void savePreferences({ voice: applied }, 'general');
            }}
          >
            {CLIENT_LIVE_VOICE_IDS.map((voiceId) => {
              const selected = preferredVoice === voiceId;
              const fullLabel = t(VOICE_LABEL_KEYS[voiceId]);
              const [name, tone = ''] = fullLabel.split(' · ');
              return (
                <RadioGroup.Item
                  key={voiceId}
                  value={voiceId}
                  className="hi0-macset__voice-card"
                  data-selected={selected}
                  data-voice-id={voiceId}
                >
                  <span className="hi0-macset__voice-card-copy">
                    <span className="hi0-macset__voice-card-name">{name}</span>
                    {tone ? <span className="hi0-macset__voice-card-tone">{tone}</span> : null}
                  </span>
                  {selected ? (
                    <span className="hi0-macset__voice-card-check" aria-hidden="true">
                      <Check size={12} strokeWidth={2.5} />
                    </span>
                  ) : null}
                </RadioGroup.Item>
              );
            })}
          </RadioGroup.Root>
        </div>
      </section>

      {/* 2. Spirit Orb Dock Position */}
      <section className="hi0-macset__section" data-section="spirit-orb-position">
        <h3 className="hi0-macset__section-label">{t('managed.orb.positionSectionTitle')}</h3>
        <div className="hi0-macset__group">
          <p className="hi0-macset__orb-position-hint">{t('managed.orb.positionHint')}</p>
          <RadioGroup.Root
            className="hi0-macset__orb-position-grid"
            aria-label={t('managed.orb.movePositionAria')}
            value={currentOrbAnchor}
            onValueChange={(next) => {
              if (!(SPIRIT_ORB_MAGNETIC_ANCHORS as readonly string[]).includes(next)) {
                return;
              }
              const nextAnchor = next as SpiritOrbAnchor;
              const target = resolveRailForMagneticAnchor(nextAnchor, getViewportSize(), {
                topIslandVisible: false,
              });
              writePersistedRail(target.rail, nextAnchor);
              announce(
                t('managed.orb.positionMovedAnnouncement', {
                  position: t(SPIRIT_ORB_ANCHOR_LABEL_KEYS[nextAnchor]),
                }),
                {
                  politeness: 'polite',
                  dedupeKey: `spirit-orb:anchor:${nextAnchor}`,
                },
              );
            }}
          >
            {SPIRIT_ORB_MAGNETIC_ANCHORS.map((anchor) => {
              const selected = currentOrbAnchor === anchor;
              return (
                <RadioGroup.Item
                  key={anchor}
                  value={anchor}
                  className="hi0-macset__voice-card"
                  data-selected={selected}
                  data-orb-anchor={anchor}
                >
                  <span className="hi0-macset__voice-card-copy">
                    <span className="hi0-macset__voice-card-name">
                      {t(SPIRIT_ORB_ANCHOR_LABEL_KEYS[anchor])}
                    </span>
                  </span>
                  {selected ? (
                    <span className="hi0-macset__voice-card-check" aria-hidden="true">
                      <Check size={12} strokeWidth={2.5} />
                    </span>
                  ) : null}
                </RadioGroup.Item>
              );
            })}
          </RadioGroup.Root>
        </div>
      </section>

      {/* 3. Live Subtitles (Minimalist M3 Toggle Row) */}
      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.voice.sectionSubtitles')}</h3>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row" data-setting-row="subtitles-visible">
            <div className="hi0-macset__row-left">
              <span className="hi0-macset__row-icon" aria-hidden="true">
                <MessageSquareText size={17} strokeWidth={1.9} />
              </span>
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.appearance.subtitlesVisible')}
                </span>
                <span className="hi0-macset__row-sub">
                  {t('settings.voice.subtitlesVisibleDesc')}
                </span>
              </div>
            </div>
            <div className="hi0-macset__row-right">
              <Switch
                aria-label={t('settings.appearance.subtitlesVisible')}
                checked={subtitleStyle.visible}
                onCheckedChange={(visible) => {
                  const applied = patchLiveSubtitleStyle({ visible });
                  void savePreferences({ subtitles: applied }, 'general');
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 3. Developer / Experimental (collapsed native disclosure; default-on full-duplex engine with gemini-live-1 fallback) */}
      <section className="hi0-macset__section">
        <details className="hi0-macset__details" data-section="voice-developer-experimental">
          <summary className="hi0-macset__section-label" style={{ cursor: 'pointer' }}>
            {t('settings.voice.sectionDeveloper')}
          </summary>
          <div className="hi0-macset__group" style={{ marginTop: '8px' }}>
            <div className="hi0-macset__row" data-setting-row="experimental-duplex-engine">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <FlaskConical size={17} strokeWidth={1.9} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.voice.experimentalDuplexTitle')}
                  </span>
                  <span className="hi0-macset__row-sub">
                    {t('settings.voice.experimentalDuplexDesc')}
                  </span>
                </div>
              </div>
              <div className="hi0-macset__row-right">
                <Switch
                  aria-label={t('settings.voice.experimentalDuplexTitle')}
                  checked={experimentalDuplex}
                  onCheckedChange={(enabled) => {
                    const applied = writePersistedExperimentalDuplexEnabled(enabled);
                    void savePreferences(
                      {
                        model: applied ? 'gemini-live-duplex-1' : 'gemini-live-1',
                      },
                      'model',
                    );
                  }}
                />
              </div>
            </div>
            {hasEngineMismatch ? (
              <div
                className="hi0-macset__voice-notice hi0-macset__voice-notice--reconnect"
                data-notice="voice-engine-reconnect"
                role="status"
              >
                <div className="hi0-macset__voice-notice-copy">
                  <Info
                    size={16}
                    className="hi0-macset__voice-notice-icon"
                    aria-hidden="true"
                  />
                  <p className="hi0-macset__voice-notice-text">
                    {t('settings.voice.engineReconnectNotice', {
                      model: liveSession.activeModel ?? '',
                    })}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  className="hi0-macset__voice-notice-cta"
                  loading={reconnecting}
                  disabled={reconnecting || !liveSession.canReconnect}
                  data-action="reconnect-live-voice"
                  onClick={() => void handleReconnect()}
                >
                  {reconnecting
                    ? t('settings.voice.reconnecting')
                    : t('settings.voice.reconnectToApply')}
                </Button>
              </div>
            ) : null}
            {saveErrorScope === 'model' ? renderSaveErrorNotice() : null}
            <div className="hi0-macset__row" data-setting-row="developer-telemetry">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Activity size={17} strokeWidth={1.9} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.voice.devTelemetryTitle')}
                  </span>
                  <span className="hi0-macset__row-sub">
                    {t('settings.voice.devTelemetryDesc')}
                  </span>
                </div>
              </div>
              <div className="hi0-macset__row-right">
                <Switch
                  aria-label={t('settings.voice.devTelemetryTitle')}
                  checked={devTelemetry}
                  onCheckedChange={(enabled) => {
                    writePersistedDevTelemetryEnabled(enabled);
                  }}
                />
              </div>
            </div>
          </div>
        </details>
      </section>
    </div>
  );
}
