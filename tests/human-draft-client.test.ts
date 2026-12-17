/**
 * The Node side of finding and editing the owner's drafts: the client passes
 * the explicit opt-in and the guards through, the drafting service refuses to
 * re-render the owner's draft, and the MCP tool only exists when enabled.
 */
import { describe, expect, it } from 'vitest';
import { AppsScriptProvider, type FetchLike } from '../src/appsscript/client.js';
import { buildServer } from '../src/mcp/server.js';
import { DraftingService } from '../src/drafting.js';
import { createRuntime } from '../src/runtime.js';

const ME = 'owner@example.com';
const wireMessage = (id: string) => ({ id, threadId: 't1', from: { email: ME }, to: [{ email: 'dana@partner.example' }], cc: [], bcc: [], subject: 'Re: Contract', date: '2026-12-17T22:00:00Z', text: 'Hey Dana,', labelIds: ['DRAFT'] });

function stub(handler: (body: Record<string, unknown>) => unknown) {
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push(body);
    const result = handler(body);
    if (result instanceof Error) return { status: 200, text: async () => JSON.stringify({ ok: false, error: result.message }) };
    return { status: 200, text: async () => JSON.stringify({ ok: true, result }) };
  };
  return { fetchImpl, calls };
}

describe('Apps Script client: the owner\'s drafts', () => {
  it('sends includeUnowned only when asked, and surfaces origin', async () => {
    const { fetchImpl, calls } = stub((b) =>
      b.action === 'listDrafts' ? [{ id: 'rH', threadId: 't1', messageId: 'm1', message: wireMessage('m1'), updatedAt: '2026-12-17T22:00:00Z', origin: 'human' }] : null,
    );
    const p = new AppsScriptProvider({ url: 'https://script.google.com/x', token: 't', fetchImpl });
    const drafts = await p.listDrafts('t1', { includeUnowned: true });
    expect(calls[0]).toMatchObject({ action: 'listDrafts', threadId: 't1', includeUnowned: true });
    expect(drafts[0].origin).toBe('human');
    expect(drafts[0].rendered).toBeUndefined();
    await p.listDrafts('t1');
    expect(calls[1].includeUnowned).toBe(false);
  });

  it('passes the error code through unchanged', async () => {
    const { fetchImpl } = stub(() => new Error('[not_found] Draft not found: r1. It may have been sent or deleted'));
    const p = new AppsScriptProvider({ url: 'https://script.google.com/x', token: 't', fetchImpl });
    await expect(p.getDraft('r1')).rejects.toThrow(/^\[not_found\]/);
  });

  it('update_draft refuses the owner\'s draft and points at revise_human_draft', async () => {
    const { fetchImpl, calls } = stub((b) =>
      b.action === 'getDraft' ? { id: 'rH', threadId: 't1', messageId: 'm1', message: wireMessage('m1'), updatedAt: '2026-12-17T22:00:00Z', origin: 'human-edited' } : null,
    );
    const p = new AppsScriptProvider({ url: 'https://script.google.com/x', token: 't', fetchImpl });
    const svc = new DraftingService(p);
    await expect(svc.updateDraft('rH', { body: 'x' })).rejects.toThrow(/\[restricted\].*revise_human_draft/);
    expect(calls.map((c) => c.action)).toEqual(['getDraft']);
  });

  it('updateDraftRaw sends the digest and the humanDraft flag', async () => {
    const { fetchImpl, calls } = stub(() => ({ id: 'rH', threadId: 't1', messageId: 'm2', message: wireMessage('m2'), updatedAt: '2026-12-17T22:00:00Z', origin: 'human' }));
    const p = new AppsScriptProvider({ url: 'https://script.google.com/x', token: 't', fetchImpl });
    await p.updateDraftRaw('rH', { rawB64: 'abc', threadId: 't1', expectedSha256: 'f'.repeat(64), expectedMessageId: 'm1' });
    expect(calls[0]).toMatchObject({ action: 'updateDraft', draftId: 'rH', rawB64: 'abc', humanDraft: true, expectedSha256: 'f'.repeat(64), expectedMessageId: 'm1' });
  });
});

describe('MCP registration', () => {
  const toolNames = async (allowHumanDraftEdit: boolean) => {
    const rt = await createRuntime({ provider: 'sim', allowHumanDraftEdit, simStorePath: `${process.cwd()}/.gmail-sim/test-reg-${allowHumanDraftEdit}.json` });
    const { fetchImpl } = stub(() => null);
    rt.provider = new AppsScriptProvider({ url: 'https://script.google.com/x', token: 't', fetchImpl });
    const server = await buildServer(rt);
    return Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  };

  it('revise_human_draft exists only when the deployment enables it', async () => {
    expect(await toolNames(false)).not.toContain('revise_human_draft');
    expect(await toolNames(true)).toContain('revise_human_draft');
  });
});
