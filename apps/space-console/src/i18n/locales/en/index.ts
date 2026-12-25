import core from './core.json';
import desktop from './desktop.json';
import apps from './apps.json';

const messages = {
  ...core,
  ...desktop,
  ...apps,
} as const;

export default messages;
