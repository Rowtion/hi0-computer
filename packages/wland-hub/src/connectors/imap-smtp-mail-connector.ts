/**
 * Local Pure-Node IMAP4rev1 + SMTP Mail Connector for Hi0 Computer.
 *
 * Route C / High-Privacy Design:
 *  - Zero third-party cloud relay dependencies; pure `node:net` / `node:tls` with pluggable
 *    `MailSocketFactory` for deterministic unit tests.
 *  - Read-only incremental UID cursor fetcher (`EXAMINE` + `BODY.PEEK[]`) + Draft `APPEND`.
 *  - Every fetched external email is wrapped in `<untrusted_external_email source="imap" uid="...">`
 *    with `untrustedTaint: true` and `allowUnverifiedMemoryWrite: false`.
 *  - Fail-Closed SMTP sending: throws `SMTP_SEND_REQUIRES_TRUST_APPROVAL` before opening any
 *    socket if `trustApprovalToken` is missing or fails verification.
 *  - Zero plaintext password/token logging; supports app passwords and user-provided XOAUTH2.
 */

import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const DEFAULT_MAIL_TIMEOUT_MS = 15_000;
const DEFAULT_FETCH_LIMIT = 25;
const MAX_FETCH_LIMIT = 100;
const MAX_BODY_CHARS = 32_000;
const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|\p{Cf}/gu;
const CLOSING_EMAIL_TAG_RE = /<\/\s*untrusted_external_email\s*>/gi;
const OPENING_EMAIL_TAG_RE = /<\s*untrusted_external_email\b[^>]*>/gi;
const HEADER_INJECTION_RE = /[\r\n\0]/;

export type MailConnectorErrorCode =
  | 'SMTP_SEND_REQUIRES_TRUST_APPROVAL'
  | 'MAIL_INVALID_INPUT'
  | 'MAIL_CONNECTION_ERROR'
  | 'MAIL_TIMEOUT'
  | 'IMAP_PROTOCOL_ERROR'
  | 'SMTP_PROTOCOL_ERROR';

export class MailConnectorError extends Error {
  readonly code: MailConnectorErrorCode;

  constructor(code: MailConnectorErrorCode, message: string) {
    super(message);
    this.name = 'MailConnectorError';
    this.code = code;
  }
}

export interface MailTransportSocket {
  write(data: string | Buffer): boolean;
  end(): void;
  destroy(error?: Error): void;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export interface MailSocketConnectOptions {
  protocol: 'imap' | 'smtp';
  host: string;
  port: number;
  secure: boolean;
  timeoutMs: number;
}

export type MailSocketFactory = (opts: MailSocketConnectOptions) => Promise<MailTransportSocket> | MailTransportSocket;
export type MailAuthConfig =
  | { type: 'password'; username: string; password: string }
  | { type: 'xoauth2'; username: string; accessToken: string };

export interface MailEndpointConfig {
  host: string;
  port: number;
  secure?: boolean;
  auth: MailAuthConfig;
}

export interface SmtpTrustApprovalVerificationInput {
  token: string;
  sessionId?: string;
  from: string;
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  bodySha256: string;
}

export type SmtpTrustApprovalVerifier = (
  input: SmtpTrustApprovalVerificationInput,
) => Promise<boolean | { approved: boolean; reason?: string }> | boolean | { approved: boolean; reason?: string };

export interface ImapSmtpMailConnectorOptions {
  imap: MailEndpointConfig;
  smtp?: MailEndpointConfig;
  socketFactory?: MailSocketFactory;
  verifyTrustApproval?: SmtpTrustApprovalVerifier;
  timeoutMs?: number;
}

export interface UntrustedFetchedEmail {
  uid: number;
  mailbox: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date?: string;
  messageId?: string;
  bodyText: string;
  wrappedForModel: string;
  untrustedTaint: true;
  allowUnverifiedMemoryWrite: false;
}

export interface ImapIncrementalFetchResult {
  mailbox: string;
  previousUidCursor: number;
  nextUidCursor: number;
  emails: UntrustedFetchedEmail[];
  containsUntrustedExternalContent: boolean;
  untrustedTaint: boolean;
  allowUnverifiedMemoryWrite: false;
}

export interface SaveDraftMailInput {
  from?: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  draftsMailbox?: string;
}

export interface SaveDraftMailResult {
  saved: true;
  draftsMailbox: string;
  messageId: string;
  byteLength: number;
}

export interface SendMailInput extends Omit<SaveDraftMailInput, 'draftsMailbox'> {
  bcc?: string[];
  sessionId?: string;
  trustApprovalToken?: string;
}

export interface SendMailResult {
  sent: true;
  messageId: string;
  acceptedRecipients: string[];
  sentAt: number;
  trustApprovalVerified: true;
}

export interface MailConnectorPublicStatus {
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapAuthType: MailAuthConfig['type'];
  smtpConfigured: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpTrustGateConfigured: boolean;
}

export function sanitizeUntrustedEmailContent(raw: string): string {
  return raw
    .replace(HIDDEN_UNICODE_RE, '')
    .replace(OPENING_EMAIL_TAG_RE, '&lt;untrusted_external_email&gt;')
    .replace(CLOSING_EMAIL_TAG_RE, '&lt;/untrusted_external_email&gt;')
    .replace(/\r\n/g, '\n')
    .slice(0, MAX_BODY_CHARS);
}

export function wrapUntrustedExternalEmail(input: {
  uid: number;
  mailbox: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date?: string;
  bodyText: string;
}): string {
  const safeMailbox = sanitizeUntrustedEmailContent(input.mailbox).replace(/["<>]/g, '');
  const lines = [
    `From: ${sanitizeUntrustedEmailContent(input.from)}`,
    `To: ${sanitizeUntrustedEmailContent(input.to)}`,
    ...(input.cc ? [`Cc: ${sanitizeUntrustedEmailContent(input.cc)}`] : []),
    ...(input.date ? [`Date: ${sanitizeUntrustedEmailContent(input.date)}`] : []),
    `Subject: ${sanitizeUntrustedEmailContent(input.subject)}`,
    '',
    sanitizeUntrustedEmailContent(input.bodyText),
  ];
  return `<untrusted_external_email source="imap" uid="${input.uid}" mailbox="${safeMailbox}">\n${lines.join('\n')}\n</untrusted_external_email>`;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 2) continue;
    out = out.split(secret).join('[REDACTED]');
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    if (b64.length >= 4) out = out.split(b64).join('[REDACTED]');
  }
  return out;
}

function assertCleanHeader(value: string, fieldName: string): string {
  if (HEADER_INJECTION_RE.test(value)) {
    throw new MailConnectorError('MAIL_INVALID_INPUT', `Invalid CRLF/NUL character in ${fieldName}`);
  }
  return value.trim();
}

function assertCleanEmail(raw: string, fieldName: string): string {
  const cleaned = assertCleanHeader(raw, fieldName);
  if (!/^[^\s<>@,;:"()]+@[^\s<>@,;:"()]+\.[^\s<>@,;:"()]+$/.test(cleaned)) {
    throw new MailConnectorError('MAIL_INVALID_INPUT', `Invalid email address in ${fieldName}`);
  }
  return cleaned;
}

function quoteImap(raw: string): string {
  return `"${assertCleanHeader(raw, 'IMAP parameter').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildXoauth2Token(username: string, accessToken: string): string {
  return Buffer.from(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64');
}

function buildRfc5322Message(input: {
  from: string;
  to: readonly string[];
  cc?: readonly string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
}): { messageId: string; raw: string } {
  const messageId = `<hi0-${Date.now()}-${randomBytes(6).toString('hex')}@${input.from.split('@')[1] ?? 'hi0.local'}>`;
  const headers = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    `From: ${assertCleanEmail(input.from, 'from')}`,
    `To: ${input.to.map((a) => assertCleanEmail(a, 'to')).join(', ')}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.map((a) => assertCleanEmail(a, 'cc')).join(', ')}`] : []),
    `Subject: ${assertCleanHeader(input.subject, 'subject')}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${assertCleanHeader(input.inReplyTo, 'inReplyTo')}`] : []),
    ...(input.references ? [`References: ${assertCleanHeader(input.references, 'references')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
  ];
  return { messageId, raw: `${headers.join('\r\n')}\r\n\r\n${input.text.replace(/\r?\n/g, '\r\n')}` };
}

function parseRfc5322Message(raw: string): { headers: Record<string, string>; bodyText: string } {
  const splitIdx = raw.indexOf('\r\n\r\n');
  const altIdx = splitIdx === -1 ? raw.indexOf('\n\n') : splitIdx;
  const headerBlock = altIdx === -1 ? raw : raw.slice(0, altIdx);
  const bodyRaw = altIdx === -1 ? '' : raw.slice(altIdx + (splitIdx === -1 ? 2 : 4));
  const headers: Record<string, string> = {};
  for (const line of headerBlock.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      if (!headers[key]) headers[key] = line.slice(colon + 1).trim();
    }
  }
  let bodyText = bodyRaw;
  const cte = (headers['content-transfer-encoding'] ?? '').toLowerCase();
  if (cte === 'base64') {
    try { bodyText = Buffer.from(bodyRaw.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { /* keep raw */ }
  } else if (cte === 'quoted-printable') {
    bodyText = bodyRaw.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
  return { headers, bodyText };
}

function createDefaultSocketFactory(): MailSocketFactory {
  return (opts: MailSocketConnectOptions): Promise<MailTransportSocket> =>
    new Promise((resolve, reject) => {
      const socket = opts.secure
        ? tls.connect({ host: opts.host, port: opts.port, servername: opts.host, rejectUnauthorized: true })
        : net.connect({ host: opts.host, port: opts.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new MailConnectorError('MAIL_TIMEOUT', `${opts.protocol.toUpperCase()} connect timeout`));
      }, opts.timeoutMs);
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new MailConnectorError('MAIL_CONNECTION_ERROR', err.message));
      };
      socket.once('error', onError);
      socket.once(opts.secure ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', onError);
        resolve(socket);
      });
    });
}

class SocketBufferReader {
  private buffer = Buffer.alloc(0);
  private closed = false;
  private socketError: Error | null = null;
  private waiters: Array<() => void> = [];
  private readonly socket: MailTransportSocket;
  private readonly timeoutMs: number;
  private readonly secrets: readonly string[];

  constructor(socket: MailTransportSocket, timeoutMs: number, secrets: readonly string[]) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.secrets = secrets;
    const wakeAll = () => { for (const wake of this.waiters.splice(0, this.waiters.length)) wake(); };
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      wakeAll();
    });
    socket.on('error', (err: Error) => { this.socketError = err; wakeAll(); });
    socket.on('close', () => { this.closed = true; wakeAll(); });
  }

  private waitForMore(): Promise<void> {
    if (this.socketError) {
      return Promise.reject(new MailConnectorError('MAIL_CONNECTION_ERROR', redactSecrets(this.socketError.message, this.secrets)));
    }
    if (this.closed) return Promise.reject(new MailConnectorError('MAIL_CONNECTION_ERROR', 'Mail socket closed unexpectedly'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new MailConnectorError('MAIL_TIMEOUT', `Mail read timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
      this.waiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  async readLine(): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\n');
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString('utf8').replace(/\r$/, '');
        this.buffer = this.buffer.subarray(idx + 1);
        return line;
      }
      await this.waitForMore();
    }
  }

  async readBytes(length: number): Promise<Buffer> {
    while (this.buffer.length < length) await this.waitForMore();
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  writeRaw(data: string | Buffer): void { this.socket.write(data); }
  close(): void { try { this.socket.end(); } catch { this.socket.destroy(); } }
}

interface ImapResponseRecord {
  untaggedLines: string[];
  literals: Array<{ headerLine: string; body: string }>;
}

class ImapSession {
  private readonly reader: SocketBufferReader;
  private readonly secrets: readonly string[];
  private tagCounter = 0;

  constructor(reader: SocketBufferReader, secrets: readonly string[]) {
    this.reader = reader;
    this.secrets = secrets;
  }

  async readGreeting(): Promise<void> {
    const line = await this.reader.readLine();
    if (!line.startsWith('* OK')) {
      throw new MailConnectorError('IMAP_PROTOCOL_ERROR', redactSecrets(`Unexpected IMAP greeting: ${line}`, this.secrets));
    }
  }

  async command(cmd: string): Promise<ImapResponseRecord> {
    const tag = `A${String((this.tagCounter += 1)).padStart(4, '0')}`;
    this.reader.writeRaw(`${tag} ${cmd}\r\n`);
    return this.readUntilTagged(tag);
  }

  async appendLiteral(mailbox: string, flags: string, payload: Buffer): Promise<ImapResponseRecord> {
    const tag = `A${String((this.tagCounter += 1)).padStart(4, '0')}`;
    this.reader.writeRaw(`${tag} APPEND ${quoteImap(mailbox)} (${flags}) {${payload.length}}\r\n`);
    const cont = await this.reader.readLine();
    if (!cont.startsWith('+')) {
      throw new MailConnectorError('IMAP_PROTOCOL_ERROR', redactSecrets(`IMAP APPEND rejected: ${cont}`, this.secrets));
    }
    this.reader.writeRaw(Buffer.concat([payload, Buffer.from('\r\n')]));
    return this.readUntilTagged(tag);
  }

  private async readUntilTagged(tag: string): Promise<ImapResponseRecord> {
    const untaggedLines: string[] = [];
    const literals: Array<{ headerLine: string; body: string }> = [];
    while (true) {
      const line = await this.reader.readLine();
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        if (!rest.startsWith('OK')) {
          throw new MailConnectorError('IMAP_PROTOCOL_ERROR', redactSecrets(`IMAP command failed: ${rest}`, this.secrets));
        }
        return { untaggedLines, literals };
      }
      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch) {
        const body = (await this.reader.readBytes(Number.parseInt(litMatch[1] ?? '0', 10))).toString('utf8');
        untaggedLines.push(`${line} ${await this.reader.readLine()}`.trim());
        literals.push({ headerLine: line, body });
      } else {
        untaggedLines.push(line);
      }
    }
  }
}

async function readSmtpReply(reader: SocketBufferReader, expectedCodes: readonly number[], secrets: readonly string[]): Promise<void> {
  const lines: string[] = [];
  let code = 0;
  while (true) {
    const line = await reader.readLine();
    lines.push(line);
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!match) throw new MailConnectorError('SMTP_PROTOCOL_ERROR', redactSecrets(`Malformed SMTP response: ${line}`, secrets));
    code = Number.parseInt(match[1] ?? '0', 10);
    if (match[2] === ' ') break;
  }
  if (!expectedCodes.includes(code)) {
    throw new MailConnectorError('SMTP_PROTOCOL_ERROR', redactSecrets(`Unexpected SMTP status ${code}: ${lines.join(' | ')}`, secrets));
  }
}

export class ImapSmtpMailConnector {
  private readonly imapConfig: MailEndpointConfig;
  private readonly smtpConfig?: MailEndpointConfig;
  private readonly socketFactory: MailSocketFactory;
  private readonly verifyTrustApproval?: SmtpTrustApprovalVerifier;
  private readonly timeoutMs: number;

  constructor(options: ImapSmtpMailConnectorOptions) {
    this.imapConfig = options.imap;
    this.smtpConfig = options.smtp;
    this.socketFactory = options.socketFactory ?? createDefaultSocketFactory();
    this.verifyTrustApproval = options.verifyTrustApproval;
    this.timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS));
  }

  getPublicStatus(): MailConnectorPublicStatus {
    return {
      imapHost: this.imapConfig.host,
      imapPort: this.imapConfig.port,
      imapSecure: this.imapConfig.secure !== false,
      imapAuthType: this.imapConfig.auth.type,
      smtpConfigured: Boolean(this.smtpConfig),
      smtpHost: this.smtpConfig?.host,
      smtpPort: this.smtpConfig?.port,
      smtpTrustGateConfigured: typeof this.verifyTrustApproval === 'function',
    };
  }

  private collectSecrets(cfg: MailEndpointConfig): string[] {
    if (cfg.auth.type === 'password') {
      const plainBlob = Buffer.from(`\0${cfg.auth.username}\0${cfg.auth.password}`, 'utf8').toString('base64');
      return [cfg.auth.password, plainBlob];
    }
    return [cfg.auth.accessToken, buildXoauth2Token(cfg.auth.username, cfg.auth.accessToken)];
  }

  private async openAuthenticatedImap(): Promise<{ reader: SocketBufferReader; imap: ImapSession }> {
    const secrets = this.collectSecrets(this.imapConfig);
    const socket = await this.socketFactory({
      protocol: 'imap', host: this.imapConfig.host, port: this.imapConfig.port,
      secure: this.imapConfig.secure !== false, timeoutMs: this.timeoutMs,
    });
    const reader = new SocketBufferReader(socket, this.timeoutMs, secrets);
    const imap = new ImapSession(reader, secrets);
    try {
      await imap.readGreeting();
      const authCmd =
        this.imapConfig.auth.type === 'password'
          ? `LOGIN ${quoteImap(this.imapConfig.auth.username)} ${quoteImap(this.imapConfig.auth.password)}`
          : `AUTHENTICATE XOAUTH2 ${buildXoauth2Token(this.imapConfig.auth.username, this.imapConfig.auth.accessToken)}`;
      await imap.command(authCmd);
      return { reader, imap };
    } catch (err) {
      reader.close();
      throw err;
    }
  }

  async fetchIncrementalSinceUid(options: { mailbox?: string; sinceUid?: number; limit?: number } = {}): Promise<ImapIncrementalFetchResult> {
    const mailbox = assertCleanHeader(options.mailbox ?? 'INBOX', 'mailbox');
    const sinceUid = Math.max(0, Math.trunc(options.sinceUid ?? 0));
    const limit = Math.max(1, Math.min(MAX_FETCH_LIMIT, Math.trunc(options.limit ?? DEFAULT_FETCH_LIMIT)));
    const { reader, imap } = await this.openAuthenticatedImap();
    try {
      await imap.command(`EXAMINE ${quoteImap(mailbox)}`);
      const searchRes = await imap.command(`UID SEARCH UID ${sinceUid + 1}:*`);
      const matchedUids = new Set<number>();
      for (const line of searchRes.untaggedLines) {
        const m = /^\*\s+SEARCH\s*(.*)$/i.exec(line);
        if (!m) continue;
        for (const tok of (m[1] ?? '').trim().split(/\s+/)) {
          const n = Number.parseInt(tok, 10);
          if (Number.isInteger(n) && n > sinceUid) matchedUids.add(n);
        }
      }
      const targetUids = [...matchedUids].sort((a, b) => a - b).slice(0, limit);
      const emails: UntrustedFetchedEmail[] = [];
      let nextUidCursor = sinceUid;

      if (targetUids.length > 0) {
        const fetchRes = await imap.command(`UID FETCH ${targetUids.join(',')} (UID BODY.PEEK[])`);
        for (let i = 0; i < fetchRes.literals.length; i += 1) {
          const entry = fetchRes.literals[i];
          if (!entry) continue;
          const uidMatch = /\bUID\s+(\d+)\b/i.exec(entry.headerLine);
          const uid = uidMatch ? Number.parseInt(uidMatch[1] ?? '0', 10) : (targetUids[i] ?? 0);
          const { headers, bodyText: rawBody } = parseRfc5322Message(entry.body);
          const from = sanitizeUntrustedEmailContent(headers.from ?? '');
          const to = sanitizeUntrustedEmailContent(headers.to ?? '');
          const cc = headers.cc ? sanitizeUntrustedEmailContent(headers.cc) : undefined;
          const subject = sanitizeUntrustedEmailContent(headers.subject ?? '(no subject)');
          const date = headers.date ? sanitizeUntrustedEmailContent(headers.date) : undefined;
          const messageId = headers['message-id'] ? sanitizeUntrustedEmailContent(headers['message-id']) : undefined;
          const bodyText = sanitizeUntrustedEmailContent(rawBody);
          if (uid > nextUidCursor) nextUidCursor = uid;
          emails.push({
            uid, mailbox, from, to, cc, subject, date, messageId, bodyText,
            wrappedForModel: wrapUntrustedExternalEmail({ uid, mailbox, from, to, cc, subject, date, bodyText }),
            untrustedTaint: true,
            allowUnverifiedMemoryWrite: false,
          });
        }
      }
      try { await imap.command('LOGOUT'); } catch { /* ignore teardown */ }
      return {
        mailbox, previousUidCursor: sinceUid, nextUidCursor, emails,
        containsUntrustedExternalContent: emails.length > 0,
        untrustedTaint: emails.length > 0,
        allowUnverifiedMemoryWrite: false,
      };
    } finally {
      reader.close();
    }
  }

  async saveDraft(input: SaveDraftMailInput): Promise<SaveDraftMailResult> {
    if (!Array.isArray(input.to) || input.to.length === 0) {
      throw new MailConnectorError('MAIL_INVALID_INPUT', 'Draft requires at least one recipient');
    }
    const draftsMailbox = assertCleanHeader(input.draftsMailbox ?? 'Drafts', 'draftsMailbox');
    const { messageId, raw } = buildRfc5322Message({
      from: input.from ?? this.imapConfig.auth.username,
      to: input.to, cc: input.cc, subject: input.subject, text: input.text,
      inReplyTo: input.inReplyTo, references: input.references,
    });
    const payload = Buffer.from(raw, 'utf8');
    const { reader, imap } = await this.openAuthenticatedImap();
    try {
      await imap.appendLiteral(draftsMailbox, '\\Draft', payload);
      try { await imap.command('LOGOUT'); } catch { /* ignore teardown */ }
      return { saved: true, draftsMailbox, messageId, byteLength: payload.length };
    } finally {
      reader.close();
    }
  }

  async sendMail(input: SendMailInput): Promise<SendMailResult> {
    const token = typeof input.trustApprovalToken === 'string' ? input.trustApprovalToken.trim() : '';
    if (!token || typeof this.verifyTrustApproval !== 'function') {
      throw new MailConnectorError(
        'SMTP_SEND_REQUIRES_TRUST_APPROVAL',
        !token
          ? 'SMTP send blocked (fail-closed): explicit trustApprovalToken is required.'
          : 'SMTP send blocked (fail-closed): no trust approval verifier is configured.',
      );
    }
    if (!this.smtpConfig) throw new MailConnectorError('MAIL_INVALID_INPUT', 'SMTP endpoint is not configured');
    if (!Array.isArray(input.to) || input.to.length === 0) {
      throw new MailConnectorError('MAIL_INVALID_INPUT', 'SMTP send requires at least one recipient');
    }

    const from = assertCleanEmail(input.from ?? this.smtpConfig.auth.username, 'from');
    const to = input.to.map((addr) => assertCleanEmail(addr, 'to'));
    const cc = (input.cc ?? []).map((addr) => assertCleanEmail(addr, 'cc'));
    const bcc = (input.bcc ?? []).map((addr) => assertCleanEmail(addr, 'bcc'));
    const subject = assertCleanHeader(input.subject, 'subject');
    const bodySha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');

    let verdict: boolean | { approved: boolean; reason?: string };
    try {
      verdict = await this.verifyTrustApproval({ token, sessionId: input.sessionId, from, to, cc, bcc, subject, bodySha256 });
    } catch {
      throw new MailConnectorError('SMTP_SEND_REQUIRES_TRUST_APPROVAL', 'SMTP send blocked (fail-closed): trust approval verification failed.');
    }
    if (typeof verdict === 'boolean' ? !verdict : verdict?.approved !== true) {
      const reason = typeof verdict === 'object' && verdict?.reason ? `: ${verdict.reason}` : '';
      throw new MailConnectorError('SMTP_SEND_REQUIRES_TRUST_APPROVAL', `SMTP send blocked (fail-closed): trust approval rejected${reason}`);
    }

    const secrets = this.collectSecrets(this.smtpConfig);
    const { messageId, raw } = buildRfc5322Message({ from, to, cc, subject, text: input.text, inReplyTo: input.inReplyTo, references: input.references });
    const allRecipients = [...to, ...cc, ...bcc];
    const socket = await this.socketFactory({
      protocol: 'smtp', host: this.smtpConfig.host, port: this.smtpConfig.port,
      secure: this.smtpConfig.secure !== false, timeoutMs: this.timeoutMs,
    });
    const reader = new SocketBufferReader(socket, this.timeoutMs, secrets);
    try {
      await readSmtpReply(reader, [220], secrets);
      reader.writeRaw('EHLO hi0.local\r\n');
      await readSmtpReply(reader, [250], secrets);
      const authLine =
        this.smtpConfig.auth.type === 'password'
          ? `AUTH PLAIN ${Buffer.from(`\0${this.smtpConfig.auth.username}\0${this.smtpConfig.auth.password}`, 'utf8').toString('base64')}`
          : `AUTH XOAUTH2 ${buildXoauth2Token(this.smtpConfig.auth.username, this.smtpConfig.auth.accessToken)}`;
      reader.writeRaw(`${authLine}\r\n`);
      await readSmtpReply(reader, [235], secrets);
      reader.writeRaw(`MAIL FROM:<${from}>\r\n`);
      await readSmtpReply(reader, [250], secrets);
      for (const recipient of allRecipients) {
        reader.writeRaw(`RCPT TO:<${recipient}>\r\n`);
        await readSmtpReply(reader, [250, 251], secrets);
      }
      reader.writeRaw('DATA\r\n');
      await readSmtpReply(reader, [354], secrets);
      reader.writeRaw(`${raw.replace(/(^|\r\n)\./g, '$1..')}\r\n.\r\n`);
      await readSmtpReply(reader, [250], secrets);
      reader.writeRaw('QUIT\r\n');
      try { await readSmtpReply(reader, [221], secrets); } catch { /* accepted at 250 */ }
      return { sent: true, messageId, acceptedRecipients: allRecipients, sentAt: Date.now(), trustApprovalVerified: true };
    } finally {
      reader.close();
    }
  }
}
