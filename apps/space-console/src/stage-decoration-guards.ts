export interface TitlebarLabelTarget {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  title: string;
}

export interface TitlebarButtonLabels {
  menu: string;
  minimize: string;
  maximize: string;
  close: string;
}

export function syncTitlebarButtonLabel(
  button: TitlebarLabelTarget | null | undefined,
  label: string,
): boolean {
  if (!button) return false;
  let mutated = false;
  if (button.getAttribute('aria-label') !== label) {
    button.setAttribute('aria-label', label);
    mutated = true;
  }
  if (button.title !== label) {
    button.title = label;
    mutated = true;
  }
  return mutated;
}

export function syncWindowTitlebarButtonLabels(
  bar: { querySelector<T extends TitlebarLabelTarget>(selector: string): T | null },
  labels: TitlebarButtonLabels,
): number {
  let mutatedCount = 0;
  if (syncTitlebarButtonLabel(bar.querySelector('.hi0-win-ghost--menu'), labels.menu)) {
    mutatedCount += 1;
  }
  if (syncTitlebarButtonLabel(bar.querySelector('.hi0-win-ghost--minimize'), labels.minimize)) {
    mutatedCount += 1;
  }
  if (syncTitlebarButtonLabel(bar.querySelector('.hi0-win-ghost--maximize'), labels.maximize)) {
    mutatedCount += 1;
  }
  if (syncTitlebarButtonLabel(bar.querySelector('.hi0-win-ghost--close'), labels.close)) {
    mutatedCount += 1;
  }
  return mutatedCount;
}
