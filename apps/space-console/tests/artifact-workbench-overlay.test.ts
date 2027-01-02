import assert from 'node:assert/strict';
import test from 'node:test';
import { createEscapeStack, ESCAPE_LAYER_PRIORITY } from '../src/lib/escape-stack';

test('Iframe hi0-quicklook-escape dismisses higher overlays (popover, drawer, Settings, share dialog) before mutating workbench state', () => {
  const stack = createEscapeStack(null);
  const events: string[] = [];

  const session = {
    annotateMode: true,
    inspectorOpen: true,
    lanDialogOpen: false,
    workbenchOpen: true,
  };

  let toolbarPopoverOpen = true;
  let companionDrawerOpen = true;
  let settingsModalOpen = true;

  // Register ArtifactWorkbenchOverlay step-down layer (4245)
  const unsubWorkbench = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    if (session.annotateMode) {
      session.annotateMode = false;
      events.push('workbench:exit-annotate');
      return true;
    }
    if (session.inspectorOpen) {
      session.inspectorOpen = false;
      events.push('workbench:close-inspector');
      return true;
    }
    session.workbenchOpen = false;
    events.push('workbench:close');
    unsubWorkbench();
    return true;
  });

  // Register higher overlays matching production priorities
  const unsubToolbarPopover = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2, () => {
    toolbarPopoverOpen = false;
    events.push('toolbar-popover:close');
    unsubToolbarPopover();
    return true;
  });
  const unsubCompanionDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    companionDrawerOpen = false;
    events.push('companion-drawer:close');
    unsubCompanionDrawer();
    return true;
  });
  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    settingsModalOpen = false;
    events.push('settings-modal:close');
    unsubSettings();
    return true;
  });

  // Simulate iframe posting hi0-quicklook-escape -> onEscapeFromIframe -> dispatchEscape()
  const postIframeEscape = () => stack.dispatch();

  // 1. SettingsModal (4450) dismisses first; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(settingsModalOpen, false);
  assert.equal(companionDrawerOpen, true);
  assert.equal(toolbarPopoverOpen, true);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 2. RightCompanionDrawer (4380) dismisses next; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(companionDrawerOpen, false);
  assert.equal(toolbarPopoverOpen, true);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 3. Toolbar popover (4250) dismisses next; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(toolbarPopoverOpen, false);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 4. Open ArtifactLanShareDialog (5000): iframe Escape closes only share dialog
  session.lanDialogOpen = true;
  const unsubShareDialog = stack.register(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    session.lanDialogOpen = false;
    events.push('share-dialog:close');
    unsubShareDialog();
    return true;
  });

  assert.equal(postIframeEscape(), true);
  assert.equal(session.lanDialogOpen, false);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 5. With no higher overlay open, iframe Escape steps down annotateMode -> inspectorOpen -> close
  assert.equal(postIframeEscape(), true);
  assert.equal(session.annotateMode, false);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  assert.equal(postIframeEscape(), true);
  assert.equal(session.inspectorOpen, false);
  assert.equal(session.workbenchOpen, true);

  assert.equal(postIframeEscape(), true);
  assert.equal(session.workbenchOpen, false);

  assert.deepEqual(events, [
    'settings-modal:close',
    'companion-drawer:close',
    'toolbar-popover:close',
    'share-dialog:close',
    'workbench:exit-annotate',
    'workbench:close-inspector',
    'workbench:close',
  ]);
});
