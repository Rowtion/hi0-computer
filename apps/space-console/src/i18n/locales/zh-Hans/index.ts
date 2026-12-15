import core from './core.json';
import desktop from './desktop.json';
import settings from './settings.json';
import apps from './apps.json';

const messages = {
  ...core,
  ...desktop,
  ...settings,
  ...apps,
} as const;

export default messages;
