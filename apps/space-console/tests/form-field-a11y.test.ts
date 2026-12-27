import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');
const HAN_CHAR_RE = /[\u4e00-\u9fff]/;

test('Arc Input, Textarea, and PasswordField wire description and error to aria-invalid, aria-describedby, visible label, and role="alert"', async () => {
  const ui = await import('../src/ui');

  const inputHtml = renderToStaticMarkup(
    React.createElement(ui.Input, {
      id: 'cron-field',
      label: 'Cron expression (5 fields)',
      description: '5 fields: minute hour day-of-month month day-of-week',
      error: 'Please enter a valid 5-field cron expression.',
      required: true,
      value: '',
      onChange: () => undefined,
    }),
  );
  assert.match(inputHtml, /<label[^>]*for="cron-field"[^>]*>Cron expression \(5 fields\)<\/label>/);
  assert.match(inputHtml, /<input[^>]*id="cron-field"[^>]*>/);
  assert.match(inputHtml, /<input[^>]*required=""[^>]*>/);
  assert.match(inputHtml, /aria-invalid="true"/);
  assert.match(inputHtml, /aria-describedby="cron-field-description cron-field-error"/);
  assert.match(inputHtml, /id="cron-field-description"/);
  assert.match(inputHtml, /id="cron-field-error"[^>]*role="alert"/);

  const textareaHtml = renderToStaticMarkup(
    React.createElement(ui.Textarea, {
      id: 'prompt-field',
      label: 'Task prompt',
      error: 'Please enter a task prompt.',
      required: true,
      value: '',
      onChange: () => undefined,
    }),
  );
  assert.match(textareaHtml, /<label[^>]*for="prompt-field"[^>]*>Task prompt<\/label>/);
  assert.match(textareaHtml, /<textarea[^>]*id="prompt-field"[^>]*required=""/);
  assert.match(textareaHtml, /aria-invalid="true"/);
  assert.match(textareaHtml, /aria-describedby="prompt-field-error"/);
  assert.match(textareaHtml, /<span id="prompt-field-error"[^>]*role="alert">Please enter a task prompt\.<\/span>/);

  const passwordHtml = renderToStaticMarkup(
    React.createElement(ui.PasswordField, {
      id: 'slack-xapp',
      label: 'App Token (xapp-)',
      description: 'App-level token starting with xapp- (Socket Mode)',
      error: 'Enter a valid Slack App Token starting with xapp-.',
      required: true,
      value: '',
      onChange: () => undefined,
    }),
  );
  assert.match(passwordHtml, /<label[^>]*for="slack-xapp"[^>]*>App Token \(xapp-\)<\/label>/);
  assert.match(passwordHtml, /<input[^>]*id="slack-xapp"[^>]*>/);
  assert.match(passwordHtml, /<input[^>]*required=""[^>]*>/);
  assert.match(passwordHtml, /aria-invalid="true"/);
  assert.match(passwordHtml, /aria-describedby="slack-xapp-description slack-xapp-error"/);
  assert.match(passwordHtml, /<span id="slack-xapp-description"[^>]*>App-level token starting with xapp- \(Socket Mode\)<\/span>/);
  assert.match(passwordHtml, /<span id="slack-xapp-error"[^>]*role="alert">Enter a valid Slack App Token starting with xapp-\.<\/span>/);
});

test('ManagedQueueScheduleView binds per-field errors, persistent cron/timezone descriptions, noValidate forms, focus refs, and keeps top banner for lastError only', async () => {
  const { ManagedQueueScheduleView } = await import('../src/native-apps/ManagedQueueScheduleView');
  const { I18nProvider, setLocale } = await import('../src/i18n');
  await setLocale('en', { persist: false });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedQueueScheduleView, {
        queuedTasks: [],
        schedules: [],
        blockedByHumanLock: false,
        lastError: 'Backend queue unavailable',
        onRefresh: async () => undefined,
        onEnqueueTask: async () => null,
        onUpdateQueuedTask: async () => null,
        onDeleteQueuedTask: async () => false,
        onCreateSchedule: async () => null,
        onUpdateSchedule: async () => null,
        onDeleteSchedule: async () => false,
      }),
    ),
  );
  assert.match(html, /<form class="hi0-qs-form" novalidate=""/i);
  assert.match(html, /<label[^>]*>Task prompt<\/label>/);
  assert.match(html, /<textarea[^>]*required=""/);
  assert.match(html, /role="alert"[^>]*>.*Backend queue unavailable/);

  const src = readFileSync(
    resolve(consoleRoot, 'src/native-apps/ManagedQueueScheduleView.tsx'),
    'utf8',
  );
  assert.doesNotMatch(src, /\bformError\b/, 'Single-string formError banner must be replaced with per-field errors');
  assert.match(src, /<form className="hi0-qs-form" noValidate onSubmit=\{[\s\S]*handleEnqueueSubmit/);
  assert.match(src, /<form className="hi0-qs-form" noValidate onSubmit=\{[\s\S]*handleScheduleSubmit/);
  assert.match(src, /error=\{queueErrors\.prompt\}/);
  assert.match(src, /error=\{queueErrors\.runAt\}/);
  assert.match(src, /error=\{scheduleErrors\.prompt\}/);
  assert.match(src, /error=\{scheduleErrors\.cron\}/);
  assert.match(src, /error=\{scheduleErrors\.runAt\}/);
  assert.match(src, /description=\{t\('activity\.queue\.scheduleForm\.cronHint'\)\}/);
  assert.match(src, /description=\{t\('activity\.queue\.scheduleForm\.timezoneHint'\)\}/);
  assert.match(src, /queuePromptRef\.current\?\.focus\(\)/);
  assert.match(src, /queueRunAtRef\.current\?\.focus\(\)/);
  assert.match(src, /schedPromptRef\.current\?\.focus\(\)/);
  assert.match(src, /schedCronRef\.current\?\.focus\(\)/);
  assert.match(src, /schedRunAtRef\.current\?\.focus\(\)/);
  assert.match(src, /\{lastError \? \(/);
});

test('ConnectorsSettingsSection keeps Save buttons actionable and wires required, description, per-field error, and focus refs for GitHub manual, Slack, and Telegram', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/settings/ConnectorsSettingsSection.tsx'),
    'utf8',
  );

  // Silent prefix/empty disabled gating must be removed so submit triggers inline validation
  assert.doesNotMatch(
    src,
    /disabled=\{!ghManualAppId\.trim\(\)\s*\|\|\s*!ghManualSlug\.trim\(\)\s*\|\|\s*!ghManualPem\.trim\(\)\}/,
  );
  assert.doesNotMatch(src, /disabled=\{\s*!slack\.connected\s*&&\s*\(!slackXappDraft\.trim\(\)\.startsWith/);
  assert.doesNotMatch(src, /disabled=\{!telegram\.connected\s*&&\s*!tgTokenDraft\.trim\(\)\.includes\(':'\)\}/);

  // GitHub manual fields
  assert.match(src, /description=\{t\('settings\.connectors\.github\.appIdHint'\)\}[\s\S]{0,120}error=\{ghManualErrors\.appId\}[\s\S]{0,60}required/);
  assert.match(src, /description=\{t\('settings\.connectors\.github\.appSlugHint'\)\}[\s\S]{0,120}error=\{ghManualErrors\.slug\}[\s\S]{0,60}required/);
  assert.match(src, /description=\{t\('settings\.connectors\.github\.pemHint'\)\}[\s\S]{0,120}error=\{ghManualErrors\.pem\}[\s\S]{0,60}required/);
  assert.match(src, /ghAppIdRef\.current\?\.focus\(\)/);
  assert.match(src, /ghSlugRef\.current\?\.focus\(\)/);
  assert.match(src, /ghPemRef\.current\?\.focus\(\)/);

  // Slack PasswordField inputs
  assert.match(src, /description=\{t\('settings\.connectors\.slack\.xappHint'\)\}[\s\S]{0,120}error=\{slackErrors\.xapp\}[\s\S]{0,80}required=\{!slack\.connected\}/);
  assert.match(src, /description=\{t\('settings\.connectors\.slack\.xoxbHint'\)\}[\s\S]{0,120}error=\{slackErrors\.xoxb\}[\s\S]{0,80}required=\{!slack\.connected\}/);
  assert.match(src, /slackXappRef\.current\?\.focus\(\)/);
  assert.match(src, /slackXoxbRef\.current\?\.focus\(\)/);

  // Telegram PasswordField input
  assert.match(src, /description=\{t\('settings\.connectors\.telegram\.tokenHint'\)\}[\s\S]{0,120}error=\{tgTokenError \?\? undefined\}[\s\S]{0,80}required=\{!telegram\.connected\}/);
  assert.match(src, /tgTokenRef\.current\?\.focus\(\)/);

  // Custom validation forms use noValidate and submit buttons
  const noValidateForms = src.match(/<form[\s\S]{0,200}noValidate/g) ?? [];
  assert.ok(noValidateForms.length >= 3, `Expected >= 3 noValidate forms in ConnectorsSettingsSection, found ${noValidateForms.length}`);
});

test('AgentModelsSettingsSection renders visible-label PasswordField for Gemini voice key with bound error and removes disconnected Alert', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );

  assert.doesNotMatch(src, /hideLabel/, 'Gemini voice key field must show a visible label');
  assert.match(
    src,
    /<form[\s\S]{0,160}data-voice-key-editor="true"[\s\S]{0,80}noValidate/,
  );
  assert.match(
    src,
    /<PasswordField[\s\S]{0,360}label=\{t\('settings\.agent\.voiceKeyLabel'\)\}[\s\S]{0,200}description=\{t\('settings\.agent\.voiceKeyHint'\)\}[\s\S]{0,200}error=\{voiceFeedbackError \?\? undefined\}[\s\S]{0,120}required/,
  );
  assert.doesNotMatch(
    src,
    /data-voice-key-editor="true"[\s\S]*?<Alert\s+tone="danger"\s+title=\{voiceFeedbackError\}[\s\S]*?<\/form>/,
    'Disconnected Alert inside voice key editor must be removed',
  );
  assert.doesNotMatch(
    src,
    /data-action="save-gemini-voice-key"[\s\S]{0,120}disabled=\{!voiceKeyDraft\.trim\(\)\}/,
    'Save voice key button must remain actionable to trigger field validation',
  );
  assert.match(src, /voiceKeyInputRef\.current\?\.focus\(\)/);
});

test('NetworkSettingsSection binds delimiter description and egressError to domainDraft and avoids duplicate live announcements', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/settings/NetworkSettingsSection.tsx'),
    'utf8',
  );

  assert.match(src, /const errorBoundToDomainField = egressMode === 'allowlist';/);
  assert.match(src, /if \(egressError && !errorBoundToDomainField\)/);
  assert.match(src, /<form[\s\S]{0,120}noValidate/);
  assert.match(
    src,
    /<Input[\s\S]{0,260}label=\{t\('settings\.network\.allowedDomainsAria'\)\}[\s\S]{0,160}description=\{t\('settings\.network\.domainDelimiterHint'\)\}[\s\S]{0,160}error=\{domainFieldError\}/,
  );
  assert.match(src, /domainInputRef\.current\?\.focus\(\)/);
  assert.match(src, /\{egressError && !errorBoundToDomainField \?/);
});

test('All new form hint and validation i18n keys exist in both en and zh-Hans with localized copy', () => {
  const localesDir = resolve(consoleRoot, 'src/i18n/locales');
  const enApps = JSON.parse(readFileSync(resolve(localesDir, 'en/apps.json'), 'utf8')) as Record<string, string>;
  const zhApps = JSON.parse(readFileSync(resolve(localesDir, 'zh-Hans/apps.json'), 'utf8')) as Record<string, string>;
  const enSettings = JSON.parse(readFileSync(resolve(localesDir, 'en/settings.json'), 'utf8')) as Record<string, string>;
  const zhSettings = JSON.parse(readFileSync(resolve(localesDir, 'zh-Hans/settings.json'), 'utf8')) as Record<string, string>;

  const requiredAppKeys = [
    'activity.queue.scheduleForm.cronHint',
    'activity.queue.scheduleForm.timezoneHint',
  ];
  const requiredSettingsKeys = [
    'settings.network.domainDelimiterHint',
    'settings.network.validationDomainRequired',
    'settings.connectors.github.appIdHint',
    'settings.connectors.github.appSlugHint',
    'settings.connectors.github.pemHint',
    'settings.connectors.github.validationAppId',
    'settings.connectors.github.validationAppSlug',
    'settings.connectors.github.validationPem',
    'settings.connectors.slack.xappHint',
    'settings.connectors.slack.validationXapp',
    'settings.connectors.slack.xoxbHint',
    'settings.connectors.slack.validationXoxb',
    'settings.connectors.telegram.tokenHint',
    'settings.connectors.telegram.validationToken',
    'settings.agent.voiceKeyLabel',
    'settings.agent.voiceKeyHint',
    'settings.agent.voiceKeyRequired',
  ];

  for (const key of requiredAppKeys) {
    assert.ok(enApps[key]?.trim(), `Missing en/apps.json key: ${key}`);
    assert.ok(zhApps[key]?.trim(), `Missing zh-Hans/apps.json key: ${key}`);
    assert.ok(!HAN_CHAR_RE.test(enApps[key]), `en/apps.json[${key}] must not contain Han characters`);
    assert.ok(HAN_CHAR_RE.test(zhApps[key]), `zh-Hans/apps.json[${key}] must be localized in Chinese`);
  }

  for (const key of requiredSettingsKeys) {
    assert.ok(enSettings[key]?.trim(), `Missing en/settings.json key: ${key}`);
    assert.ok(zhSettings[key]?.trim(), `Missing zh-Hans/settings.json key: ${key}`);
    assert.ok(!HAN_CHAR_RE.test(enSettings[key]), `en/settings.json[${key}] must not contain Han characters`);
    assert.ok(HAN_CHAR_RE.test(zhSettings[key]), `zh-Hans/settings.json[${key}] must be localized in Chinese`);
  }
});
