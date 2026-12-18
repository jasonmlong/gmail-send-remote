/**
 * Synthetic Gmail + Discord for the triage tests. Loads the REAL Apps Script
 * triage files into a VM. Every message, sender and id here is made up.
 */
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const DIR = path.resolve(__dirname, '..', 'apps-script-triage');
export const TRIAGE_FILES = ['TriageApi.js', 'Triage.js', 'TriageSetup.js'];
export const ME = 'owner@example.com';
export const BOT = '111111111111111111';
export const CATALINA = '222222222222222222';
export const JASON = '333333333333333333';
export const STRANGER = '444444444444444444';
export const CHANNEL = '555555555555555555';

export interface FakeMsg {
  id: string;
  threadId: string;
  labels: Set<string>;
  from: string;
  subject: string;
  snippet: string;
  date: number;
  history: number;
  headers: Record<string, string>;
  body: string;
  bodyType: string;
  attachments: string[];
}

export class FakeGmail {
  mailbox = ME;
  msgs = new Map<string, FakeMsg>();
  labels = [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'UNREAD', name: 'UNREAD', type: 'system' },
    { id: 'STARRED', name: 'STARRED', type: 'system' },
    { id: 'IMPORTANT', name: 'IMPORTANT', type: 'system' },
    { id: 'SPAM', name: 'SPAM', type: 'system' },
    { id: 'TRASH', name: 'TRASH', type: 'system' },
    { id: 'DRAFT', name: 'DRAFT', type: 'system' },
    { id: 'CATEGORY_PERSONAL', name: 'CATEGORY_PERSONAL', type: 'system' },
    { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', type: 'system' },
    { id: 'Label_1', name: 'Triage', type: 'user' },
    { id: 'Label_2', name: 'Triage/Newsletters', type: 'user' },
    { id: 'Label_3', name: 'Clients/Acme', type: 'user' },
    { id: 'Label_4', name: 'Triage/Draft ready', type: 'user' },
  ];
  seq = 0x100;
  failModify = new Set<string>();
  failGet = new Set<string>();
  calls: string[] = [];
  history = 1000;
  /** Runs right after a change lands and before the script rereads: a person acting in the gap. */
  afterChange: ((id: string) => void) | null = null;
  lastList: Record<string, unknown> | null = null;
  /** How body data comes back: Apps Script's advanced service gives signed byte arrays; REST gives base64url. */
  bodyEncoding: 'bytes' | 'base64url' | 'base64url-unpadded' = 'bytes';

  add(threadId: string, labels: string[], from: string, subject: string, snippet = 'hello', date = Date.UTC(2026, 11, 1), extra: { headers?: Record<string, string>; body?: string; bodyType?: string; attachments?: string[] } = {}): string {
    const id = 'm' + (this.seq++).toString(16).padStart(15, '0');
    this.msgs.set(id, { id, threadId, labels: new Set(labels), from, subject, snippet, date, history: ++this.history, headers: extra.headers ?? {}, body: extra.body ?? 'Hello there.', bodyType: extra.bodyType ?? 'text/plain', attachments: extra.attachments ?? [] });
    return id;
  }
  /** What a person does in Gmail: change labels, which moves the message's historyId. */
  touch(id: string, add: string[] = [], remove: string[] = []): void {
    const m = this.msgs.get(id)!;
    for (const l of add) m.labels.add(l);
    for (const l of remove) m.labels.delete(l);
    m.history = ++this.history;
  }
  private changed(m: FakeMsg): void {
    m.history = ++this.history;
    if (this.afterChange) this.afterChange(m.id);
  }
  labelsOf(id: string): string[] {
    return [...this.msgs.get(id)!.labels].sort();
  }
  private notFound(): never {
    throw new Error('API call to gmail.users.messages.get failed with error: Requested entity was not found. (404)');
  }
  private encodeBody(text: string): unknown {
    const buf = Buffer.from(text, 'utf8');
    if (this.bodyEncoding === 'bytes') return Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
    const b64 = buf.toString('base64url');
    return this.bodyEncoding === 'base64url-unpadded' ? b64.replace(/=+$/, '') : b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
  }
  private resource(m: FakeMsg, full = false) {
    const headers = [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }, { name: 'Date', value: new Date(m.date).toUTCString() }];
    if (full) for (const [name, value] of Object.entries(m.headers)) headers.push({ name, value });
    const payload: Record<string, unknown> = { headers };
    if (full) {
      payload.mimeType = 'multipart/mixed';
      payload.parts = [
        { mimeType: m.bodyType, filename: '', body: { data: this.encodeBody(m.body) } },
        ...m.attachments.map((f, i) => ({ mimeType: 'application/pdf', filename: f, body: { attachmentId: 'att-' + i } })),
      ];
    }
    return { id: m.id, threadId: m.threadId, labelIds: [...m.labels], snippet: m.snippet, internalDate: String(m.date), historyId: String(m.history), payload };
  }
  service() {
    const g = this;
    return {
      Users: {
        getProfile: () => ({ emailAddress: g.mailbox }),
        Labels: {
          list: () => ({ labels: g.labels.map((l) => ({ ...l })) }),
          get: (_u: string, id: string) => {
            const l = g.labels.find((x) => x.id === id)!;
            const with_ = [...g.msgs.values()].filter((m) => m.labels.has(id));
            // Like Gmail's JSON, zero counts are left out.
            const counts: Record<string, number> = { messagesTotal: with_.length, messagesUnread: with_.filter((m) => m.labels.has('UNREAD')).length, threadsTotal: new Set(with_.map((m) => m.threadId)).size, threadsUnread: 0 };
            return { ...l, ...Object.fromEntries(Object.entries(counts).filter(([, v]) => v !== 0)) };
          },
        },
        Messages: {
          list: (_u: string, o: { q?: string; maxResults?: number; pageToken?: string; includeSpamTrash?: boolean; labelIds?: string[] }) => {
            g.lastList = o;
            let all = [...g.msgs.values()].filter((m) => !m.labels.has('DRAFT')).sort((a, b) => b.date - a.date);
            if (!o.includeSpamTrash) all = all.filter((m) => !m.labels.has('SPAM') && !m.labels.has('TRASH'));
            if (o.q?.includes('in:spam')) all = all.filter((m) => m.labels.has('SPAM'));
            const cat = /category:(\w+)/.exec(o.q ?? '');
            if (cat) all = all.filter((m) => m.labels.has('CATEGORY_' + cat[1].toUpperCase()));
            if (o.labelIds) all = all.filter((m) => o.labelIds!.every((l) => m.labels.has(l)));
            const from = o.pageToken ? Number(o.pageToken) : 0;
            const size = o.maxResults ?? 100;
            const page = all.slice(from, from + size);
            return { messages: page.map((m) => ({ id: m.id, threadId: m.threadId })), nextPageToken: from + size < all.length ? String(from + size) : undefined, resultSizeEstimate: all.length };
          },
          get: (_u: string, id: string, o?: { format?: string }) => {
            g.calls.push('get:' + id);
            if (g.failGet.has(id)) throw new Error('Backend Error (500)');
            const m = g.msgs.get(id);
            if (!m) g.notFound();
            return g.resource(m, o?.format === 'full');
          },
          modify: (res: { addLabelIds?: string[]; removeLabelIds?: string[] }, _u: string, id: string) => {
            g.calls.push('modify:' + id);
            if (g.failModify.has(id)) throw new Error('API call to gmail.users.messages.modify failed with error: Backend Error (500)');
            const m = g.msgs.get(id);
            if (!m) g.notFound();
            for (const l of res.addLabelIds ?? []) m.labels.add(l);
            for (const l of res.removeLabelIds ?? []) m.labels.delete(l);
            g.changed(m);
            return g.resource(m);
          },
          trash: (_u: string, id: string) => {
            g.calls.push('trash:' + id);
            const m = g.msgs.get(id);
            if (!m) g.notFound();
            m.labels.add('TRASH');
            m.labels.delete('INBOX');
            m.labels.delete('SPAM');
            g.changed(m);
            return g.resource(m);
          },
          untrash: (_u: string, id: string) => {
            g.calls.push('untrash:' + id);
            const m = g.msgs.get(id);
            if (!m) g.notFound();
            m.labels.delete('TRASH');
            g.changed(m);
            return g.resource(m);
          },
          remove: () => {
            throw new Error('permanent delete must never be called');
          },
          delete: () => {
            throw new Error('permanent delete must never be called');
          },
          batchDelete: () => {
            throw new Error('permanent delete must never be called');
          },
          send: () => {
            throw new Error('send must never be called');
          },
        },
        Threads: {
          get: (_u: string, tid: string) => ({ id: tid, messages: [...g.msgs.values()].filter((m) => m.threadId === tid).map((m) => ({ id: m.id, labelIds: [...m.labels], internalDate: String(m.date) })) }),
          modify: () => {
            throw new Error('thread-level changes must never be used');
          },
          trash: () => {
            throw new Error('thread-level changes must never be used');
          },
        },
      },
    };
  }
}

interface DiscordMsg {
  id: string;
  channel_id: string;
  author: { id: string; bot?: boolean };
  type: number;
  content: string;
  embeds?: unknown[];
  timestamp: string;
  edited_timestamp?: string | null;
  message_reference?: { message_id: string };
}

export class FakeDiscord {
  msgs: DiscordMsg[] = [];
  seq = 900000000000000000n;
  status = 200;
  post(author: string, content: string, opts: { bot?: boolean; replyTo?: string; at?: Date; channel?: string } = {}): string {
    const id = String(this.seq++);
    const channel = opts.channel ?? CHANNEL;
    this.msgs.push({ id, channel_id: channel, author: { id: author, bot: opts.bot }, type: opts.replyTo ? 19 : 0, content, embeds: [], timestamp: (opts.at ?? new Date()).toISOString(), edited_timestamp: null, message_reference: opts.replyTo ? { type: 0, message_id: opts.replyTo, channel_id: channel } : undefined });
    return id;
  }
  edit(id: string, content?: string): void {
    const m = this.msgs.find((x) => x.id === id)!;
    if (content !== undefined) m.content = content;
    m.edited_timestamp = new Date().toISOString();
  }
  card(content: string): string {
    return this.post(BOT, content, { bot: true });
  }
  reply(cardId: string, author: string, content: string, at?: Date): string {
    return this.post(author, content, { replyTo: cardId, at });
  }
  userAgents: string[] = [];
  fetch(url: string, opts?: { headers?: Record<string, string> }) {
    this.userAgents.push(opts?.headers?.['User-Agent'] ?? '');
    const resp = (code: number, body: unknown) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
    if (this.status !== 200) return resp(this.status, { message: 'error' });
    const one = /\/channels\/(\d+)\/messages\/(\d+)$/.exec(url);
    if (one) {
      const m = this.msgs.find((x) => x.channel_id === one[1] && x.id === one[2]);
      return m ? resp(200, m) : resp(404, { message: 'Unknown Message' });
    }
    const list = /\/channels\/(\d+)\/messages\?after=(\d+)&limit=(\d+)$/.exec(url);
    if (list) {
      const after = BigInt(list[2]);
      const page = this.msgs.filter((x) => x.channel_id === list[1] && BigInt(x.id) > after).slice(0, Number(list[3]));
      return resp(200, page.reverse());
    }
    return resp(404, {});
  }
}

export interface TriageHooks {
  onLock?: () => void;
  failSet?: (key: string) => boolean;
}

export function makeTriage(g: FakeGmail, d: FakeDiscord, props: Record<string, string> = {}) {
  const hooks: TriageHooks = {};
  const bag: Record<string, string> = {
    GMAIL_TRIAGE_DISCORD_BOT_TOKEN: 'fake-bot-token',
    GMAIL_TRIAGE_DISCORD_CHANNEL_ID: CHANNEL,
    GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID: BOT,
    GMAIL_TRIAGE_CATALINA_DISCORD_ID: CATALINA,
    ...props,
  };
  const store = {
    getProperty: (k: string) => (k in bag ? bag[k] : null),
    setProperty: (k: string, v: string) => {
      // Apps Script refuses a value over 9 KB.
      if (k.length + v.length > 9 * 1024) throw new Error('Argument too large: value');
      if (hooks.failSet && hooks.failSet(k)) throw new Error('Service invoked too many times: properties');
      bag[k] = v;
    },
    deleteProperty: (k: string) => {
      delete bag[k];
    },
    getProperties: () => ({ ...bag }),
  };
  let uuid = 1;
  const toBuf = (v: unknown) => (Array.isArray(v) ? Buffer.from((v as number[]).map((b) => b & 0xff)) : Buffer.from(String(v), 'utf8'));
  const logs: string[] = [];
  const sandbox: Record<string, unknown> = {
    console: { log: (s: string) => logs.push(s), error: (s: string) => logs.push(s) },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: (s: string) => ({ setMimeType: () => ({ getContent: () => s }) }) },
    PropertiesService: { getScriptProperties: () => store },
    Session: { getEffectiveUser: () => ({ getEmail: () => g.mailbox }) },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (hooks.onLock) hooks.onLock();
          return true;
        },
        releaseLock: () => {},
      }),
    },
    Logger: { log: (s: string) => logs.push(String(s)) },
    Utilities: {
      getUuid: () => `${(uuid++).toString(16).padStart(8, '0')}-2222-3333-4444-555555555555`,
      computeDigest: (_a: string, v: unknown) => Array.from(createHash('sha256').update(toBuf(v)).digest()),
      computeHmacSha256Signature: (v: string, k: string) => Array.from(createHmac('sha256', k).update(v).digest()),
      // Strict like the real one: a string only, padded to a multiple of 4.
      base64DecodeWebSafe: (s: unknown) => {
        if (typeof s !== 'string' || s.length % 4 !== 0) throw new Error('Could not decode string.');
        return Array.from(Buffer.from(s, 'base64url')).map((b) => (b > 127 ? b - 256 : b));
      },
      newBlob: (bytes: number[]) => ({ getDataAsString: () => Buffer.from(bytes.map((b) => b & 0xff)).toString('utf8') }),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'utf8' },
    },
    UrlFetchApp: { fetch: (url: string, o: { headers?: Record<string, string> }) => d.fetch(url, o) },
    Gmail: g.service(),
  };
  const ctx = vm.createContext(sandbox);
  for (const f of TRIAGE_FILES) vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
  const c = sandbox as Record<string, (...a: unknown[]) => unknown>;
  c.setupTriage();
  // Mint a token by hand (mintTriageToken only logs it).
  c.mintTriageToken();
  const token = logs.map((l) => l.trim()).find((l) => /^[0-9a-f]{64}$/.test(l))!;
  const post = (body: Record<string, unknown>, tok = token) => JSON.parse((c.doPost({ postData: { contents: JSON.stringify({ token: tok, ...body }) } }) as { getContent(): string }).getContent());
  return {
    post,
    hooks,
    props: bag,
    logs,
    token,
    run: (fn: string) => c[fn](),
    setMode: (m: 'off' | 'dry-run' | 'live') => (m === 'off' ? c.triageEmergencyOff() : m === 'live' ? c.triageEnableLive() : c.triageDryRunOnly()),
  };
}
