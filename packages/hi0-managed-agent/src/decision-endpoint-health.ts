import { createHash } from 'node:crypto';

const DEFAULT_ENDPOINT_COOLDOWN_MS = 30_000;
const DEFAULT_ENDPOINT_AUTH_COOLDOWN_MS = 5 * 60 * 1_000;
const DEFAULT_ENDPOINT_FAILURE_THRESHOLD = 3;

export type DecisionFailureClass = 'none' | 'transient' | 'auth_or_config';

interface EndpointHealthState {
  consecutiveFailures: number;
  cooldownUntil: number;
  lastFailureClass: Exclude<DecisionFailureClass, 'none'>;
  halfOpenProbePending: boolean;
  authKeyFingerprint?: string;
}

function fingerprintApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

export function classifyDecisionHttpFailure(
  status: number,
  modelUnsupported: boolean,
): DecisionFailureClass {
  if (modelUnsupported) {
    return 'none';
  }
  if (status === 429 || status >= 500) {
    return 'transient';
  }
  if (status === 401 || status === 403 || status === 404) {
    return 'auth_or_config';
  }
  return 'none';
}

export class DecisionEndpointHealthTracker {
  private readonly healthByEndpoint = new Map<string, EndpointHealthState>();

  beginRequest(
    endpoint: string,
    apiKey: string,
    now: number,
  ): { allowed: boolean; isHalfOpenProbe: boolean } {
    const health = this.healthByEndpoint.get(endpoint);
    if (!health) {
      return { allowed: true, isHalfOpenProbe: false };
    }

    // Do not block requests after a user updates an invalid API key during an auth/config cooldown.
    if (
      health.lastFailureClass === 'auth_or_config' &&
      health.authKeyFingerprint !== fingerprintApiKey(apiKey)
    ) {
      this.healthByEndpoint.delete(endpoint);
      return { allowed: true, isHalfOpenProbe: false };
    }

    if (health.cooldownUntil > 0) {
      if (now < health.cooldownUntil) {
        return { allowed: false, isHalfOpenProbe: false };
      }
      if (health.halfOpenProbePending) {
        return { allowed: false, isHalfOpenProbe: false };
      }
      health.halfOpenProbePending = true;
      return { allowed: true, isHalfOpenProbe: true };
    }

    return { allowed: true, isHalfOpenProbe: false };
  }

  recordSuccess(endpoint: string): void {
    this.healthByEndpoint.delete(endpoint);
  }

  recordFailure(
    endpoint: string,
    failureClass: DecisionFailureClass,
    apiKey: string,
    now: number,
    isHalfOpenProbe: boolean,
  ): void {
    if (failureClass === 'none') {
      return;
    }

    if (failureClass === 'auth_or_config') {
      this.healthByEndpoint.set(endpoint, {
        consecutiveFailures: 1,
        cooldownUntil: now + DEFAULT_ENDPOINT_AUTH_COOLDOWN_MS,
        lastFailureClass: 'auth_or_config',
        halfOpenProbePending: false,
        authKeyFingerprint: fingerprintApiKey(apiKey),
      });
      return;
    }

    if (isHalfOpenProbe) {
      this.healthByEndpoint.set(endpoint, {
        consecutiveFailures: DEFAULT_ENDPOINT_FAILURE_THRESHOLD,
        cooldownUntil: now + DEFAULT_ENDPOINT_COOLDOWN_MS,
        lastFailureClass: 'transient',
        halfOpenProbePending: false,
      });
      return;
    }

    const prev = this.healthByEndpoint.get(endpoint);
    const prevFailures =
      prev && prev.lastFailureClass === 'transient' ? prev.consecutiveFailures : 0;
    const consecutiveFailures = Math.min(DEFAULT_ENDPOINT_FAILURE_THRESHOLD, prevFailures + 1);
    const cooldownUntil =
      consecutiveFailures >= DEFAULT_ENDPOINT_FAILURE_THRESHOLD
        ? now + DEFAULT_ENDPOINT_COOLDOWN_MS
        : 0;

    this.healthByEndpoint.set(endpoint, {
      consecutiveFailures,
      cooldownUntil,
      lastFailureClass: 'transient',
      halfOpenProbePending: false,
    });
  }

  releaseHalfOpenProbe(endpoint: string): void {
    const health = this.healthByEndpoint.get(endpoint);
    if (health?.halfOpenProbePending) {
      health.halfOpenProbePending = false;
    }
  }
}
