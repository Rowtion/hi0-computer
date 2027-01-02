import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HubServerEvent } from '@hi0/protocol';
import { DesktopThemeService } from '../src/desktop/desktop-theme-service.js';

test('DesktopThemeService seeds default nordic-dark workspace, hot-swaps custom icons, and syncs container icon packs', async () => {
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
    assert.equal(initial.activeThemeId, 'nordic-dark');
    assert.equal(initial.theme.colorScheme, 'dark');
    assert.equal(initial.theme.containerSync?.gtkTheme, 'Colloid-Dark-Compact');
    assert.equal(initial.theme.containerSync?.iconTheme, 'Papirus-Dark');
    assert.equal(initial.layout.stageInsets.top, 40);
    assert.equal(initial.layout.stageInsets.bottom, 62);
    assert.deepEqual(initial.layout.dock.pinnedApps, ['chromium', 'foot', 'thunar']);
    assert.equal(initial.widgets.length, 1);
    assert.equal(initial.widgets[0]?.id, 'vantage-clock');
    assert.ok(initial.widgets[0]?.compiledCode && initial.widgets[0].compiledCode.includes('VantageClockWidget'));
    assert.equal(initial.widgets[0]?.compiledCode?.includes('24.5°'), false);
    assert.equal(initial.widgets[0]?.compiledCode?.includes('3%'), false);

    assert.ok(existsSync(join(dir, '.desktop', 'active.json')));
    assert.ok(existsSync(join(dir, '.desktop', 'style.css')));
    assert.ok(existsSync(join(dir, '.desktop', 'icons')));
    assert.ok(existsSync(join(dir, '.desktop', 'icon-themes')));
    assert.ok(existsSync(join(dir, '.desktop', 'widgets', 'vantage-clock.tsx')));
    assert.ok(existsSync(join(dir, '.desktop', 'themes', 'nordic-dark', 'theme.json')));
    assert.ok(existsSync(join(dir, '.desktop', 'themes', 'nordic-dark', 'layout.json')));
    assert.equal(existsSync(join(dir, '.desktop', 'themes', 'nordic-dark', 'wallpaper.jpg')), false);

    // Legacy 'files' dock pin in an existing layout.json normalizes automatically to real 'thunar'
    const layoutPath = join(dir, '.desktop', 'themes', 'nordic-dark', 'layout.json');
    const layoutJson = JSON.parse(readFileSync(layoutPath, 'utf8')) as {
      dock: { iconSize: number; pinnedApps: string[] };
    };
    layoutJson.dock.pinnedApps = ['chromium', 'foot', 'files'];
    writeFileSync(layoutPath, JSON.stringify(layoutJson, null, 2), 'utf8');
    const migratedLayout = await service.reload(false);
    assert.deepEqual(migratedLayout.layout.dock.pinnedApps, ['chromium', 'foot', 'thunar']);

    // Drop-in single-icon override works immediately without booting the container
    assert.equal(service.resolveCustomIcon('foot'), null);
    const globalFootSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8" fill="#81a1c1"/></svg>';
    writeFileSync(join(dir, '.desktop', 'icons', 'foot.svg'), globalFootSvg, 'utf8');
    const resolvedGlobal = service.resolveCustomIcon('foot');
    assert.ok(resolvedGlobal);
    assert.equal(resolvedGlobal.contentType, 'image/svg+xml');
    assert.equal(resolvedGlobal.data.toString('utf8'), globalFootSvg);

    // Theme-scoped icons/<id>.svg takes precedence over global .desktop/icons/<id>.svg
    const themeIconsDir = join(dir, '.desktop', 'themes', 'nordic-dark', 'icons');
    mkdirSync(themeIconsDir, { recursive: true });
    const themedFootSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="16" height="16"/></svg>';
    writeFileSync(join(themeIconsDir, 'foot.svg'), themedFootSvg, 'utf8');
    assert.equal(service.resolveCustomIcon('foot')?.data.toString('utf8'), themedFootSvg);

    // Alias lookup (`files` resolves `system-file-manager.svg`) and symlink rejection
    writeFileSync(join(dir, '.desktop', 'icons', 'system-file-manager.svg'), globalFootSvg, 'utf8');
    assert.equal(service.resolveCustomIcon('files')?.data.toString('utf8'), globalFootSvg);
    symlinkSync(
      join(dir, '.desktop', 'icons', 'foot.svg'),
      join(dir, '.desktop', 'icons', 'evil-link.svg'),
    );
    assert.equal(service.resolveCustomIcon('evil-link'), null);

    // Initial container sync already fired during migratedLayout reload; subsequent call deduplicates
    assert.equal(await service.syncContainerIfChanged(false), false);
    assert.equal(syncedPayloads.length, 1);
    assert.equal(clearedIcons, 1);

    // Reloading after a drop-in icon edit still bumps iconRevision & clears AppIconStore
    const beforeIconRev = service.getState().iconRevision;
    const afterIconReload = await service.reload(false);
    assert.ok(afterIconReload.iconRevision > beforeIconRev);
    assert.equal(clearedIcons, 2);

    // Switching containerSync.iconTheme to a user/Agent custom pack triggers container re-sync
    const themePath = join(dir, '.desktop', 'themes', 'nordic-dark', 'theme.json');
    const themeJson = JSON.parse(readFileSync(themePath, 'utf8')) as Record<string, unknown>;
    themeJson.containerSync = {
      gtkTheme: 'Colloid-Dark-Compact',
      iconTheme: 'Tela-nord-dark',
    };
    writeFileSync(themePath, JSON.stringify(themeJson, null, 2), 'utf8');

    const reloaded = await service.reload(false);
    assert.equal(reloaded.theme.containerSync?.iconTheme, 'Tela-nord-dark');
    assert.equal(syncedPayloads.length, 2);
    assert.equal(syncedPayloads[1]?.iconTheme, 'Tela-nord-dark');
    assert.equal(clearedIcons, 3);
    assert.ok(events.some((ev) => ev.type === 'desktop.theme_updated'));
  } finally {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
