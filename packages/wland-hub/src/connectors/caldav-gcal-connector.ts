/**
 * Local CalDAV (iCloud / Fastmail / Nextcloud) + User-Owned Loopback PKCE Google Calendar
 * Connector for Hi0 Computer.
 *
 * Route C Compliance & Security Invariants:
 *  - Zero centralized third-party OAuth relay cloud; zero hardcoded stolen first-party
 *    OAuth Client IDs (user supplies own Google Cloud OAuth Client ID + loopback redirect).
 *  - Zero third-party npm dependencies (Node `node:crypto` + standard `fetch`).
 *  - Built-in optimistic concurrency (`etag` + `updatedAt` + normalized `attendees`) and
 *    `verifyEventSnapshotUnchanged(eventId, expectedSnapshot)` powering IndependentTrustReviewer's
 *    Just-In-Time pre-execution re-verification.
 */

import { createHash, randomBytes } from 'node:crypto';

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const GOOGLE_OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_CALENDAR_DEFAULT_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|\p{Cf}/gu;

export type CalendarConnectorErrorCode =
  | 'CALENDAR_SNAPSHOT_DRIFT_ABORTED'
  | 'GCAL_USER_CLIENT_ID_REQUIRED'
  | 'GCAL_LOOPBACK_REDIRECT_REQUIRED'
  | 'CALENDAR_HTTP_ERROR'
  | 'CALENDAR_INVALID_INPUT';

export type CalendarDriftReason = 'event_missing' | 'etag_changed' | 'updated_at_changed' | 'attendees_changed';

export interface CalendarEventSnapshot {
  eventId: string;
  etag: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  updatedAt?: string;
  attendees: string[];
  href?: string;
  untrustedTaint: true;
}

export interface CalendarEventExpectedSnapshot {
  eventId: string;
  etag: string;
  updatedAt?: string;
  attendees: readonly string[];
}

export interface CalendarSnapshotVerificationResult {
  unchanged: boolean;
  eventId: string;
  current: CalendarEventSnapshot | null;
  driftReasons: CalendarDriftReason[];
  addedAttendees: string[];
  removedAttendees: string[];
}

export class CalendarConnectorError extends Error {
  readonly code: CalendarConnectorErrorCode;
  readonly statusCode?: number;
  readonly verification?: CalendarSnapshotVerificationResult;

  constructor(
    code: CalendarConnectorErrorCode,
    message: string,
    options: { statusCode?: number; verification?: CalendarSnapshotVerificationResult } = {},
  ) {
    super(message);
    this.name = 'CalendarConnectorError';
    this.code = code;
    this.statusCode = options.statusCode;
    this.verification = options.verification;
  }
}

export interface CalendarEventWriteInput {
  eventId: string;
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  attendees?: readonly string[];
  sequence?: number;
}

export interface CalDavConfig {
  provider: 'caldav';
  calendarUrl: string;
  auth:
    | { type: 'basic'; username: string; password: string }
    | { type: 'bearer'; accessToken: string };
}

export interface GoogleCalendarPkceConfig {
  provider: 'google_calendar';
  clientId: string;
  redirectUri: string;
  calendarId?: string;
  accessToken?: string;
  scope?: string;
  apiBaseUrl?: string;
  tokenEndpoint?: string;
}

export type CalendarConnectorConfig = CalDavConfig | GoogleCalendarPkceConfig;

export interface CalDavGcalConnectorOptions {
  config: CalendarConnectorConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface GooglePkceAuthFlow {
  authorizationUrl: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  state: string;
  redirectUri: string;
}

export interface GooglePkceTokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  tokenType: string;
  scope?: string;
}

export function normalizeEtag(raw: string | null | undefined): string {
  return raw ? raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim() : '';
}

export function normalizeAttendeeList(attendees: readonly string[] | undefined): string[] {
  if (!attendees || attendees.length === 0) return [];
  const set = new Set<string>();
  for (const raw of attendees) {
    const cleaned = raw.replace(/^mailto:/i, '').trim().toLowerCase();
    if (cleaned) set.add(cleaned);
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function assertValidGooglePkceConfig(config: GoogleCalendarPkceConfig): void {
  const clientId = typeof config.clientId === 'string' ? config.clientId.trim() : '';
  if (!clientId || clientId.length < 8 || /^(?:placeholder|todo|changeme|none)$/i.test(clientId)) {
    throw new CalendarConnectorError(
      'GCAL_USER_CLIENT_ID_REQUIRED',
      'Route C requires a user-owned Google OAuth clientId; hardcoded or empty client IDs are forbidden.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(config.redirectUri);
  } catch {
    throw new CalendarConnectorError('GCAL_LOOPBACK_REDIRECT_REQUIRED', 'Route C requires a valid loopback redirectUri.');
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'http:' || !isLoopback || parsed.username || parsed.password) {
    throw new CalendarConnectorError(
      'GCAL_LOOPBACK_REDIRECT_REQUIRED',
      `Route C forbids external OAuth relays; redirectUri must target loopback HTTP, got '${parsed.origin}'.`,
    );
  }
}

export function createGoogleCalendarPkceAuthFlow(config: GoogleCalendarPkceConfig): GooglePkceAuthFlow {
  assertValidGooglePkceConfig(config);
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = randomBytes(16).toString('base64url');
  const authUrl = new URL(GOOGLE_OAUTH_AUTH_ENDPOINT);
  authUrl.searchParams.set('client_id', config.clientId.trim());
  authUrl.searchParams.set('redirect_uri', config.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', config.scope ?? GOOGLE_CALENDAR_DEFAULT_SCOPE);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);
  return {
    authorizationUrl: authUrl.toString(),
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
    state,
    redirectUri: config.redirectUri,
  };
}

export async function exchangeGoogleCalendarPkceCode(
  config: GoogleCalendarPkceConfig,
  input: { code: string; codeVerifier: string; fetchImpl?: typeof fetch },
): Promise<GooglePkceTokenResult> {
  assertValidGooglePkceConfig(config);
  const res = await (input.fetchImpl ?? fetch)(config.tokenEndpoint ?? GOOGLE_OAUTH_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId.trim(),
      code: input.code,
      code_verifier: input.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: config.redirectUri,
    }).toString(),
  });
  if (!res.ok) {
    throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `Google OAuth PKCE token exchange failed (${res.status})`, { statusCode: res.status });
  }
  const data = (await res.json()) as Record<string, unknown>;
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  if (!accessToken) {
    throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', 'Google OAuth PKCE token exchange returned no access_token');
  }
  return {
    accessToken,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : undefined,
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : undefined,
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
    scope: typeof data.scope === 'string' ? data.scope : undefined,
  };
}

function unescapeIcsText(raw: string): string {
  return raw.replace(HIDDEN_UNICODE_RE, '').replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

function escapeIcsText(raw: string): string {
  return raw.replace(/[\r\0]/g, '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function parseIcsDateTime(raw: string): string {
  const c = raw.trim();
  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(c);
  if (utc) return `${utc[1]}-${utc[2]}-${utc[3]}T${utc[4]}:${utc[5]}:${utc[6]}Z`;
  const loc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(c);
  if (loc) return `${loc[1]}-${loc[2]}-${loc[3]}T${loc[4]}:${loc[5]}:${loc[6]}`;
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(c);
  return d ? `${d[1]}-${d[2]}-${d[3]}` : c;
}

function formatIcsUtcTimestamp(isoOrIcs: string): string {
  const parsed = new Date(isoOrIcs);
  return Number.isNaN(parsed.getTime())
    ? isoOrIcs.replace(/[\r\n\0]/g, '')
    : parsed.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function parseIcsEvents(icsText: string, options: { etag?: string; href?: string } = {}): CalendarEventSnapshot[] {
  const lines = icsText.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events: CalendarEventSnapshot[] = [];
  let cur: { uid: string; summary: string; description?: string; location?: string; start: string; end: string; updatedAt?: string; attendees: string[] } | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      cur = { uid: '', summary: '', start: '', end: '', attendees: [] };
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur && cur.uid) {
        events.push({
          eventId: cur.uid,
          etag: normalizeEtag(options.etag),
          summary: cur.summary,
          description: cur.description,
          location: cur.location,
          start: cur.start,
          end: cur.end,
          updatedAt: cur.updatedAt,
          attendees: normalizeAttendeeList(cur.attendees),
          href: options.href,
          untrustedTaint: true,
        });
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const prop = (line.slice(0, colon).split(';')[0] ?? '').toUpperCase();
    const val = line.slice(colon + 1);
    if (prop === 'UID') cur.uid = unescapeIcsText(val).trim();
    else if (prop === 'SUMMARY') cur.summary = unescapeIcsText(val);
    else if (prop === 'DESCRIPTION') cur.description = unescapeIcsText(val);
    else if (prop === 'LOCATION') cur.location = unescapeIcsText(val);
    else if (prop === 'DTSTART') cur.start = parseIcsDateTime(val);
    else if (prop === 'DTEND') cur.end = parseIcsDateTime(val);
    else if (prop === 'LAST-MODIFIED' || (prop === 'DTSTAMP' && !cur.updatedAt)) cur.updatedAt = parseIcsDateTime(val);
    else if (prop === 'ATTENDEE') {
      const email = val.replace(/^mailto:/i, '').trim().toLowerCase();
      if (email) cur.attendees.push(email);
    }
  }
  return events;
}

export function serializeEventToIcs(event: CalendarEventWriteInput): string {
  const uid = event.eventId.replace(/[\r\n\0]/g, '').trim();
  if (!uid) throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'Calendar event requires eventId');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Hi0 Computer//CalDAV Connector//EN',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(uid)}`,
    `DTSTAMP:${formatIcsUtcTimestamp(new Date().toISOString())}`,
    `DTSTART:${formatIcsUtcTimestamp(event.start)}`,
    `DTEND:${formatIcsUtcTimestamp(event.end)}`,
    `SUMMARY:${escapeIcsText(event.summary)}`,
    ...(event.description !== undefined ? [`DESCRIPTION:${escapeIcsText(event.description)}`] : []),
    ...(event.location !== undefined ? [`LOCATION:${escapeIcsText(event.location)}`] : []),
    ...(event.sequence !== undefined ? [`SEQUENCE:${Math.max(0, Math.trunc(event.sequence))}`] : []),
    ...normalizeAttendeeList(event.attendees).map((email) => `ATTENDEE:mailto:${email}`),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function unescapeXml(xml: string): string {
  return xml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(?:13|x0*[dD]);/g, '\r')
    .replace(/&#(?:10|x0*[aA]);/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseCalDavMultiStatus(xml: string): Array<{ href: string; etag: string; calendarData?: string }> {
  const out: Array<{ href: string; etag: string; calendarData?: string }> = [];
  const respRe = /<(?:\w+:)?response\b[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = respRe.exec(xml)) !== null) {
    const block = match[1] ?? '';
    const hrefMatch = /<(?:\w+:)?href\b[^>]*>([\s\S]*?)<\/(?:\w+:)?href>/i.exec(block);
    const etagMatch = /<(?:\w+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:\w+:)?getetag>/i.exec(block);
    const dataMatch = /<(?:\w+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:\w+:)?calendar-data>/i.exec(block);
    const href = hrefMatch ? unescapeXml(hrefMatch[1] ?? '').trim() : '';
    const etag = etagMatch ? normalizeEtag(unescapeXml(etagMatch[1] ?? '')) : '';
    const calendarData = dataMatch ? unescapeXml(dataMatch[1] ?? '') : undefined;
    if (href || calendarData) out.push({ href, etag, calendarData });
  }
  return out;
}

export function compareCalendarEventSnapshot(
  expected: CalendarEventExpectedSnapshot,
  current: CalendarEventSnapshot | null,
): CalendarSnapshotVerificationResult {
  if (!current) {
    return {
      unchanged: false,
      eventId: expected.eventId,
      current: null,
      driftReasons: ['event_missing'],
      addedAttendees: [],
      removedAttendees: normalizeAttendeeList(expected.attendees),
    };
  }
  const driftReasons: CalendarDriftReason[] = [];
  if (normalizeEtag(expected.etag) !== normalizeEtag(current.etag)) driftReasons.push('etag_changed');
  if (expected.updatedAt !== undefined && expected.updatedAt !== (current.updatedAt ?? '')) {
    driftReasons.push('updated_at_changed');
  }
  const expectedSet = new Set(normalizeAttendeeList(expected.attendees));
  const currentSet = new Set(normalizeAttendeeList(current.attendees));
  const addedAttendees = [...currentSet].filter((a) => !expectedSet.has(a));
  const removedAttendees = [...expectedSet].filter((a) => !currentSet.has(a));
  if (addedAttendees.length > 0 || removedAttendees.length > 0) driftReasons.push('attendees_changed');
  return { unchanged: driftReasons.length === 0, eventId: expected.eventId, current, driftReasons, addedAttendees, removedAttendees };
}

export class CalDavGcalConnector {
  private readonly config: CalendarConnectorConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly eventHrefCache = new Map<string, string>();

  constructor(options: CalDavGcalConnectorOptions) {
    if (options.config.provider === 'google_calendar') assertValidGooglePkceConfig(options.config);
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS));
  }

  private buildAuthHeaders(): Record<string, string> {
    if (this.config.provider === 'caldav') {
      if (this.config.auth.type === 'basic') {
        const b64 = Buffer.from(`${this.config.auth.username}:${this.config.auth.password}`, 'utf8').toString('base64');
        return { Authorization: `Basic ${b64}` };
      }
      return { Authorization: `Bearer ${this.config.auth.accessToken}` };
    }
    if (!this.config.accessToken) {
      throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'Google Calendar connector requires an OAuth accessToken');
    }
    return { Authorization: `Bearer ${this.config.accessToken}` };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = { ...this.buildAuthHeaders(), ...(init.headers as Record<string, string>) };
      return await this.fetchImpl(url, { ...init, headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveSafeCalDavHref(rawHref: string): string {
    if (this.config.provider !== 'caldav') throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'Expected CalDAV provider');
    const base = new URL(this.config.calendarUrl.endsWith('/') ? this.config.calendarUrl : `${this.config.calendarUrl}/`);
    let resolved: URL;
    try {
      resolved = new URL(rawHref, base);
    } catch {
      throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'Invalid CalDAV event href');
    }
    if (
      (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
      resolved.origin !== base.origin ||
      resolved.username ||
      resolved.password
    ) {
      throw new CalendarConnectorError(
        'CALENDAR_INVALID_INPUT',
        `Cross-origin or credential-bearing CalDAV href blocked ('${resolved.origin}' !== '${base.origin}')`,
      );
    }
    return resolved.toString();
  }

  private resolveCalDavEventUrl(eventId: string, href?: string): string {
    const knownHref = href ?? this.eventHrefCache.get(eventId);
    return this.resolveSafeCalDavHref(knownHref ?? `${encodeURIComponent(eventId)}.ics`);
  }

  private parseGoogleEvent(raw: Record<string, unknown>): CalendarEventSnapshot {
    const startObj = raw.start as Record<string, unknown> | undefined;
    const endObj = raw.end as Record<string, unknown> | undefined;
    const attendees = (Array.isArray(raw.attendees) ? raw.attendees : [])
      .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>).email : ''))
      .filter((email): email is string => typeof email === 'string' && email.length > 0);
    return {
      eventId: String(raw.id ?? ''),
      etag: normalizeEtag(typeof raw.etag === 'string' ? raw.etag : ''),
      summary: typeof raw.summary === 'string' ? raw.summary.replace(HIDDEN_UNICODE_RE, '') : '',
      description: typeof raw.description === 'string' ? raw.description.replace(HIDDEN_UNICODE_RE, '') : undefined,
      location: typeof raw.location === 'string' ? raw.location.replace(HIDDEN_UNICODE_RE, '') : undefined,
      start: String(startObj?.dateTime ?? startObj?.date ?? ''),
      end: String(endObj?.dateTime ?? endObj?.date ?? ''),
      updatedAt: typeof raw.updated === 'string' ? raw.updated : undefined,
      attendees: normalizeAttendeeList(attendees),
      untrustedTaint: true,
    };
  }

  async discoverCalDavResources(): Promise<Array<{ href: string; etag: string }>> {
    if (this.config.provider !== 'caldav') throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'PROPFIND is CalDAV-only');
    const res = await this.request(this.config.calendarUrl, {
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
    });
    if (!res.ok && res.status !== 207) {
      throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `CalDAV PROPFIND failed (${res.status})`, { statusCode: res.status });
    }
    return parseCalDavMultiStatus(await res.text()).map(({ href, etag }) => ({
      href: href ? this.resolveSafeCalDavHref(href) : '',
      etag,
    }));
  }

  async listEvents(options: { timeMin?: string; timeMax?: string } = {}): Promise<CalendarEventSnapshot[]> {
    if (this.config.provider === 'caldav') {
      const range =
        options.timeMin || options.timeMax
          ? `<c:time-range${options.timeMin ? ` start="${formatIcsUtcTimestamp(options.timeMin)}"` : ''}${options.timeMax ? ` end="${formatIcsUtcTimestamp(options.timeMax)}"` : ''}/>`
          : '';
      const res = await this.request(this.config.calendarUrl, {
        method: 'REPORT',
        headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body:
          '<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
          `<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${range}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
      });
      if (!res.ok && res.status !== 207) {
        throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `CalDAV REPORT failed (${res.status})`, { statusCode: res.status });
      }
      const events: CalendarEventSnapshot[] = [];
      for (const entry of parseCalDavMultiStatus(await res.text())) {
        if (!entry.calendarData) continue;
        const safeHref = entry.href ? this.resolveSafeCalDavHref(entry.href) : undefined;
        for (const ev of parseIcsEvents(entry.calendarData, { etag: entry.etag, href: safeHref })) {
          if (safeHref) this.eventHrefCache.set(ev.eventId, safeHref);
          events.push(ev);
        }
      }
      return events;
    }

    const base = this.config.apiBaseUrl ?? GOOGLE_CALENDAR_API_BASE;
    const url = new URL(`${base}/calendars/${encodeURIComponent(this.config.calendarId ?? 'primary')}/events`);
    url.searchParams.set('singleEvents', 'true');
    if (options.timeMin) url.searchParams.set('timeMin', options.timeMin);
    if (options.timeMax) url.searchParams.set('timeMax', options.timeMax);
    const res = await this.request(url.toString(), { method: 'GET' });
    if (!res.ok) {
      throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `Google Calendar listEvents failed (${res.status})`, { statusCode: res.status });
    }
    const payload = (await res.json()) as { items?: Array<Record<string, unknown>> };
    return (payload.items ?? []).map((item) => this.parseGoogleEvent(item));
  }

  async getEvent(eventId: string, options: { href?: string } = {}): Promise<CalendarEventSnapshot | null> {
    if (this.config.provider === 'caldav') {
      const url = this.resolveCalDavEventUrl(eventId, options.href);
      const res = await this.request(url, { method: 'GET' });
      if (res.status === 404) return null;
      if (!res.ok) throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `CalDAV GET failed (${res.status})`, { statusCode: res.status });
      const events = parseIcsEvents(await res.text(), { etag: normalizeEtag(res.headers.get('etag')), href: url });
      const found = events.find((ev) => ev.eventId === eventId) ?? events[0] ?? null;
      if (found?.href) this.eventHrefCache.set(found.eventId, url);
      return found;
    }
    const base = this.config.apiBaseUrl ?? GOOGLE_CALENDAR_API_BASE;
    const url = `${base}/calendars/${encodeURIComponent(this.config.calendarId ?? 'primary')}/events/${encodeURIComponent(eventId)}`;
    const res = await this.request(url, { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `Google Calendar getEvent failed (${res.status})`, { statusCode: res.status });
    return this.parseGoogleEvent((await res.json()) as Record<string, unknown>);
  }

  /** Just-In-Time pre-execution re-verification powering IndependentTrustReviewer. */
  async verifyEventSnapshotUnchanged(
    eventId: string,
    expectedSnapshot: CalendarEventExpectedSnapshot,
    options: { href?: string } = {},
  ): Promise<CalendarSnapshotVerificationResult> {
    if (!normalizeEtag(expectedSnapshot.etag)) {
      throw new CalendarConnectorError('CALENDAR_INVALID_INPUT', 'expectedSnapshot.etag is required for JIT verification');
    }
    return compareCalendarEventSnapshot(
      { ...expectedSnapshot, eventId },
      await this.getEvent(eventId, { href: options.href }),
    );
  }

  async updateEvent(
    event: CalendarEventWriteInput,
    options: { expectedSnapshot: CalendarEventExpectedSnapshot; href?: string },
  ): Promise<CalendarEventSnapshot> {
    const verification = await this.verifyEventSnapshotUnchanged(
      event.eventId,
      options.expectedSnapshot,
      { href: options.href },
    );
    if (!verification.unchanged) {
      throw new CalendarConnectorError(
        'CALENDAR_SNAPSHOT_DRIFT_ABORTED',
        `Aborted calendar update for '${event.eventId}': snapshot drifted (${verification.driftReasons.join(', ')})`,
        { statusCode: 412, verification },
      );
    }

    const ifMatch = `"${normalizeEtag(options.expectedSnapshot.etag)}"`;
    if (this.config.provider === 'caldav') {
      const url = this.resolveCalDavEventUrl(event.eventId, options.href);
      const res = await this.request(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': ifMatch },
        body: serializeEventToIcs(event),
      });
      if (res.status === 412) {
        throw new CalendarConnectorError('CALENDAR_SNAPSHOT_DRIFT_ABORTED', `CalDAV PUT precondition failed (412) for '${event.eventId}'`, { statusCode: 412 });
      }
      if (!res.ok) throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `CalDAV PUT failed (${res.status})`, { statusCode: res.status });
      return {
        eventId: event.eventId,
        etag: normalizeEtag(res.headers.get('etag')) || normalizeEtag(options.expectedSnapshot.etag),
        summary: event.summary,
        description: event.description,
        location: event.location,
        start: event.start,
        end: event.end,
        updatedAt: new Date().toISOString(),
        attendees: normalizeAttendeeList(event.attendees),
        href: url,
        untrustedTaint: true,
      };
    }

    const base = this.config.apiBaseUrl ?? GOOGLE_CALENDAR_API_BASE;
    const url = `${base}/calendars/${encodeURIComponent(this.config.calendarId ?? 'primary')}/events/${encodeURIComponent(event.eventId)}`;
    const formatGcalTime = (val: string) => (/^\d{4}-\d{2}-\d{2}$/.test(val) ? { date: val } : { dateTime: val });
    const res = await this.request(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': ifMatch },
      body: JSON.stringify({
        summary: event.summary,
        description: event.description,
        location: event.location,
        start: formatGcalTime(event.start),
        end: formatGcalTime(event.end),
        attendees: normalizeAttendeeList(event.attendees).map((email) => ({ email })),
      }),
    });
    if (res.status === 412) {
      throw new CalendarConnectorError('CALENDAR_SNAPSHOT_DRIFT_ABORTED', `Google Calendar PUT precondition failed (412) for '${event.eventId}'`, { statusCode: 412 });
    }
    if (!res.ok) throw new CalendarConnectorError('CALENDAR_HTTP_ERROR', `Google Calendar PUT failed (${res.status})`, { statusCode: res.status });
    return this.parseGoogleEvent((await res.json()) as Record<string, unknown>);
  }
}
