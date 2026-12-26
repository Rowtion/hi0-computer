import core from './core.json';
import desktop from './desktop.json';
import settings from './settings.json';
import apps from './apps.json';
import artifacts from './artifacts.json';

const messages = {
  ...core,
  ...desktop,
  ...settings,
  ...apps,
  ...artifacts,
} as const;

export default messages;
