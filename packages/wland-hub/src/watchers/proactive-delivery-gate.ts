/**
 * Proactive Delivery Gate for Hi0 Computer.
 *
 * Implements Hermes `heartbeat2` + Apache Maka/Baka proactive delivery policy:
 *  - Quiet / Do-Not-Disturb window (default 22:00–08:00 local or configured timezone):
 *    non-urgent items queue into a Morning Briefing (`flushMorningBriefing()` at wake hour);
 *    `urgent: true` bypasses DND immediately.
 *  - Intent batching: `'update'` (silent progress aggregation), `'final'` (single clean summary),
 *    `'waiting_on_you'` (one-click decision card routed to corner Zero orb + connected IMs).
 */

import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PROACTIVE_DND_CONFIG,
  isHourInProactiveDndWindow,
  isProactiveDeliveryIntent,
  normalizeProactiveDndConfig,
  WaitingOnYouDecisionCardDtoSchema,
  type ProactiveDeliveryIntent,
  type ProactiveDndConfigDto,
  type WaitingOnYouDecisionCardDto,
} from '@hi0/protocol';

export type ProactiveDeliveryChannel = 'zero_orb' | 'telegram' | 'slack' | 'desktop_toast';
type ConnectedImChannel = Exclude<ProactiveDeliveryChannel, 'zero_orb' | 'desktop_toast'>;

const DEFAULT_MAX_BUFFERED_UPDATES = 50;
const DEFAULT_MAX_MORNING_QUEUE = 100;

export class ProactiveDeliveryGateError extends Error {
  readonly code: 'INVALID_DELIVERY_INTENT' | 'INVALID_DECISION_CARD';

  constructor(code: 'INVALID_DELIVERY_INTENT' | 'INVALID_DECISION_CARD', message: string) {
    super(message);
    this.name = 'ProactiveDeliveryGateError';
    this.code = code;
  }
}

export interface ProactiveDeliveryRequest {
  id?: string;
  watcherId: string;
  watcherName: string;
  intent: ProactiveDeliveryIntent;
  title: string;
  summary: string;
  urgent?: boolean;
  createdAt?: number;
  channels?: readonly ProactiveDeliveryChannel[];
  decisionCard?: WaitingOnYouDecisionCardDto;
  metadata?: Record<string, unknown>;
}

export interface SilentProgressUpdate {
  watcherId: string;
  title: string;
  summary: string;
  recordedAt: number;
}

export interface DeliveredProactivePayload {
  deliveryId: string;
  watcherId: string;
  watcherName: string;
  intent: Exclude<ProactiveDeliveryIntent, 'update'>;
  title: string;
  summary: string;
  urgent: boolean;
  bypassedDnd: boolean;
  createdAt: number;
  deliveredAt: number;
  channels: ProactiveDeliveryChannel[];
  aggregatedUpdateCount: number;
  decisionCard?: WaitingOnYouDecisionCardDto;
  metadata?: Record<string, unknown>;
}

export interface QueuedMorningBriefingItem {
  itemId: string;
  watcherId: string;
  watcherName: string;
  intent: Exclude<ProactiveDeliveryIntent, 'update'>;
  title: string;
  summary: string;
  queuedAt: number;
  channels: ProactiveDeliveryChannel[];
  aggregatedUpdateCount: number;
  decisionCard?: WaitingOnYouDecisionCardDto;
  metadata?: Record<string, unknown>;
}

export interface MorningBriefingBatch {
  batchId: string;
  generatedAt: number;
  itemCount: number;
  items: QueuedMorningBriefingItem[];
  pendingDecisionCards: WaitingOnYouDecisionCardDto[];
  channels: ProactiveDeliveryChannel[];
  summaryText: string;
}

export type ProactiveDeliveryDisposition = 'aggregated_silent' | 'queued_morning_briefing' | 'delivered';

export interface ProactiveDeliveryDecision {
  disposition: ProactiveDeliveryDisposition;
  deliveredNow: boolean;
  queuedForMorning: boolean;
  dndActive: boolean;
  bypassedDnd: boolean;
  channels: ProactiveDeliveryChannel[];
  bufferedUpdateCount: number;
  morningQueueSize: number;
  payload?: DeliveredProactivePayload;
  queuedItem?: QueuedMorningBriefingItem;
}

export interface FlushMorningBriefingResult {
  flushed: boolean;
  reason: 'flushed' | 'empty' | 'still_in_dnd';
  pendingCount: number;
  batch?: MorningBriefingBatch;
}

export interface ProactiveDeliveryGateOptions {
  dndConfig?: Partial<ProactiveDndConfigDto>;
  connectedImChannels?: readonly ConnectedImChannel[];
  maxBufferedUpdatesPerWatcher?: number;
  maxMorningQueueSize?: number;
  now?: () => number;
  onDeliver?: (payload: DeliveredProactivePayload) => Promise<void> | void;
  onDeliverMorningBriefing?: (batch: MorningBriefingBatch) => Promise<void> | void;
}

export function resolveLocalHour(timestampMs: number, timezone?: string): number {
  const date = new Date(timestampMs);
  if (timezone) {
    try {
      const part = new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        hourCycle: 'h23',
        timeZone: timezone,
      })
        .formatToParts(date)
        .find((p) => p.type === 'hour');
      const parsed = part ? Number.parseInt(part.value, 10) : Number.NaN;
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 24) return parsed === 24 ? 0 : parsed;
    } catch {
      // Fallback to local timezone hour.
    }
  }
  return date.getHours();
}

function dedupeChannels(channels: readonly ProactiveDeliveryChannel[]): ProactiveDeliveryChannel[] {
  return [...new Set(channels)];
}

export class ProactiveDeliveryGate {
  private dndConfig: ProactiveDndConfigDto;
  private connectedImChannels: ConnectedImChannel[];
  private readonly maxBufferedUpdates: number;
  private readonly maxMorningQueue: number;
  private readonly now: () => number;
  private readonly onDeliver?: ProactiveDeliveryGateOptions['onDeliver'];
  private readonly onDeliverMorningBriefing?: ProactiveDeliveryGateOptions['onDeliverMorningBriefing'];
  private readonly silentUpdates = new Map<string, SilentProgressUpdate[]>();
  private readonly morningQueue: QueuedMorningBriefingItem[] = [];

  constructor(options: ProactiveDeliveryGateOptions = {}) {
    this.dndConfig = normalizeProactiveDndConfig(options.dndConfig ?? DEFAULT_PROACTIVE_DND_CONFIG);
    this.connectedImChannels = [...(options.connectedImChannels ?? [])];
    this.maxBufferedUpdates = Math.max(1, Math.trunc(options.maxBufferedUpdatesPerWatcher ?? DEFAULT_MAX_BUFFERED_UPDATES));
    this.maxMorningQueue = Math.max(1, Math.trunc(options.maxMorningQueueSize ?? DEFAULT_MAX_MORNING_QUEUE));
    this.now = options.now ?? (() => Date.now());
    this.onDeliver = options.onDeliver;
    this.onDeliverMorningBriefing = options.onDeliverMorningBriefing;
  }

  getDndConfig(): ProactiveDndConfigDto {
    return { ...this.dndConfig };
  }

  setDndConfig(config: Partial<ProactiveDndConfigDto>): ProactiveDndConfigDto {
    this.dndConfig = normalizeProactiveDndConfig(config);
    return this.getDndConfig();
  }

  setConnectedImChannels(channels: readonly ConnectedImChannel[]): void {
    this.connectedImChannels = [...channels];
  }

  isDndActive(timestampMs = this.now()): boolean {
    return isHourInProactiveDndWindow(resolveLocalHour(timestampMs, this.dndConfig.timezone), this.dndConfig);
  }

  getBufferedUpdates(watcherId: string): SilentProgressUpdate[] {
    return [...(this.silentUpdates.get(watcherId) ?? [])];
  }

  getMorningBriefingQueue(): QueuedMorningBriefingItem[] {
    return this.morningQueue.map((item) => ({ ...item, channels: [...item.channels] }));
  }

  private resolveChannels(
    intent: Exclude<ProactiveDeliveryIntent, 'update'>,
    requested?: readonly ProactiveDeliveryChannel[],
  ): ProactiveDeliveryChannel[] {
    if (intent === 'waiting_on_you') {
      return dedupeChannels(['zero_orb', ...this.connectedImChannels, ...(requested ?? [])]);
    }
    return dedupeChannels(requested && requested.length > 0 ? requested : ['zero_orb', ...this.connectedImChannels]);
  }

  async submit(request: ProactiveDeliveryRequest): Promise<ProactiveDeliveryDecision> {
    if (!isProactiveDeliveryIntent(request.intent)) {
      throw new ProactiveDeliveryGateError('INVALID_DELIVERY_INTENT', `Unsupported delivery intent: ${String(request.intent)}`);
    }
    const nowMs = request.createdAt ?? this.now();
    const dndActive = this.isDndActive(nowMs);

    if (request.intent === 'update') {
      const bucket = this.silentUpdates.get(request.watcherId) ?? [];
      bucket.push({ watcherId: request.watcherId, title: request.title, summary: request.summary, recordedAt: nowMs });
      if (bucket.length > this.maxBufferedUpdates) bucket.splice(0, bucket.length - this.maxBufferedUpdates);
      this.silentUpdates.set(request.watcherId, bucket);
      return {
        disposition: 'aggregated_silent',
        deliveredNow: false,
        queuedForMorning: false,
        dndActive,
        bypassedDnd: false,
        channels: [],
        bufferedUpdateCount: bucket.length,
        morningQueueSize: this.morningQueue.length,
      };
    }

    let validatedCard: WaitingOnYouDecisionCardDto | undefined;
    if (request.intent === 'waiting_on_you') {
      const parsed = WaitingOnYouDecisionCardDtoSchema.safeParse(request.decisionCard);
      if (!parsed.success) {
        throw new ProactiveDeliveryGateError(
          'INVALID_DECISION_CARD',
          `waiting_on_you requires a valid decisionCard: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        );
      }
      validatedCard = parsed.data;
    }

    const aggregatedUpdateCount = (this.silentUpdates.get(request.watcherId) ?? []).length;
    this.silentUpdates.delete(request.watcherId);
    const channels = this.resolveChannels(request.intent, request.channels);
    const urgent = request.urgent === true;

    if (dndActive && !urgent) {
      const queuedItem: QueuedMorningBriefingItem = {
        itemId: request.id ?? `brief-${randomBytes(6).toString('hex')}`,
        watcherId: request.watcherId,
        watcherName: request.watcherName,
        intent: request.intent,
        title: request.title,
        summary: request.summary,
        queuedAt: nowMs,
        channels,
        aggregatedUpdateCount,
        decisionCard: validatedCard,
        metadata: request.metadata,
      };
      this.morningQueue.push(queuedItem);
      if (this.morningQueue.length > this.maxMorningQueue) {
        this.morningQueue.splice(0, this.morningQueue.length - this.maxMorningQueue);
      }
      return {
        disposition: 'queued_morning_briefing',
        deliveredNow: false,
        queuedForMorning: true,
        dndActive: true,
        bypassedDnd: false,
        channels,
        bufferedUpdateCount: 0,
        morningQueueSize: this.morningQueue.length,
        queuedItem: { ...queuedItem, channels: [...queuedItem.channels] },
      };
    }

    const payload: DeliveredProactivePayload = {
      deliveryId: request.id ?? `deliv-${randomBytes(6).toString('hex')}`,
      watcherId: request.watcherId,
      watcherName: request.watcherName,
      intent: request.intent,
      title: request.title,
      summary: request.summary,
      urgent,
      bypassedDnd: dndActive && urgent,
      createdAt: nowMs,
      deliveredAt: nowMs,
      channels,
      aggregatedUpdateCount,
      decisionCard: validatedCard,
      metadata: request.metadata,
    };
    await this.onDeliver?.(payload);
    return {
      disposition: 'delivered',
      deliveredNow: true,
      queuedForMorning: false,
      dndActive,
      bypassedDnd: payload.bypassedDnd,
      channels,
      bufferedUpdateCount: 0,
      morningQueueSize: this.morningQueue.length,
      payload,
    };
  }

  async flushMorningBriefing(
    nowMs = this.now(),
    options: { onlyWhenAwake?: boolean } = {},
  ): Promise<FlushMorningBriefingResult> {
    if (this.morningQueue.length === 0) {
      return { flushed: false, reason: 'empty', pendingCount: 0 };
    }
    if (options.onlyWhenAwake !== false && this.isDndActive(nowMs)) {
      return { flushed: false, reason: 'still_in_dnd', pendingCount: this.morningQueue.length };
    }
    const items = this.morningQueue.splice(0, this.morningQueue.length);
    const pendingDecisionCards = items
      .map((item) => item.decisionCard)
      .filter((card): card is WaitingOnYouDecisionCardDto => card !== undefined);
    const channels = dedupeChannels(['zero_orb', ...this.connectedImChannels, ...items.flatMap((i) => i.channels)]);
    const summaryLines = items.map((item, idx) => {
      const tag = item.intent === 'waiting_on_you' ? '[Decision Needed] ' : '';
      const upd = item.aggregatedUpdateCount > 0 ? ` (+${item.aggregatedUpdateCount} updates)` : '';
      return `${idx + 1}. ${tag}${item.title}: ${item.summary}${upd}`;
    });
    const batch: MorningBriefingBatch = {
      batchId: `morning-${randomBytes(6).toString('hex')}`,
      generatedAt: nowMs,
      itemCount: items.length,
      items,
      pendingDecisionCards,
      channels,
      summaryText: `Morning Briefing (${items.length} item${items.length === 1 ? '' : 's'}):\n${summaryLines.join('\n')}`,
    };
    try {
      await this.onDeliverMorningBriefing?.(batch);
    } catch (err) {
      this.morningQueue.unshift(...items);
      throw err;
    }
    return { flushed: true, reason: 'flushed', pendingCount: 0, batch };
  }
}
