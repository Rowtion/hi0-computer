import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HubServerEvent } from '@hi0/protocol';
import { DesktopThemeService } from '../src/desktop/desktop-theme-service.js';

test('DesktopThemeService seeds default gruvbox-forest workspace, compiles widget, and hot-reloads container sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-desktop-theme-test-'));
  const events: HubServerEvent[] = [];
  const syncedPayloads: Array<{ mode: 'dark' | 'light'; gtkTheme?: string; iconTheme?: string }> = [];
  let clearedIcons = 0;
  let seq = 0;

  const service = new DesktopThemeService({
    getSpaceDir: () => dir,
    broadcastControlEvent: (ev) => events.push(ev),
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    syncContainerTheme: async (mode, sync) => {
      syncedPayloads.push({ mode, gtkTheme: sync?.gtkTheme, iconTheme: sync?.iconTheme });
      return true;
    },
    clearAppIconCache: async () => {
      clearedIcons += 1;
    },
  });

  try {
    const initial = service.getState();
    assert.equal(initial.activeThemeId, 'gruvbox-forest');
    assert.equal(initial.theme.colorScheme, 'dark');
    assert.equal(initial.theme.containerSync?.gtkTheme, 'Colloid-Dark-Compact-Gruvbox');
    assert.equal(initial.theme.containerSync?.iconTheme, 'Gruvbox-Plus-Dark');
    assert.equal(initial.layout.stageInsets.top, 40);
    assert.equal(initial.layout.stageInsets.bottom, 62);
    assert.equal(initial.widgets.length, 1);
    assert.equal(initial.widgets[0]?.id, 'vantage-clock');
    assert.ok(initial.widgets[0]?.compiledCode && initial.widgets[0].compiledCode.includes('VantageClockWidget'));

    assert.ok(existsSync(join(dir, '.desktop', 'active.json')));
    assert.ok(existsSync(join(dir, '.desktop', 'style.css')));
    assert.ok(existsSync(join(dir, '.desktop', 'widgets', 'vantage-clock.tsx')));
    assert.ok(existsSync(join(dir, '.desktop', 'themes', 'gruvbox-forest', 'theme.json')));
    assert.ok(existsSync(join(dir, '.desktop', 'themes', 'gruvbox-forest', 'layout.json')));
    assert.ok(existsSync(join(dir, '.desktop', 'themes', 'gruvbox-forest', 'wallpaper.jpg')));

    // Initial container sync fires once, then deduplicates identical fingerprints
    assert.equal(await service.syncContainerIfChanged(false), true);
    assert.equal(await service.syncContainerIfChanged(false), false);
    assert.equal(syncedPayloads.length, 1);
    assert.equal(clearedIcons, 1);

    // Editing theme.json containerSync triggers re-sync + icon cache clear + broadcast event
    const themePath = join(dir, '.desktop', 'themes', 'gruvbox-forest', 'theme.json');
    const themeJson = JSON.parse(readFileSync(themePath, 'utf8')) as Record<string, unknown>;
    themeJson.containerSync = {
      gtkTheme: 'Colloid-Dark-Compact',
      iconTheme: 'Papirus-Dark',
    };
    writeFileSync(themePath, JSON.stringify(themeJson, null, 2), 'utf8');

    const reloaded = await service.reload(false);
    assert.equal(reloaded.theme.containerSync?.iconTheme, 'Papirus-Dark');
    assert.equal(syncedPayloads.length, 2);
    assert.equal(syncedPayloads[1]?.iconTheme, 'Papirus-Dark');
    assert.equal(clearedIcons, 2);
    assert.ok(events.some((ev) => ev.type === 'desktop.theme_updated'));
  } finally {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
