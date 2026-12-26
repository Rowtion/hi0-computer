/**
 * Security gate: every human authorization / takeover / firewall / question mutation
 * requires a physical user gesture (`ev.isTrusted === true`).
 */
export function isTrustedPhysicalEvent(ev: {
  isTrusted?: boolean;
  nativeEvent?: { isTrusted?: boolean };
}): boolean {
  if (ev.nativeEvent && typeof ev.nativeEvent.isTrusted === 'boolean') {
    return ev.nativeEvent.isTrusted === true;
  }
  return ev.isTrusted === true;
}
