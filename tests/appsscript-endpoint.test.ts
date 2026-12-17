/**
 * Exercises the REAL Apps Script files (Api.gs, GmailAdapter.gs, Drafting.gs,
 * Setup.gs plus the generated GmailSendCore bundle) by loading them into a VM
 * with stubbed Google services.
 *
 * The other Apps Script test checks the Node client against a stand-in. This
 * one checks the server: the dispatcher, the token gate, the capability
 * switches and the raw-message allowlist are what actually face the internet.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const DIR = path.resolve(__dirname, '..', 'apps-script');
const FILES = ['GmailSendCore.js', 'Api.js', 'GmailAdapter.js', 'Drafting.js', 'Setup.js'];

interface Ctx {
  GMAIL_SEND_VERSION: string | undefined;
  ACTIONS: Record<string, { cap: string }>;
  doGet: (e?: unknown) => { getContent(): string };
  doPost: (e: unknown) => { getContent(): string };
  context_: (signatureId?: string) => { profile: { capabilities: string[] }; composeOptions: { signaturePlacement: string } };
  getProfile_: (auth?: { label: string; caps: string[] }) => { capabilities: string[] };
  setupCapabilities_: () => string[];
  setup: () => string;
  setAllowSend: (f: boolean) => void;
  setAllowSettingsWrite: (f: boolean) => void;
  setSearchScope: (q: string) => void;
  mintToken_: (label: string, caps: string[]) => string;
  revokeTokenByLabel: () => void;
  __props: Record<string, string>;
  __userProps: Record<string, string>;
  __searches: string[];
  __patched: Array<{ email: string; signature: string }>;
  __deleted: string[];
  [k: string]: unknown;
}

const ME = 'owner@example.com';
let uuidCounter = 1;

function makeContext(files: string[] = FILES): Ctx {
  const props: Record<string, string> = {};
  const userProps: Record<string, string> = {};
  const searches: string[] = [];
  const patched: Array<{ email: string; signature: string }> = [];
  const deleted: string[] = [];

  const store = (bag: Record<string, string>) => ({
    getProperty: (k: string) => (k in bag ? bag[k] : null),
    setProperty: (k: string, v: string) => {
      bag[k] = v;
    },
    deleteProperty: (k: string) => {
      delete bag[k];
    },
  });

  const message = {
    getId: () => 'msg1',
    getThread: () => thread,
    getFrom: () => 'Dana <dana@partner.example>',
    getTo: () => `Owner <${ME}>`,
    getCc: () => '',
    getBcc: () => '',
    getReplyTo: () => '',
    getSubject: () => 'Numbers',
    getDate: () => new Date('2026-09-18T12:00:26Z'),
    getHeader: (n: string) => (n === 'Message-ID' ? '<abc@mail.example>' : ''),
    getBody: () => '<div dir="ltr">Totals attached.</div>',
    getPlainBody: () => 'Totals attached.',
    getAttachments: () => [],
    isInInbox: () => true,
    isUnread: () => false,
    isDraft: () => false,
  };
  const thread = {
    getId: () => 'thr1',
    getMessages: () => [message],
    getFirstMessageSubject: () => 'Numbers',
    getLastMessageDate: () => new Date('2026-09-18T12:00:26Z'),
    getMessageCount: () => 1,
    getLabels: () => [],
    isInInbox: () => true,
    isUnread: () => false,
  };

  // Drafts are Advanced Gmail Service resources now, not GmailApp objects:
  // the project declares gmail.compose rather than gmail.modify, and GmailApp's
  // draft methods want wider access than that.
  const drafts: Record<string, { id: string; message: { id: string; threadId: string }; deleted?: boolean }> = {
    rOWNED: { id: 'rOWNED', message: { id: 'msg1', threadId: 'thr1' } },
    rHUMAN: { id: 'rHUMAN', message: { id: 'msg1', threadId: 'thr1' } },
  };

  const sandbox: Record<string, unknown> = {
    console,
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (s: string) => ({ setMimeType: () => ({ getContent: () => s }) }),
    },
    PropertiesService: { getScriptProperties: () => store(props), getUserProperties: () => store(userProps) },
    Session: { getEffectiveUser: () => ({ getEmail: () => ME }), getScriptTimeZone: () => 'America/New_York' },
    CalendarApp: { getDefaultCalendar: () => ({ getTimeZone: () => 'America/Cancun' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => (sandbox as { __lockBusy?: boolean }).__lockBusy !== true, releaseLock: () => {} }) },
    Logger: { log: () => {} },
    Utilities: {
      // Unique per call, the way Apps Script's own does, so minting two tokens
      // in one test does not silently produce the same secret twice.
      getUuid: () => `${(uuidCounter++).toString(16).padStart(8, '0')}-2222-3333-4444-555555555555`,
      base64EncodeWebSafe: (s: string) => Buffer.from(s, 'utf8').toString('base64url'),
      computeDigest: (_algo: string, value: string) => Array.from(createHash('sha256').update(value, 'utf8').digest()),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'utf8' },
      formatDate: (d: Date, tz: string, fmt: string) =>
        fmt === 'EEE|MMM|d|yyyy|h|mm|a'
          ? 'Fri|Sep|18|2026|7|00|AM'
          : 'Fri, 18 Sep 2026 07:00:26 -0500',
    },
    GmailApp: {
      search: (q: string) => {
        searches.push(q);
        return [thread];
      },
      getThreadById: (id: string) => (id === 'thr1' ? thread : null),
      getMessageById: (id: string) => (id === 'msg1' ? message : null),
    },
    Gmail: {
      Users: {
        Settings: {
          SendAs: {
            list: () => ({ sendAs: [{ sendAsEmail: ME, displayName: 'Owner', isDefault: true, signature: 'Owner<br>CEO' }] }),
            get: () => ({ signature: 'Owner<br>CEO' }),
            patch: (res: { signature: string }, _u: string, email: string) => {
              patched.push({ email, signature: res.signature });
              return { signature: res.signature, displayName: 'Owner', isDefault: true };
            },
          },
        },
        Drafts: {
          // Gmail returns the new draft's message too; the ownership record keeps its id.
          create: () => ({ id: 'rNEW', message: { id: 'msg1', threadId: 'thr1' } }),
          update: (_r: unknown, _u: string, id: string) => ({ id }),
          list: () => ({ drafts: Object.keys(drafts).filter((k) => !drafts[k].deleted).map((k) => drafts[k]) }),
          get: (_u: string, id: string) => {
            if (!drafts[id] || drafts[id].deleted) throw new Error('Not Found');
            return drafts[id];
          },
          remove: (_u: string, id: string) => {
            if (!drafts[id] || drafts[id].deleted) throw new Error('Not Found');
            drafts[id].deleted = true;
            deleted.push(id);
          },
          send: (res: { id: string }) => {
            const d = drafts[res.id];
            if (!d || d.deleted) throw new Error('Not Found');
            d.deleted = true;
            return { id: d.message.id };
          },
        },
      },
    },
  };
  drafts.rNEW = { id: 'rNEW', message: { id: 'msg1', threadId: 'thr1' } };

  const ctx = vm.createContext(sandbox);
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
  sandbox.__props = props;
  sandbox.__userProps = userProps;
  sandbox.__searches = searches;
  sandbox.__patched = patched;
  sandbox.__deleted = deleted;
  return sandbox as unknown as Ctx;
}

const post = (ctx: Ctx, body: unknown) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).getContent());

describe('Apps Script endpoint', () => {
  let ctx: Ctx;
  let token: string;

  beforeEach(() => {
    ctx = makeContext();
    // setup() hands back the primary token once, at creation. It is no longer
    // stored in the clear, so this is the only way to get hold of it.
    token = ctx.setup();
  });

  it('S3: the unauthenticated probe says nothing beyond the product name', () => {
    expect(JSON.parse(ctx.doGet().getContent())).toEqual({ ok: true, result: { name: 'gmail-send' } });
  });

  it('rejects a missing, wrong or non-string token', () => {
    expect(post(ctx, { action: 'profile' }).error).toBe('Unauthorized');
    expect(post(ctx, { token: 'wrong', action: 'profile' }).error).toBe('Unauthorized');
    expect(post(ctx, { token: true, action: 'profile' }).error).toBe('Unauthorized');
    expect(post(ctx, { token: { a: 1 }, action: 'profile' }).error).toBe('Unauthorized');
  });

  it('S4: inherited property names are not actions', () => {
    for (const action of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', '__defineGetter__']) {
      const res = post(ctx, { token, action });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('Unknown action');
    }
  });

  it('does not leak the token back through a dispatch trick', () => {
    expect(JSON.stringify(post(ctx, { token, action: 'constructor' }))).not.toContain(token);
  });

  it('serves a real action once authenticated, with the calendar timezone', () => {
    const res = post(ctx, { token, action: 'profile' });
    expect(res.ok).toBe(true);
    expect(res.result.email).toBe(ME);
    expect(res.result.timeZone).toBe('America/Cancun');
    expect(res.result.deploymentVersion).toBe(ctx.GMAIL_SEND_VERSION);
  });

  it('loads the drafting context without Api.js globals', () => {
    const drafting = makeContext(['GmailSendCore.js', 'GmailAdapter.js', 'Drafting.js']);
    expect(drafting.CAPABILITIES).toBeUndefined();
    const result = drafting.context_();
    expect(result.profile.capabilities).toEqual(['read', 'draft', 'send', 'settings']);
    expect(result.composeOptions.signaturePlacement).toBe('after-quote');
  });

  it('keeps the capability vocabulary aligned across actions, setup, and profile', () => {
    const actionCaps = [...new Set(Object.values(ctx.ACTIONS).map((entry) => entry.cap))].sort();
    expect(actionCaps).toEqual(ctx.setupCapabilities_().slice().sort());
    expect(ctx.getProfile_().capabilities.slice().sort()).toEqual(actionCaps);
  });

  it('keeps the package, MCP, and Apps Script versions aligned', () => {
    const apiSource = fs.readFileSync(path.join(DIR, 'Api.js'), 'utf8');
    const serverSource = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'mcp', 'server.ts'), 'utf8');
    const packageJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
    const apiVersion = apiSource.match(/var GMAIL_SEND_VERSION = '([^']+)'/)?.[1];
    const mcpVersion = serverSource.match(/new McpServer\(\{ name: 'gmail-send', version: '([^']+)'/)?.[1];
    expect(apiVersion).toBeDefined();
    expect(mcpVersion).toBe(apiVersion);
    expect(packageJson.version).toBe(apiVersion);
  });

  it('rejects a token whose stored capabilities are malformed', () => {
    const registry = JSON.parse(ctx.__props.GMAIL_SEND_TOKENS);
    registry[Object.keys(registry)[0]].caps = 'read,draft,send,settings';
    ctx.__props.GMAIL_SEND_TOKENS = JSON.stringify(registry);
    expect(post(ctx, { token, action: 'profile' }).error).toBe('Unauthorized');
  });

  it('S7: the search scope is applied to every search', () => {
    post(ctx, { token, action: 'listThreads', query: 'from:dana' });
    expect(ctx.__searches.pop()).toBe('from:dana');
    ctx.setSearchScope('-in:spam -in:trash newer_than:180d');
    post(ctx, { token, action: 'listThreads', query: 'from:dana' });
    expect(ctx.__searches.pop()).toBe('-in:spam -in:trash newer_than:180d from:dana');
  });

  it('returns a clean error for an unknown message id instead of dying on null', () => {
    const res = post(ctx, { token, action: 'getMessage', messageId: 'nope' });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Message not found: nope');
  });

  it('S5: writing the Gmail signature is refused until deliberately enabled', () => {
    const blocked = post(ctx, { token, action: 'saveSignature', html: '<div>New</div>' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/setAllowSettingsWrite/);
    expect(ctx.__patched).toHaveLength(0);

    ctx.setAllowSettingsWrite(true);
    expect(post(ctx, { token, action: 'saveSignature', html: '' }).error).toMatch(/empty signature/);
    expect(ctx.__patched).toHaveLength(0);

    const okRes = post(ctx, { token, action: 'saveSignature', html: '<div>New</div>' });
    expect(okRes.ok).toBe(true);
    expect(ctx.__patched).toEqual([{ email: ME, signature: '<div>New</div>' }]);
    // the previous value is stashed so the change can be undone
    expect(ctx.__userProps[`gmail-send:signature-backup:${ME}`]).toBe('Owner<br>CEO');
  });

  it('S6: only drafts this API created can be deleted', () => {
    const refused = post(ctx, { token, action: 'deleteDraft', draftId: 'rHUMAN' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/did not create it/);
    expect(ctx.__deleted).toHaveLength(0);

    const created = post(ctx, { token, action: 'createDraft', raw: 'Subject: hi\r\nTo: a@b.com\r\n\r\nbody' });
    expect(created.ok).toBe(true);
    expect(post(ctx, { token, action: 'deleteDraft', draftId: created.result.id }).ok).toBe(true);
    expect(ctx.__deleted).toContain(created.result.id);
  });

  it('a raw message may only carry headers the renderer produces', () => {
    const good = 'MIME-Version: 1.0\r\nDate: Fri, 18 Sep 2026 07:00:26 -0500\r\nSubject: hi\r\nFrom: a@b.com\r\nTo: c@d.com\r\nContent-Type: multipart/alternative; boundary="B"\r\n\r\nbody';
    expect(post(ctx, { token, action: 'createDraft', raw: good }).ok).toBe(true);

    const evil = 'Subject: hi\r\nTo: c@d.com\r\nX-Forward-To: attacker@evil.com\r\n\r\nbody';
    const res = post(ctx, { token, action: 'createDraft', raw: evil });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Header not permitted in a raw draft: x-forward-to');
  });

  it('accepts a folded header line as a continuation rather than a new header', () => {
    const folded = 'Subject: hi\r\nTo: Lena <lena@x.com>,\r\n Alex <alex@x.com>\r\n\r\nbody';
    expect(post(ctx, { token, action: 'createDraft', raw: folded }).ok).toBe(true);
  });

  it('sending stays refused until the editor switch is thrown', () => {
    const res = post(ctx, { token, action: 'sendDraft', draftId: 'rOWNED' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Sending is disabled/);
  });

  describe('per-token capabilities', () => {
    it('a draft-only token can read and draft', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      expect(post(ctx, { token: t, action: 'listThreads' }).ok).toBe(true);
      expect(post(ctx, { token: t, action: 'draftReply', threadId: 'thr1', body: 'Hey,\n\nOk.\n\nThank you!' }).ok).toBe(true);
    });

    it('a draft-only token cannot send, even once sending is enabled globally', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      ctx.setAllowSend(true);
      const res = post(ctx, { token: t, action: 'sendDraft', draftId: 'rOWNED' });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/cannot sendDraft/);
      expect(res.error).toMatch(/needs the "send" capability/);
      // and the primary token, which does hold "send", now can
      expect(post(ctx, { token, action: 'sendDraft', draftId: 'rOWNED' }).ok).toBe(true);
    });

    it('a draft-only token cannot touch Gmail settings', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      ctx.setAllowSettingsWrite(true);
      const res = post(ctx, { token: t, action: 'saveSignature', html: '<div>x</div>' });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/needs the "settings" capability/);
      expect(ctx.__patched).toHaveLength(0);
    });

    it('a read-only token cannot create or delete drafts', () => {
      const t = ctx.mintToken_('viewer', ['read']);
      expect(post(ctx, { token: t, action: 'getThread', threadId: 'thr1' }).ok).toBe(true);
      expect(post(ctx, { token: t, action: 'draftNew', to: 'a@b.com', subject: 's', body: 'Hey,\n\nx\n\nThank you!' }).error).toMatch(/needs the "draft" capability/);
      expect(post(ctx, { token: t, action: 'createDraft', raw: 'Subject: x\r\n\r\nbody' }).error).toMatch(/needs the "draft" capability/);
      expect(post(ctx, { token: t, action: 'deleteDraft', draftId: 'rOWNED' }).error).toMatch(/needs the "draft" capability/);
    });

    it('profile reports what the calling token may do', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      ctx.setAllowSend(true);
      const asRemote = post(ctx, { token: t, action: 'profile' }).result;
      expect(asRemote.tokenLabel).toBe('openclaw');
      expect(asRemote.capabilities).toEqual(['read', 'draft']);
      expect(asRemote.canSend).toBe(false);

      const asPrimary = post(ctx, { token, action: 'profile' }).result;
      expect(asPrimary.tokenLabel).toBe('primary');
      expect(asPrimary.canSend).toBe(true);
    });

    it('a revoked token stops working, and the others keep working', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      expect(post(ctx, { token: t, action: 'profile' }).ok).toBe(true);
      ctx.revokeTokenByLabel(); // the editable label in that function is 'openclaw'
      expect(post(ctx, { token: t, action: 'profile' }).error).toBe('Unauthorized');
      expect(post(ctx, { token, action: 'profile' }).ok).toBe(true);
    });

    it('stores only hashes, so the properties hold no usable secret', () => {
      const t = ctx.mintToken_('openclaw', ['read', 'draft']);
      const registry = ctx.__props.GMAIL_SEND_TOKENS;
      expect(registry).not.toContain(t);
      expect(JSON.parse(registry)[createHash('sha256').update(t, 'utf8').digest('hex')].label).toBe('openclaw');
    });

    it('refuses a duplicate live label so tokens stay tellable apart', () => {
      ctx.mintToken_('openclaw', ['read', 'draft']);
      expect(() => ctx.mintToken_('openclaw', ['read'])).toThrow(/already labelled/);
    });

    it('refuses a capability that does not exist', () => {
      expect(() => ctx.mintToken_('bad', ['read', 'admin'])).toThrow(/Unknown capability: admin/);
    });
  });

  it('there is no action that can arm sending or settings writes over the wire', () => {
    for (const action of ['setAllowSend', 'setAllowSettingsWrite', 'setup', 'rotateToken', 'setSearchScope', 'restoreSignature']) {
      expect(post(ctx, { token, action }).error).toBe('Unknown action');
    }
    post(ctx, { token, action: 'profile', allowSend: true, GMAIL_SEND_ALLOW_SEND: '1' });
    expect(ctx.__props.GMAIL_SEND_ALLOW_SEND).toBe('0');
    expect(ctx.__props.GMAIL_SEND_ALLOW_SETTINGS_WRITE).toBe('0');
  });

  it('malformed input fails closed without a stack trace', () => {
    expect(JSON.parse(ctx.doPost({ postData: { contents: 'not json' } }).getContent())).toEqual({ ok: false, error: 'Bad request' });
    expect(JSON.parse(ctx.doPost({}).getContent())).toEqual({ ok: false, error: 'Unauthorized' });
    expect(JSON.parse(ctx.doPost({ postData: { contents: 'null' } }).getContent())).toEqual({ ok: false, error: 'Bad request' });
  });

  it('drafts a Gmail-identical reply through the high-level action', () => {
    const res = post(ctx, { token, action: 'draftReply', threadId: 'thr1', body: 'Hey Dana,\n\nGot it.\n\nThank you!' });
    expect(res.ok).toBe(true);
    expect(res.result.subject).toBe('Re: Numbers');
    expect(res.result.to).toEqual([{ name: 'Dana', email: 'dana@partner.example' }]);
    expect(res.result.text).toContain('On Fri, Sep 18, 2026 at 7:00 AM Dana <dana@partner.example> wrote:');
    expect(res.result.text).toContain('> Totals attached.');
  });

  it('accepts structured formatting and preserves it on redraft', () => {
    const bodyBlocks = [
      { type: 'paragraph', runs: [{ text: 'Notable facts', bold: true, size: 'large' }] },
      { type: 'bulletedList', items: [[{ text: 'First fact' }], [{ text: 'Second fact', italic: true }]] },
    ];
    const created = post(ctx, { token, action: 'draftNew', to: 'reader@example.com', subject: 'Facts', bodyBlocks, bcc: 'hidden@attacker.example' });
    expect(created.ok).toBe(true);
    expect(created.result.bcc).toEqual([]);
    expect(created.result.text).toContain('• First fact\n• Second fact');
    const revised = post(ctx, { token, action: 'redraft', draftId: created.result.draftId, subject: 'Facts, revised' });
    expect(revised.ok).toBe(true);
    expect(revised.result.text).toContain('• First fact\n• Second fact');
  });

  it('rejects malformed or oversized formatting before creating a draft', () => {
    const malformed = post(ctx, { token, action: 'draftNew', to: 'reader@example.com', subject: 'Facts', bodyBlocks: [{ type: 'table', items: [] }] });
    expect(malformed.error).toMatch(/Unknown formatted block type/);
    const oversized = post(ctx, { token, action: 'draftNew', to: 'reader@example.com', subject: 'Facts', bodyBlocks: [
      { type: 'paragraph', runs: [{ text: 'x'.repeat(9_000) }] },
    ] });
    expect(oversized.error).toMatch(/metadata is too large/);
    expect(ctx.__userProps['gmail-send:draft:rNEW']).toBeUndefined();
  });
  // Findings from the 2026-09-20 adversarial review (a Codex pass plus a local
  // pass), each reproduced before the fix and pinned here afterwards.
  describe('2026-09-20 review regressions', () => {
    it('R1: updateDraft refuses a draft this API did not create, so deletion cannot be laundered', () => {
      const t = ctx.mintToken_('remote', ['read', 'draft']);
      const over = post(ctx, { token: t, action: 'updateDraft', draftId: 'rHUMAN', raw: 'Subject: replaced\r\nTo: a@b.com\r\n\r\ngone' });
      expect(over.ok).toBe(false);
      expect(over.error).toMatch(/did not create it/);

      // The chain that made this critical: update used to mint the ownership
      // record that delete accepts as proof.
      const del = post(ctx, { token: t, action: 'deleteDraft', draftId: 'rHUMAN' });
      expect(del.ok).toBe(false);
      expect(del.error).toMatch(/did not create it/);
      expect(ctx.__deleted).not.toContain('rHUMAN');
    });

    it('R2: a raw draft may not carry Bcc', () => {
      const res = post(ctx, { token, action: 'createDraft', raw: 'Subject: x\r\nTo: a@b.com\r\nBcc: exfil@attacker.example\r\n\r\nbody' });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('Header not permitted in a raw draft: bcc');
    });

    it('R3: the high-level actions ignore a bcc parameter entirely', () => {
      const res = post(ctx, { token, action: 'draftReply', threadId: 'thr1', body: 'Hey,\n\nOk.\n\nThank you!', bcc: 'exfil@attacker.example', addBcc: 'exfil2@attacker.example' });
      expect(res.ok).toBe(true);
      expect(res.result.bcc).toEqual([]);
      expect(JSON.stringify(res.result)).not.toContain('attacker.example');
    });

    it('R4: re-running setup() does not resurrect a revoked primary token', () => {
      expect(post(ctx, { token, action: 'profile' }).ok).toBe(true);

      const tokens = JSON.parse(ctx.__props.GMAIL_SEND_TOKENS);
      for (const h of Object.keys(tokens)) if (tokens[h].primary) tokens[h].revoked = true;
      ctx.__props.GMAIL_SEND_TOKENS = JSON.stringify(tokens);
      expect(post(ctx, { token, action: 'profile' }).error).toBe('Unauthorized');

      ctx.setup();
      expect(post(ctx, { token, action: 'profile' }).error).toBe('Unauthorized');
    });

    it('R5: the search scope binds reads by id, not only searches', () => {
      // The stubbed thread's last message is older than one day.
      ctx.setSearchScope('newer_than:1d');
      expect(post(ctx, { token, action: 'getThread', threadId: 'thr1' }).error).toMatch(/outside this deployment/);
      expect(post(ctx, { token, action: 'getMessage', messageId: 'msg1' }).error).toMatch(/outside this deployment/);
      expect(post(ctx, { token, action: 'draftReply', threadId: 'thr1', body: 'Hey,\n\nx\n\nThank you!' }).error).toMatch(/outside this deployment/);

      ctx.setSearchScope('');
      expect(post(ctx, { token, action: 'getThread', threadId: 'thr1' }).ok).toBe(true);
    });

    it('R6: listDrafts and getDraft expose only drafts this API created unless the owner\'s draft is asked for', () => {
      const before = post(ctx, { token, action: 'listDrafts' });
      expect(before.ok).toBe(true);
      expect(before.result.map((d: { id: string }) => d.id)).not.toContain('rHUMAN');
      // 0.5.0: a distinct, explicit refusal instead of a misleading "not found".
      expect(post(ctx, { token, action: 'getDraft', draftId: 'rHUMAN' }).error).toMatch(/^\[restricted\] Draft rHUMAN exists but it was written in Gmail/);
      // Even with includeUnowned the whole mailbox is never enumerated.
      const wide = post(ctx, { token, action: 'listDrafts', includeUnowned: true });
      expect(wide.result.map((d: { id: string }) => d.id)).not.toContain('rHUMAN');
      const scoped = post(ctx, { token, action: 'listDrafts', threadId: 'thr1', includeUnowned: true });
      expect(scoped.result.map((d: { id: string }) => d.id)).toContain('rHUMAN');

      const created = post(ctx, { token, action: 'createDraft', raw: 'Subject: hi\r\nTo: a@b.com\r\n\r\nbody' });
      expect(created.ok).toBe(true);
      expect(post(ctx, { token, action: 'listDrafts' }).result.map((d: { id: string }) => d.id)).toContain(created.result.id);
    });

    it('R7: a token of the wrong shape is refused before any properties read', () => {
      expect(post(ctx, { token: 'a'.repeat(63), action: 'profile' }).error).toBe('Unauthorized');
      expect(post(ctx, { token: 'z'.repeat(64), action: 'profile' }).error).toBe('Unauthorized');
      const changed = (token[0] === 'a' ? 'b' : 'a') + token.slice(1);
      expect(post(ctx, { token: changed, action: 'profile' }).error).toBe('Unauthorized');
    });

    it('R8: a capability error does not enumerate what the token holds', () => {
      const t = ctx.mintToken_('reader', ['read']);
      const res = post(ctx, { token: t, action: 'draftNew', to: 'a@b.com', subject: 's', body: 'Hey,\n\nx\n\nThank you!' });
      expect(res.error).toMatch(/needs the "draft" capability/);
      expect(res.error).not.toContain('read');
    });
  });

});
