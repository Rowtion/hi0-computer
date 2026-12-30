import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SETTINGS_OPEN_TARGETS } from '@hi0/protocol';
import {
  buildBrowserActionParametersSchema,
  buildCloseWindowParametersSchema,
  buildDesktopInputParametersSchema,
  buildDispatchOrSteerWorkerParametersSchema,
  buildHi0SystemSettingsParametersSchema,
  buildOpenUrlOrAppParametersSchema,
  buildRecallHistoryParametersSchema,
  buildRememberPreferenceParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
  buildUiActParametersSchema,
  buildUiPointerParametersSchema,
  createCoreSharedCapabilities,
  HI0_LIVE_VOICE_CATALOG,
  LIVE_STAGE_TOOLS,
  normalizeHi0SystemControlPatch,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  toGeminiToolParametersSchema,
} from '../src/index.js';

describe('centralized tool schemas', () => {
  it('buildHi0SystemSettingsParametersSchema reconciles drifted properties and derives enums from constants', () => {
    const voiceSchema = buildHi0SystemSettingsParametersSchema();
    const workerSchema = buildHi0SystemSettingsParametersSchema({ additionalProperties: true });

    assert.equal(voiceSchema.type, 'object');
    assert.equal('additionalProperties' in voiceSchema, false);
    assert.equal(workerSchema.additionalProperties, true);

    const voiceProps = voiceSchema.properties as Record<string, Record<string, unknown>>;
    const workerProps = workerSchema.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(voiceProps), Object.keys(workerProps));

    // All four previously drifted parameters must be present in both surfaces
    assert.equal(voiceProps.inspect?.type, 'boolean');
    assert.deepEqual(voiceProps.action?.enum, ['get', 'set']);
    assert.deepEqual(voiceProps.orbDefaultInteraction?.enum, ['voice', 'text']);
    assert.equal(voiceProps.subtitleScale?.type, 'number');

    // Enums and descriptions derived from source-of-truth constants
    const voiceDesc = String(voiceProps.voice?.description ?? '');
    for (const entry of HI0_LIVE_VOICE_CATALOG) {
      assert.ok(voiceDesc.includes(`"${entry.id}"`), `voice description should include ${entry.id}`);
    }
    assert.deepEqual(voiceProps.orbPreset?.enum, [
      ...ORB_PRESET_DEFINITIONS.map((item) => item.preset),
      'custom',
    ]);
    assert.deepEqual(voiceProps.orbSilhouette?.enum, [...ORB_SILHOUETTES]);
    assert.deepEqual(voiceProps.orbEyeStyle?.enum, [...ORB_EYE_STYLES]);
    assert.deepEqual(voiceProps.openSettings?.enum, [...SETTINGS_OPEN_TARGETS]);

    // Verify normalizeHi0SystemControlPatch accepts the reconciled parameters
    const normalized = normalizeHi0SystemControlPatch({
      inspect: true,
      action: 'get',
      orbDefaultInteraction: 'text',
      subtitleScale: 1.25,
    });
    assert.deepEqual(normalized, {
      inspect: true,
      orbDefaultInteraction: 'text',
      subtitles: { scale: 1.25 },
    });
  });

  it('buildSynthesizeIntelligentUiParametersSchema defines all 6 properties and requires goal', () => {
    const schema = buildSynthesizeIntelligentUiParametersSchema();
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, ['goal']);
    assert.equal('additionalProperties' in schema, false);

    const props = schema.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(props), [
      'goal',
      'kind',
      'targetOutputId',
      'title',
      'contextNotes',
      'saveToOutputs',
    ]);
    assert.deepEqual(props.kind?.enum, ['auto', 'dashboard', 'app']);
  });

  it('SharedCapabilityRegistry uses shared schemas for recall_history and remember_preference', () => {
    const registry = createCoreSharedCapabilities({
      recallHistory: () => [],
      rememberPreference: () => ({
        ok: true,
        action: 'remember',
        profilePath: '/tmp/USER_PROFILE.md',
        items: [],
      }),
    });

    const recallSpec = registry.get('recall_history');
    const rememberSpec = registry.get('remember_preference');

    assert.ok(recallSpec);
    assert.ok(rememberSpec);
    assert.equal(recallSpec.exposure, 'both');
    assert.equal(rememberSpec.exposure, 'both');
    assert.deepEqual(
      recallSpec.parameters,
      buildRecallHistoryParametersSchema({ additionalProperties: false }),
    );
    assert.deepEqual(
      rememberSpec.parameters,
      buildRememberPreferenceParametersSchema({ additionalProperties: false }),
    );

    const standaloneRecall = buildRecallHistoryParametersSchema();
    const standaloneRemember = buildRememberPreferenceParametersSchema();
    assert.equal('additionalProperties' in standaloneRecall, false);
    assert.equal('additionalProperties' in standaloneRemember, false);
    assert.deepEqual(standaloneRecall.properties, recallSpec.parameters.properties);
    assert.deepEqual(standaloneRemember.properties, rememberSpec.parameters.properties);
    assert.deepEqual(standaloneRemember.required, rememberSpec.parameters.required);
  });

  it('LIVE_STAGE_TOOLS derives parameter schemas from shared builders with desktop_input.repeat reconciled to 1-80', () => {
    const byName = new Map(LIVE_STAGE_TOOLS.map((tool) => [tool.name, tool]));
    assert.deepEqual(byName.get('open_url_or_app')?.parameters, buildOpenUrlOrAppParametersSchema());
    assert.deepEqual(byName.get('browser_action')?.parameters, buildBrowserActionParametersSchema());
    assert.deepEqual(byName.get('desktop_input')?.parameters, buildDesktopInputParametersSchema());
    assert.deepEqual(byName.get('ui_act')?.parameters, buildUiActParametersSchema());
    assert.deepEqual(byName.get('ui_pointer')?.parameters, buildUiPointerParametersSchema());
    assert.deepEqual(byName.get('close_window')?.parameters, buildCloseWindowParametersSchema());
    assert.deepEqual(
      byName.get('dispatch_or_steer_worker')?.parameters,
      buildDispatchOrSteerWorkerParametersSchema(),
    );

    const desktopProps = buildDesktopInputParametersSchema().properties as Record<
      string,
      Record<string, unknown>
    >;
    assert.match(String(desktopProps.repeat?.description ?? ''), /1–80/);
  });

  it('toGeminiToolParametersSchema projects lowercase schemas to Gemini uppercase casing with explicit restrictions', () => {
    const openUrlSidecar = toGeminiToolParametersSchema(
      buildOpenUrlOrAppParametersSchema({ additionalProperties: false }),
      {
        allowedProperties: ['url', 'query', 'app', 'replaceActive'],
        descriptionOverrides: {
          url: 'Direct canonical HTTPS URL.',
        },
      },
    );
    assert.equal(openUrlSidecar.type, 'OBJECT');
    assert.equal('additionalProperties' in openUrlSidecar, false);
    const openUrlProps = openUrlSidecar.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(openUrlProps), ['url', 'query', 'app', 'replaceActive']);
    assert.equal(openUrlProps.url?.type, 'STRING');
    assert.equal(openUrlProps.url?.description, 'Direct canonical HTTPS URL.');
    assert.equal(openUrlProps.replaceActive?.type, 'BOOLEAN');
    assert.equal('urls' in openUrlProps, false);
    assert.equal('queries' in openUrlProps, false);

    const desktopSidecar = toGeminiToolParametersSchema(buildDesktopInputParametersSchema(), {
      allowedProperties: ['action', 'key', 'keys', 'intervalMs', 'repeat', 'text'],
      enumOverrides: { action: ['key', 'type', 'stop'] },
    });
    assert.equal(desktopSidecar.type, 'OBJECT');
    assert.deepEqual(desktopSidecar.required, ['action']);
    const desktopProps = desktopSidecar.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(desktopProps.action?.enum, ['key', 'type', 'stop']);
    assert.equal(desktopProps.keys?.type, 'ARRAY');
    assert.deepEqual(desktopProps.keys?.items, { type: 'STRING' });
    assert.equal(desktopProps.repeat?.type, 'NUMBER');
    assert.equal('x' in desktopProps, false);
    assert.equal('confirm' in desktopProps, false);

    const dispatchSidecar = toGeminiToolParametersSchema(
      buildDispatchOrSteerWorkerParametersSchema(),
      { enumOverrides: { mode: ['prompt', 'steer'] } },
    );
    assert.deepEqual(dispatchSidecar.required, ['instruction']);
    const dispatchProps = dispatchSidecar.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(dispatchProps.mode?.enum, ['prompt', 'steer']);

    const systemSidecar = toGeminiToolParametersSchema(buildHi0SystemSettingsParametersSchema(), {
      allowedProperties: ['theme', 'voice', 'language', 'wallpaper', 'openSettings'],
      enumOverrides: {
        openSettings: ['open', 'close', 'general', 'appearance', 'voice', 'network', 'about'],
      },
    });
    const systemProps = systemSidecar.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(systemProps), [
      'theme',
      'voice',
      'language',
      'wallpaper',
      'openSettings',
    ]);
    assert.equal(systemProps.theme?.type, 'STRING');
    assert.deepEqual(systemProps.openSettings?.enum, [
      'open',
      'close',
      'general',
      'appearance',
      'voice',
      'network',
      'about',
    ]);
  });
});
