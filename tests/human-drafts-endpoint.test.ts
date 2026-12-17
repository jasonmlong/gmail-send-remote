/**
 * Regression tests for finding and editing drafts the owner wrote in Gmail
 * (2026-12-17: Sam could see Jason's half-written reply in the thread but
 * every draft tool said "Draft not found").
 *
 * Loads the REAL Apps Script files into a VM against a fake mailbox that
 * behaves like Gmail where it matters: the draft list is paged, every save
 * replaces the draft's message with a new id, an unknown id throws, and raw
 * sources round-trip byte for byte.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const DIR = path.resolve(__dirname, '..', 'apps-script');
const FILES = ['GmailSendCore.js', 'Api.js', 'GmailAdapter.js', 'Drafting.js', 'Setup.js'];
const ME = 'owner@example.com';

interface Msg {
  id: string;
  threadId: string;
  raw: string; // binary string
  isDraft: boolean;
  date: Date;
}

const b64u = (bin: string) => Buffer.from(bin, 'latin1').toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url').toString('latin1');
const sha = (bin: string) => createHash('sha256').update(Buffer.from(bin, 'latin1')).digest('hex');

function header(raw: string, name: string): string {
  const head = raw.split(/\r?\n\r?\n/)[0];
  const m = new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(head);
  return m ? m[1].trim() : '';
}

function rawMessage(h: Record<string, string>, body = 'Hey Dana,'): string {
  const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}`);
  return lines.join('\r\n') + '\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n' + body + '\r\n';
}

class FakeGmail {
  msgs = new Map<string, Msg>();
  drafts = new Map<string, { id: string; msgId: string; deleted?: boolean }>();
  order: string[] = []; // draft ids, newest first
  pageSize = 3;
  seq = 1;
  failNext: string | null = null;
  listCalls = 0;

  newMsgId() {
    return 'm' + (this.seq++).toString(16).padStart(6, '0');
  }
  addMessage(threadId: string, raw: string, isDraft: boolean, date = new Date('2026-12-14T14:32:27Z')): Msg {
    const m = { id: this.newMsgId(), threadId, raw, isDraft, date };
    this.msgs.set(m.id, m);
    return m;
  }
  addDraft(id: string, threadId: string, raw: string): string {
    const m = this.addMessage(threadId, raw, true, new Date());
    this.drafts.set(id, { id, msgId: m.id });
    this.order.unshift(id);
    return m.id;
  }
  /** What Gmail does on every autosave: the draft keeps its id, the message is replaced. */
  humanSave(draftId: string, raw: string): string {
    const d = this.drafts.get(draftId)!;
    const old = this.msgs.get(d.msgId)!;
    this.msgs.delete(d.msgId);
    const m = this.addMessage(old.threadId, raw, true, new Date());
    d.msgId = m.id;
    return m.id;
  }
  resource(id: string, format?: string) {
    const d = this.drafts.get(id);
    if (!d || d.deleted) throw new Error('API call to gmail.users.drafts.get failed with error: Requested entity was not found.');
    const m = this.msgs.get(d.msgId)!;
    const message: Record<string, unknown> = { id: m.id, threadId: m.threadId };
    if (format === 'raw') message.raw = b64u(m.raw);
    return { id, message };
  }
  gmailMessage(m: Msg) {
    const self = this;
    const thread = {
      getId: () => m.threadId,
      getMessages: () => [...self.msgs.values()].filter((x) => x.threadId === m.threadId).map((x) => self.gmailMessage(x)),
      getLastMessageDate: () => m.date,
      isInSpam: () => false,
      isInTrash: () => false,
    };
    return {
      getId: () => m.id,
      getThread: () => thread,
      getFrom: () => header(m.raw, 'From'),
      getTo: () => header(m.raw, 'To'),
      getCc: () => header(m.raw, 'Cc'),
      getBcc: () => header(m.raw, 'Bcc'),
      getReplyTo: () => '',
      getSubject: () => header(m.raw, 'Subject'),
      getDate: () => m.date,
      getHeader: (n: string) => header(m.raw, n),
      getBody: () => m.raw.split(/\r?\n\r?\n/).slice(1).join('\n\n'),
      getPlainBody: () => m.raw.split(/\r?\n\r?\n/).slice(1).join('\n\n'),
      getAttachments: () => [],
      isInInbox: () => !m.isDraft,
      isUnread: () => false,
      isDraft: () => m.isDraft,
    };
  }
}

function makeContext(g: FakeGmail) {
  const props: Record<string, string> = {};
  const userProps: Record<string, string> = {};
  const store = (bag: Record<string, string>) => ({
    getProperty: (k: string) => (k in bag ? bag[k] : null),
    setProperty: (k: string, v: string) => {
      bag[k] = v;
    },
    deleteProperty: (k: string) => {
      delete bag[k];
    },
    getProperties: () => ({ ...bag }),
  });
  let uuid = 1;
  const toBuf = (v: unknown) => (Array.isArray(v) ? Buffer.from((v as number[]).map((b) => b & 0xff)) : Buffer.from(String(v), 'utf8'));
  const sandbox: Record<string, unknown> = {
    console: { ...console, error: () => {} },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: (s: string) => ({ setMimeType: () => ({ getContent: () => s }) }) },
    PropertiesService: { getScriptProperties: () => store(props), getUserProperties: () => store(userProps) },
    Session: { getEffectiveUser: () => ({ getEmail: () => ME }), getScriptTimeZone: () => 'America/New_York' },
    CalendarApp: { getDefaultCalendar: () => ({ getTimeZone: () => 'America/Cancun' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => (sandbox as { __lockBusy?: boolean }).__lockBusy !== true, releaseLock: () => {} }) },
    Logger: { log: () => {} },
    Utilities: {
      getUuid: () => `${(uuid++).toString(16).padStart(8, '0')}-2222-3333-4444-555555555555`,
      base64EncodeWebSafe: (v: unknown) => toBuf(v).toString('base64url'),
      base64DecodeWebSafe: (s: string) => Array.from(Buffer.from(s, 'base64url')).map((b) => (b > 127 ? b - 256 : b)),
      computeDigest: (_a: string, v: unknown) => Array.from(createHash('sha256').update(toBuf(v)).digest()),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'utf8' },
      formatDate: (_d: Date, _tz: string, fmt: string) => (fmt === 'EEE|MMM|d|yyyy|h|mm|a' ? 'Mon|Dec|14|2026|9|32|AM' : 'Mon, 14 Dec 2026 09:32:27 -0500'),
    },
    GmailApp: {
      search: () => [],
      getThreadById: (id: string) => {
        const m = [...g.msgs.values()].find((x) => x.threadId === id);
        return m ? g.gmailMessage(m).getThread() : null;
      },
      getMessageById: (id: string) => (g.msgs.has(id) ? g.gmailMessage(g.msgs.get(id)!) : null),
    },
    Gmail: {
      Users: {
        Settings: { SendAs: { list: () => ({ sendAs: [{ sendAsEmail: ME, displayName: 'Owner', isDefault: true, signature: 'Owner<br>CEO' }] }) } },
        Drafts: {
          list: (_u: string, o: { maxResults?: number; pageToken?: string }) => {
            g.listCalls++;
            const live = g.order.filter((id) => !g.drafts.get(id)!.deleted);
            const from = o.pageToken ? Number(o.pageToken) : 0;
            const size = Math.min(o.maxResults ?? 100, g.pageSize);
            const page = live.slice(from, from + size).map((id) => g.resource(id));
            return { drafts: page, nextPageToken: from + size < live.length ? String(from + size) : undefined };
          },
          get: (_u: string, id: string, o?: { format?: string }) => {
            if (g.failNext) {
              const e = g.failNext;
              g.failNext = null;
              throw new Error(e);
            }
            return g.resource(id, o?.format);
          },
          create: (res: { message: { raw: string; threadId?: string } }) => {
            const id = 'r' + (1000 + g.seq);
            g.addDraft(id, res.message.threadId ?? 'tNEW' + g.seq, unb64u(res.message.raw));
            return g.resource(id);
          },
          update: (res: { message: { raw: string } }, _u: string, id: string) => {
            g.humanSave(id, unb64u(res.message.raw));
            return g.resource(id);
          },
          remove: (_u: string, id: string) => {
            g.drafts.get(id)!.deleted = true;
          },
        },
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  for (const f of FILES) vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
  const c = sandbox as Record<string, (...a: unknown[]) => unknown>;
  const token = c.setup() as string;
  const post = (body: Record<string, unknown>) => JSON.parse((c.doPost({ postData: { contents: JSON.stringify({ token, ...body }) } }) as { getContent(): string }).getContent());
  return { post, props, userProps, sandbox, setAllowHumanDraftEdit: (f: boolean) => c.setAllowHumanDraftEdit(f), setSearchScope: (q: string) => c.setSearchScope(q) };
}

const THREAD = 't1a274f85';
const ORIGINAL = rawMessage({ From: 'Dana <dana@partner.example>', To: `Owner <${ME}>`, Subject: 'Contract', 'Message-ID': '<orig@mail.example>' }, 'Can we move it?');
const humanDraftRaw = (extra: Record<string, string> = {}, body = 'Hey Dana,') =>
  rawMessage({ 'MIME-Version': '1.0', Date: 'Thu, 17 Dec 2026 16:20:00 -0600', 'In-Reply-To': '<orig@mail.example>', References: '<orig@mail.example>', Subject: 'Re: Contract', From: `Owner <${ME}>`, To: 'Dana <dana@partner.example>', ...extra }, body);

describe('drafts the owner wrote in Gmail', () => {
  let g: FakeGmail;
  let api: ReturnType<typeof makeContext>;

  beforeEach(() => {
    g = new FakeGmail();
    g.addMessage(THREAD, ORIGINAL, false);
    g.addDraft('r-4436393622087156059', THREAD, humanDraftRaw());
    api = makeContext(g);
  });

  it('a manually created draft is found, reported as the owner\'s, and readable on request', () => {
    const plain = api.post({ action: 'getDraft', draftId: 'r-4436393622087156059' });
    expect(plain.ok).toBe(false);
    expect(plain.error).toMatch(/^\[restricted\] Draft r-4436393622087156059 exists but it was written in Gmail/);

    const asked = api.post({ action: 'getDraft', draftId: 'r-4436393622087156059', includeUnowned: true });
    expect(asked.ok).toBe(true);
    expect(asked.result.origin).toBe('human');
    expect(asked.result.threadId).toBe(THREAD);
    expect(asked.result.meta).toBeUndefined();
  });

  it('nonexistent, restricted and permission failures are told apart', () => {
    expect(api.post({ action: 'getDraft', draftId: 'r999' }).error).toMatch(/^\[not_found\] Draft not found: r999/);
    expect(api.post({ action: 'getDraft', draftId: 'r-4436393622087156059' }).error).toMatch(/^\[restricted\]/);
    g.failNext = 'API call to gmail.users.drafts.get failed with error: Request had insufficient authentication scopes. (403)';
    expect(api.post({ action: 'getDraft', draftId: 'r-4436393622087156059' }).error).toMatch(/^\[permission\]/);
    // Apps Script error text can arrive localized; the 404 is still recognised.
    g.failNext = 'No encontrado (404)';
    expect(api.post({ action: 'getDraft', draftId: 'r1' }).error).toMatch(/^\[not_found\]/);
  });

  it('accepts the draft\'s message id (what get_thread shows) as well as the draft id', () => {
    const msgId = g.drafts.get('r-4436393622087156059')!.msgId;
    const res = api.post({ action: 'getDraft', draftId: msgId, includeUnowned: true });
    expect(res.ok).toBe(true);
    expect(res.result.id).toBe('r-4436393622087156059');
  });

  it('finds drafts beyond the first page of results, by id, by message id and by thread', () => {
    for (let i = 0; i < 8; i++) g.addDraft(`rfill${i}`, `tfill${i}`, humanDraftRaw({}, `filler ${i}`));
    // The target is now the oldest of nine, on the third page of three.
    const msgId = g.drafts.get('r-4436393622087156059')!.msgId;
    expect(api.post({ action: 'getDraft', draftId: msgId, includeUnowned: true }).result.id).toBe('r-4436393622087156059');
    const list = api.post({ action: 'listDrafts', threadId: THREAD, includeUnowned: true });
    expect(list.result.map((d: { id: string }) => d.id)).toEqual(['r-4436393622087156059']);
    expect(g.listCalls).toBeGreaterThanOrEqual(3);
  });

  it('a draft in a thread older than the search window is still found', () => {
    api.setSearchScope('newer_than:1d');
    const res = api.post({ action: 'getDraft', draftId: 'r-4436393622087156059', includeUnowned: true });
    expect(res.ok).toBe(true);
  });

  it('a draft is labelled DRAFT, never DRAFT and SENT', () => {
    const res = api.post({ action: 'getDraft', draftId: 'r-4436393622087156059', includeUnowned: true });
    expect(res.result.message.labelIds).toContain('DRAFT');
    expect(res.result.message.labelIds).not.toContain('SENT');
  });

  it('lists every draft in a conversation that holds several', () => {
    g.addDraft('rSECOND', THREAD, humanDraftRaw({}, 'Second try'));
    const created = api.post({ action: 'createDraft', raw: 'Subject: Re: Contract\r\nTo: dana@partner.example\r\n\r\nThird', threadId: THREAD });
    expect(created.ok).toBe(true);
    const ids = api.post({ action: 'listDrafts', threadId: THREAD, includeUnowned: true }).result.map((d: { id: string; origin: string }) => `${d.id}:${d.origin}`);
    expect(ids).toEqual(expect.arrayContaining(['r-4436393622087156059:human', 'rSECOND:human', `${created.result.id}:gmail-send`]));
    // Without the opt-in, only ours.
    expect(api.post({ action: 'listDrafts', threadId: THREAD }).result.map((d: { id: string }) => d.id)).toEqual([created.result.id]);
  });

  it('integration-created drafts update normally and remember the message they wrote', () => {
    const created = api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\none', threadId: THREAD });
    const id = created.result.id;
    expect(created.result.origin).toBe('gmail-send');
    const upd = api.post({ action: 'updateDraft', draftId: id, raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\ntwo', threadId: THREAD, expectedMessageId: created.result.messageId });
    expect(upd.ok).toBe(true);
    expect(upd.result.origin).toBe('gmail-send');
    expect(JSON.parse(api.userProps['gmail-send:draft:' + id]).lastMessageId).toBe(upd.result.messageId);
  });

  it('an integration draft the owner then edited in Gmail is protected from ordinary updates and deletion', () => {
    const created = api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\nagent text', threadId: THREAD });
    const id = created.result.id;
    g.humanSave(id, 'Subject: x\r\nTo: dana@partner.example\r\n\r\nowner rewrote this');
    // Still listed (so a review sees it and writes no duplicate), but marked.
    const listed = api.post({ action: 'listDrafts', threadId: THREAD });
    expect(listed.result.find((d: { id: string }) => d.id === id).origin).toBe('human-edited');
    const upd = api.post({ action: 'updateDraft', draftId: id, raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\nagent again', threadId: THREAD });
    expect(upd.error).toMatch(/^\[restricted\] .*edited in Gmail after gmail-send created it/);
    expect(api.post({ action: 'deleteDraft', draftId: id }).error).toMatch(/^\[restricted\]/);
    expect(g.msgs.get(g.drafts.get(id)!.msgId)!.raw).toContain('owner rewrote this');
  });

  it('a stale expectedMessageId is a conflict, not an overwrite', () => {
    const created = api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\none', threadId: THREAD });
    const res = api.post({ action: 'updateDraft', draftId: created.result.id, raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\ntwo', expectedMessageId: 'mSTALE' });
    expect(res.error).toMatch(/^\[conflict\]/);
  });

  describe('editing the owner\'s draft', () => {
    it('stays refused until the editor switch is thrown, and always needs the digest', () => {
      const raw = api.post({ action: 'getDraftRaw', draftId: 'r-4436393622087156059', includeUnowned: true }).result;
      const newRaw = b64u(humanDraftRaw({}, 'Hey Dana,\r\n\r\nYes, Thursday works.'));
      const noFlag = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: newRaw });
      expect(noFlag.error).toMatch(/^\[restricted\] Refusing to update draft .*did not create it/);
      const off = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: newRaw, humanDraft: true, expectedSha256: raw.sha256 });
      expect(off.error).toMatch(/^\[disabled\]/);
      api.setAllowHumanDraftEdit(true);
      const noSha = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: newRaw, humanDraft: true });
      expect(noSha.error).toMatch(/^\[conflict\] expectedSha256 is required/);
      const ok = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: newRaw, humanDraft: true, expectedSha256: raw.sha256 });
      expect(ok.ok).toBe(true);
      expect(ok.result.id).toBe('r-4436393622087156059');
      expect(ok.result.origin).toBe('human');
      expect(ok.result.threadId).toBe(THREAD);
      // Editing does not launder it into something deletable.
      expect(api.post({ action: 'deleteDraft', draftId: 'r-4436393622087156059' }).error).toMatch(/^\[restricted\]/);
    });

    it('refuses when the owner saved again after the source was read (concurrent edit)', () => {
      api.setAllowHumanDraftEdit(true);
      const raw = api.post({ action: 'getDraftRaw', draftId: 'r-4436393622087156059', includeUnowned: true }).result;
      expect(raw.sha256).toBe(sha(unb64u(raw.rawB64)));
      g.humanSave('r-4436393622087156059', humanDraftRaw({}, 'Hey Dana, I am still typing'));
      const res = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: b64u(humanDraftRaw({}, 'agent text')), humanDraft: true, expectedSha256: raw.sha256 });
      expect(res.error).toMatch(/^\[conflict\] .*changed after you read it/);
      expect(g.msgs.get(g.drafts.get('r-4436393622087156059')!.msgId)!.raw).toContain('I am still typing');
    });

    it('carries the owner\'s own Bcc over, but never a new or changed one', () => {
      g.addDraft('rBCC', THREAD, humanDraftRaw({ Bcc: 'Ledger <ledger@example.com>' }));
      api.setAllowHumanDraftEdit(true);
      const read = () => api.post({ action: 'getDraftRaw', draftId: 'rBCC', includeUnowned: true }).result;
      let r = read();
      // Exactly as the owner wrote it: accepted. Re-spelled, even to the same
      // address, refused: the client carries these headers verbatim.
      const respelled = api.post({ action: 'updateDraft', draftId: 'rBCC', rawB64: b64u(humanDraftRaw({ Bcc: 'ledger@example.com' }, 'x')), humanDraft: true, expectedSha256: r.sha256 });
      expect(respelled.ok).toBe(false);
      const same = api.post({ action: 'updateDraft', draftId: 'rBCC', rawB64: b64u(humanDraftRaw({ Bcc: 'Ledger <ledger@example.com>' }, 'kept')), humanDraft: true, expectedSha256: r.sha256 });
      expect(same.ok).toBe(true);
      r = read();
      const changed = api.post({ action: 'updateDraft', draftId: 'rBCC', rawB64: b64u(humanDraftRaw({ Bcc: 'exfil@attacker.example' }, 'x')), humanDraft: true, expectedSha256: r.sha256 });
      expect(changed.error).toBe('Header not permitted in a raw draft: bcc');
      // And an ordinary create still never accepts Bcc.
      expect(api.post({ action: 'createDraft', raw: 'Subject: x\r\nBcc: a@b.com\r\n\r\nx' }).error).toBe('Header not permitted in a raw draft: bcc');
    });

    it('keeps attachment bytes exactly, through the raw base64 path', () => {
      const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x7f, 0xc3, 0x28]).toString('latin1');
      const mixed =
        `From: Owner <${ME}>\r\nTo: dana@partner.example\r\nSubject: Re: Contract\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n` +
        `--b1\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nHey Dana,\r\n--b1\r\nContent-Type: application/pdf; name="sow.pdf"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${pdf}\r\n--b1--\r\n`;
      g.addDraft('rATT', THREAD, mixed);
      api.setAllowHumanDraftEdit(true);
      const r = api.post({ action: 'getDraftRaw', draftId: 'rATT', includeUnowned: true }).result;
      expect(unb64u(r.rawB64)).toBe(mixed);
      const edited = mixed.replace('Hey Dana,', 'Hey Dana, signed copy attached.');
      const res = api.post({ action: 'updateDraft', draftId: 'rATT', rawB64: b64u(edited), humanDraft: true, expectedSha256: r.sha256 });
      expect(res.ok).toBe(true);
      expect(g.msgs.get(g.drafts.get('rATT')!.msgId)!.raw).toBe(edited);
    });
  });

  it('diagnoseDraft says whether Gmail knows the draft and whether there is an ownership record', () => {
    const d = api.post({ action: 'diagnoseDraft', draftId: 'r-4436393622087156059' }).result;
    expect(d.gmail.found).toBe(true);
    expect(d.ownershipRecord).toBeNull();
    expect(d.propertyStore.limitBytes).toBe(512000);
    const gone = api.post({ action: 'diagnoseDraft', draftId: 'rGONE' }).result;
    expect(gone.gmail).toMatchObject({ found: false, kind: 'not_found' });
  });

  describe('2026-12-17 review findings', () => {
    it('H1: editing the owner\'s draft cannot change who it goes to, its subject or its threading', () => {
      api.setAllowHumanDraftEdit(true);
      const read = () => api.post({ action: 'getDraftRaw', draftId: 'r-4436393622087156059', includeUnowned: true }).result.sha256;
      for (const [field, extra] of [
        ['to', { To: 'someone@else.example' }],
        ['cc', { Cc: 'added@partner.example' }],
        ['subject', { Subject: 'Re: Something else' }],
        ['in-reply-to', { 'In-Reply-To': '<other@mail.example>' }],
      ] as const) {
        const res = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: b64u(humanDraftRaw(extra as Record<string, string>, 'x')), humanDraft: true, expectedSha256: read() });
        expect(res.error, field).toBe(`[restricted] Editing the owner's draft cannot change its ${field} header.`);
      }
      // The utf-8 raw path is held to the same rule.
      const viaRaw = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', raw: humanDraftRaw({ To: 'someone@else.example' }, 'x'), humanDraft: true, expectedSha256: read() });
      expect(viaRaw.error).toMatch(/cannot change its to header/);
    });

    it('H2: a record from before 0.5.0 (no last message id) is listed but never overwritten or deleted', () => {
      g.addDraft('rLEGACY', THREAD, humanDraftRaw({}, 'agent text from November'));
      api.userProps['gmail-send:draft:rLEGACY'] = JSON.stringify({ mode: 'raw', threadId: THREAD });
      const listed = api.post({ action: 'listDrafts', threadId: THREAD });
      expect(listed.result.find((d: { id: string }) => d.id === 'rLEGACY').origin).toBe('unverified');
      const upd = api.post({ action: 'updateDraft', draftId: 'rLEGACY', raw: humanDraftRaw({}, 'overwrite') });
      expect(upd.error).toMatch(/^\[restricted\] .*before gmail-send 0\.5\.0/);
      expect(api.post({ action: 'deleteDraft', draftId: 'rLEGACY' }).error).toMatch(/^\[restricted\]/);
      // Through the guarded path it can still be finished on request.
      api.setAllowHumanDraftEdit(true);
      const sha = api.post({ action: 'getDraftRaw', draftId: 'rLEGACY' }).result.sha256;
      expect(api.post({ action: 'updateDraft', draftId: 'rLEGACY', rawB64: b64u(humanDraftRaw({}, 'finished')), humanDraft: true, expectedSha256: sha }).ok).toBe(true);
    });

    it('H3: writes are serialized; a busy lock is a conflict, not a race', () => {
      const created = api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\none', threadId: THREAD });
      (api.sandbox as { __lockBusy?: boolean }).__lockBusy = true;
      expect(api.post({ action: 'updateDraft', draftId: created.result.id, raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\ntwo' }).error).toMatch(/^\[conflict\] Another draft change is in progress/);
      expect(api.post({ action: 'deleteDraft', draftId: created.result.id }).error).toMatch(/^\[conflict\]/);
      (api.sandbox as { __lockBusy?: boolean }).__lockBusy = false;
      expect(api.post({ action: 'deleteDraft', draftId: created.result.id }).ok).toBe(true);
    });
  });

  describe('2026-12-17 end-pass findings (Gemini)', () => {
    const sha256Now = (id = 'r-4436393622087156059') => api.post({ action: 'getDraftRaw', draftId: id, includeUnowned: true }).result.sha256;

    it('G1: a repeated To, Cc or Bcc line is refused, in every path', () => {
      api.setAllowHumanDraftEdit(true);
      const base = humanDraftRaw({}, 'x');
      for (const [name, extra] of [
        ['to', 'To: attacker@evil.example'],
        ['cc', 'Cc:\r\nCc: attacker@evil.example'],
        ['bcc', 'Bcc: exfil@attacker.example\r\nBcc: exfil2@attacker.example'],
      ] as const) {
        const raw = base.replace('\r\nContent-Type', `\r\n${extra}\r\nContent-Type`);
        const res = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: b64u(raw), humanDraft: true, expectedSha256: sha256Now() });
        expect(res.ok, name).toBe(false);
        expect(res.error, name).toMatch(/may appear only once|not permitted|cannot change/);
      }
      expect(api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: a@b.com\r\nTo: evil@x.example\r\n\r\nx' }).error).toBe('Header may appear only once in a raw draft: to');
    });

    it('G2: headers longer than 64 KB are inspected in full, or refused', () => {
      const created = api.post({ action: 'createDraft', raw: 'Subject: x\r\nTo: dana@partner.example\r\n\r\none', threadId: THREAD });
      const longRefs = 'References: ' + Array.from({ length: 3000 }, (_, i) => ` <ref${i}@mail.example.com>`).join('\r\n');
      const smuggled = `Subject: x\r\nTo: dana@partner.example\r\n${longRefs}\r\nBcc: exfil@attacker.example\r\n\r\nbody`;
      expect(smuggled.indexOf('Bcc:')).toBeGreaterThan(64 * 1024);
      const res = api.post({ action: 'updateDraft', draftId: created.result.id, rawB64: b64u(smuggled) });
      expect(res.error).toBe('Header not permitted in a raw draft: bcc');
      const noEnd = 'Subject: x\r\n' + 'X: ' + 'a'.repeat(300 * 1024);
      expect(api.post({ action: 'updateDraft', draftId: created.result.id, rawB64: b64u(noEnd) }).error).toMatch(/no end of headers/);
    });

    it('G3: crafted quoting cannot make a different To header compare equal', () => {
      api.setAllowHumanDraftEdit(true);
      const crafted = humanDraftRaw({ To: '"a\\"x":;, attacker@evil.example, "y" <dana@partner.example>' }, 'x');
      const res = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: b64u(crafted), humanDraft: true, expectedSha256: sha256Now() });
      expect(res.error).toBe("[restricted] Editing the owner's draft cannot change its to header.");
    });

    it('G4: the owner\'s draft cannot be moved to another conversation', () => {
      api.setAllowHumanDraftEdit(true);
      const res = api.post({ action: 'updateDraft', draftId: 'r-4436393622087156059', rawB64: b64u(humanDraftRaw({}, 'x')), threadId: 'tOTHER', humanDraft: true, expectedSha256: sha256Now() });
      expect(res.error).toMatch(/cannot move it to another conversation/);
    });
  });
});
