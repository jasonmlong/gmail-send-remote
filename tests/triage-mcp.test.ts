/**
 * The gmail-triage MCP server end to end: real tool calls, real Apps Script
 * code (in a VM, against a synthetic mailbox), a synthetic Discord.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/mcp/server.js';
import { buildTriageServer, createTriageService } from '../src/mcp/triage-server.js';
import { TriageClient } from '../src/triage/client.js';
import type { TriageConfig } from '../src/triage/config.js';
import { TriageStore } from '../src/triage/store.js';
import { DraftingService } from '../src/drafting.js';
import type { Runtime } from '../src/runtime.js';
import { SignatureStore } from '../src/signatures/store.js';
import { SimulatedGmail } from '../src/simulator/simulator.js';
import { BOT, CATALINA, FakeDiscord, FakeGmail, makeTriage, ME } from './triage-fakes.js';

const SAM_WS = '/home/node/.openclaw/workspace';
let tmp: string;
let g: FakeGmail;
let d: FakeDiscord;
let apiCtx: ReturnType<typeof makeTriage>;
let cardsPosted: string[];

function cfgWith(over: Partial<TriageConfig> = {}): TriageConfig {
  return { url: 'https://script.google.com/macros/s/x/exec', token: apiCtx.token, mailbox: ME, writeEnabled: true, caller: 'main', callerWorkspace: SAM_WS, discordChannelId: '555555555555555555', openclawJsonPath: '/nonexistent', dataDir: tmp, ...over };
}

async function connect(cfg: TriageConfig) {
  const client = new TriageClient({
    url: cfg.url,
    token: cfg.token,
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(init.body);
      const text = JSON.stringify(apiCtx.post(body, body.token));
      return { status: 200, text: async () => text };
    },
  });
  const cards = {
    post: async (text: string) => {
      cardsPosted.push(text);
      return d.card(text);
    },
  };
  const server = buildTriageServer(createTriageService(cfg, { client, cards }), cfg);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) => {
    const r = (await mcp.callTool({ name, arguments: args, _meta: meta })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = r.content[0].text;
    return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
  };
  return { mcp, call };
}

let promo: string, invoice: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-'));
  g = new FakeGmail();
  d = new FakeDiscord();
  cardsPosted = [];
  promo = g.add('t-promo', ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'], 'Deals <deals@shop.example>', '50% off everything', 'secret snippet text');
  invoice = g.add('t-inv', ['INBOX'], 'Billing <billing@vendor.example>', 'Invoice 4411');
  apiCtx = makeTriage(g, d);
  apiCtx.setMode('live');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('gmail-triage MCP server', () => {
  it('registers exactly the triage tools, and nothing that sends, deletes or edits drafts', async () => {
    const { mcp } = await connect(cfgWith());
    const names = (await mcp.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'gmail_archive',
        'gmail_list_labels',
        'gmail_mark_read',
        'gmail_mark_unread',
        'gmail_modify_labels',
        'gmail_remove_from_spam',
        'gmail_restore_inbox',
        'gmail_search_messages',
        'gmail_trash',
        'gmail_triage_apply',
        'gmail_triage_preview',
        'gmail_triage_status',
        'gmail_triage_undo',
        'gmail_untrash',
      ].sort(),
    );
    expect(names.some((n) => /send|delete|draft|filter|forward|setting/.test(n))).toBe(false);
  });

  it('only serves an entry configured for Sam, and refuses calls from another agent\'s workspace', async () => {
    const cmoEntry = await connect(cfgWith({ caller: 'cmo' }));
    expect((await cmoEntry.call('gmail_list_labels')).text).toMatch(/only for Sam/);
    const sam = await connect(cfgWith());
    const fromCmo = await sam.call('gmail_list_labels', {}, { 'x-codex-turn-metadata': { workspaces: { '/home/node/.openclaw/workspace-cmo': {} } } });
    expect(fromCmo.text).toMatch(/another workspace/);
    const fromSam = await sam.call('gmail_list_labels', {}, { 'x-codex-turn-metadata': { workspaces: { [SAM_WS + '/']: {} } } });
    expect(fromSam.isError).toBe(false);
  });

  it('defaults to a dry run', async () => {
    const { call } = await connect(cfgWith());
    const r = await call('gmail_archive', { messageIds: [promo] });
    expect(r.json.dryRun).toBe(true);
    expect(r.json.results[0]).toMatchObject({ status: 'will_change', remove: ['INBOX'] });
    expect(g.labelsOf(promo)).toContain('INBOX');
  });

  it('with the host write switch off, dryRun false still changes nothing and says why', async () => {
    const { call } = await connect(cfgWith({ writeEnabled: false }));
    const r = await call('gmail_mark_read', { messageIds: [promo], dryRun: false });
    expect(r.json.dryRun).toBe(true);
    expect(r.json.note).toMatch(/GMAIL_SEND_TRIAGE_WRITE/);
    expect(g.labelsOf(promo)).toContain('UNREAD');
  });

  it('archives for real, writes an audit log without email content, and undoes', async () => {
    const { call } = await connect(cfgWith());
    const r = await call('gmail_archive', { messageIds: [promo], dryRun: false, rule: 'promotions older than 30 days' });
    expect(r.json.outcomes).toEqual({ applied: 1 });
    expect(g.labelsOf(promo)).not.toContain('INBOX');
    const audit = new TriageStore(tmp).readAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ kind: 'apply', dryRun: false, messageId: promo, previousState: ['CATEGORY_PROMOTIONS', 'INBOX', 'UNREAD'], resultingState: ['CATEGORY_PROMOTIONS', 'UNREAD'], outcome: 'applied', rule: 'promotions older than 30 days' });
    const raw = fs.readFileSync(path.join(tmp, 'audit.jsonl'), 'utf8');
    expect(raw).not.toContain('50% off');
    expect(raw).not.toContain('secret snippet');
    expect(raw).not.toContain(apiCtx.token);

    const u = await call('gmail_triage_undo', { operationId: r.json.operationId, dryRun: false });
    expect(u.json.outcomes).toEqual({ undone: 1 });
    expect(g.labelsOf(promo)).toContain('INBOX');
  });

  it('trash: posts the card, waits for Catalina, applies once, and a retry does not trash twice', async () => {
    const { call } = await connect(cfgWith());
    const t = await call('gmail_trash', { messageIds: [promo, invoice], dryRun: false, rule: 'old promotions' });
    expect(t.json.results.find((x: { messageId: string }) => x.messageId === invoice)).toMatchObject({ status: 'refused', protectedReasons: expect.arrayContaining(['financial']) });
    expect(t.json.approval.status).toBe('card_posted_waiting_for_approver');
    expect(cardsPosted).toHaveLength(1);
    expect(cardsPosted[0]).toContain('Move to Trash (1)');

    const early = await call('gmail_triage_apply', { planId: t.json.planId, dryRun: false });
    expect(early.text).toMatch(/still waiting/);
    d.reply(t.json.approval.cardMessageId, CATALINA, 'approve');
    const a = await call('gmail_triage_apply', { planId: t.json.planId, dryRun: false });
    expect(a.json.outcomes).toEqual({ applied: 1 });
    expect(a.json.approval).toMatchObject({ approverId: CATALINA });
    const again = await call('gmail_triage_apply', { planId: t.json.planId, dryRun: false });
    expect(again.json.outcomes).toEqual({ already_applied: 1 });
    expect(g.calls.filter((c) => c === 'trash:' + promo)).toHaveLength(1);
    expect(g.labelsOf(invoice)).toContain('INBOX');
    void BOT;
  });

  it('refuses ids that are not message ids, and plan or operation ids that could reach other files', async () => {
    const { call } = await connect(cfgWith());
    expect((await call('gmail_archive', { messageIds: ['../../etc/passwd'] })).isError).toBe(true);
    expect((await call('gmail_triage_apply', { planId: '../receipts/x' })).isError).toBe(true);
    expect((await call('gmail_triage_undo', { operationId: 'op-../../x' })).isError).toBe(true);
  });

  it('never asks the approver about a change that cannot happen: host writes off, or deployment not live', async () => {
    const off = await connect(cfgWith({ writeEnabled: false }));
    const r1 = await off.call('gmail_trash', { messageIds: [promo], dryRun: false });
    expect(r1.json.note).toMatch(/no approval was requested/);
    apiCtx.setMode('dry-run');
    const dry = await connect(cfgWith());
    const r2 = await dry.call('gmail_trash', { messageIds: [promo], dryRun: false });
    expect(r2.json.note).toMatch(/dry-run mode/);
    expect(cardsPosted).toHaveLength(0);
  });

  it('a workspace path that climbs out of Sam\'s workspace is refused', async () => {
    const sam = await connect(cfgWith());
    const r = await sam.call('gmail_list_labels', {}, { 'x-codex-turn-metadata': { workspaces: { '/home/node/.openclaw/workspace/../workspace-cmo': {} } } });
    expect(r.text).toMatch(/another workspace/);
  });

  it('a wrong mailbox in this host\'s settings changes nothing', async () => {
    const { call } = await connect(cfgWith({ mailbox: 'someone@else.example' }));
    expect((await call('gmail_archive', { messageIds: [promo], dryRun: false })).text).toMatch(/wrong_mailbox/);
    expect(g.labelsOf(promo)).toContain('INBOX');
  });
});

describe('existing drafting server', () => {
  it('is unchanged: no triage tools appear on gmail-send', async () => {
    const sim = new SimulatedGmail();
    const rt = {
      cfg: { allowSend: false, allowHumanDraftEdit: false, previewDir: '.gmail-sim/preview-test' },
      provider: sim,
      drafting: new DraftingService(sim, { allowSend: false }),
      signatureStore: new SignatureStore('.gmail-sim/signatures-test.json'),
    } as unknown as Runtime;
    const server = await buildServer(rt);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), mcp.connect(b)]);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toContain('draft_reply');
    expect(names).toContain('update_draft');
    expect(names.filter((n) => n.startsWith('gmail_'))).toEqual([]);
  });
});
