import { redactSecretText } from '../redaction.js';

export interface LiveBootstrapOrchestratorOptions {
  enabled: boolean;
  locale: 'zh-Hans' | 'en';
  isCleanedUp: () => boolean;
  dispatchWakePrompt: (prompt: string) => boolean;
}

/**
 * First-Boot 4-Act Voice Awakening Orchestrator.
 * Enforces the strict single-shot `greetingAttempted = true` no-retry ironclad rule
 * (inspired by `openai/openai-live-esp32/startup_greeting.hpp`), permanently eliminating
 * the former 2.6s watchdog double-greeting bug on network jitter.
 */
const MAX_TRANSPORT_WAIT_RETRIES = 12;

export class LiveBootstrapOrchestrator {
  private readonly locale: 'zh-Hans' | 'en';
  private readonly isCleanedUp: () => boolean;
  private readonly dispatchWakePrompt: (prompt: string) => boolean;

  private active: boolean;
  private liveReady = false;
  private clientAudioReady = false;
  private greetingAttempted = false;
  private transportWaitRetries = 0;
  private quietPauseSent = false;
  private missionStarted = false;
  private waitReadyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: LiveBootstrapOrchestratorOptions) {
    this.active = options.enabled;
    this.locale = options.locale;
    this.isCleanedUp = options.isCleanedUp;
    this.dispatchWakePrompt = options.dispatchWakePrompt;
  }

  get isBootstrapMode(): boolean {
    return this.active;
  }

  get isMissionStarted(): boolean {
    return this.missionStarted;
  }

  get hasAttemptedGreeting(): boolean {
    return this.greetingAttempted;
  }

  markMissionStarted(): void {
    this.missionStarted = true;
  }

  onLiveReady(): void {
    if (!this.active) return;
    this.liveReady = true;
    this.transportWaitRetries = 0;
    if (this.greetingAttempted) return;
    if (this.clientAudioReady) {
      this.scheduleAwakening(100);
    } else {
      // Bound wait for client audio unlock to 900ms, then attempt awakening once
      this.scheduleAwakening(900);
    }
  }

  onClientAudioReady(): void {
    if (!this.active) return;
    this.clientAudioReady = true;
    if (this.liveReady && !this.greetingAttempted) {
      this.scheduleAwakening(100);
    }
  }

  onWebRtcFallback(hasSpokenYet: boolean): void {
    if (!this.active || hasSpokenYet) return;
    this.liveReady = false;
    this.clearTimer();
  }

  /**
   * Strict single-shot greeting dispatch: once accepted by the transport,
   * `greetingAttempted` latches `true` permanently — NEVER retries on a watchdog timer.
   */
  fireAwakeningOnce(): boolean {
    if (!this.active || this.greetingAttempted || this.isCleanedUp()) {
      return false;
    }
    this.clearTimer();
    const wakePrompt = this.locale === 'zh-Hans' ? '你好' : 'Hi there';
    const accepted = this.dispatchWakePrompt(wakePrompt);
    if (!accepted) {
      // Transport not connected yet; retry bounded times instead of looping forever
      if (this.transportWaitRetries < MAX_TRANSPORT_WAIT_RETRIES) {
        this.transportWaitRetries += 1;
        this.scheduleAwakening(250);
      }
      return false;
    }
    this.transportWaitRetries = 0;
    this.greetingAttempted = true;
    return true;
  }

  handleStageCue(cueRaw: string, missionRaw?: string): boolean {
    if (!this.active || this.isCleanedUp()) return false;
    const cue = cueRaw.trim();
    const missionLabel = missionRaw
      ? redactSecretText(missionRaw).replace(/\s+/g, ' ').trim().slice(0, 120)
      : '';
    if ((cue === 'ready' || cue === 'quiet_pause') && !this.quietPauseSent) {
      this.quietPauseSent = true;
      return this.dispatchWakePrompt(
        this.locale === 'zh-Hans'
          ? '独立电脑桌面现在已经展开好了，用一句轻松的话顺口提一下可以试试下面的任务或者直接聊就行。'
          : 'Your isolated computer desktop is visible on screen now—casually mention in one relaxed sentence that I can try one of the suggestions below or say whatever is on my mind.',
      );
    }
    if (cue === 'mission_running') {
      this.missionStarted = true;
      return this.dispatchWakePrompt(
        this.locale === 'zh-Hans'
          ? `[BOOTSTRAP_MISSION_RUNNING] 用户刚启动了首张桌面任务${missionLabel ? `（${missionLabel}）` : ''}，任务正在后台运行。请用一句自然轻松的话告诉用户已经在后台开跑了，不用干等，随时可以继续聊或插嘴调整。`
          : `[BOOTSTRAP_MISSION_RUNNING] The user just started their first desktop task${missionLabel ? ` ("${missionLabel}")` : ''} in the background. Let them know in one relaxed sentence that it’s running in the background—no need to wait, they can keep chatting or chime in anytime.`,
      );
    }
    return false;
  }

  complete(): void {
    this.active = false;
    this.missionStarted = true;
    this.clearTimer();
  }

  dispose(): void {
    this.clearTimer();
  }

  private scheduleAwakening(delayMs: number): void {
    this.clearTimer();
    if (this.greetingAttempted || !this.active || this.isCleanedUp()) return;
    this.waitReadyTimer = setTimeout(() => {
      this.waitReadyTimer = null;
      this.fireAwakeningOnce();
    }, delayMs);
    this.waitReadyTimer.unref?.();
  }

  private clearTimer(): void {
    if (this.waitReadyTimer) {
      clearTimeout(this.waitReadyTimer);
      this.waitReadyTimer = null;
    }
  }
}
