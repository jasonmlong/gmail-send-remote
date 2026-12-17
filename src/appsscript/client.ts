/**
 * AppsScriptProvider: talks to the lightweight Apps Script web app in
 * apps-script/ (deployed inside the user's own Google account). The script
 * owns the Gmail access; this client only needs its URL and shared token.
 * No Google Cloud OAuth client is needed on this side.
 *
 * Protocol: POST JSON {token, action, ...params} -> {ok, result | error}.
 * See docs/APPS-SCRIPT-API.md.
 */
import type { Draft, Message, Signature, Thread, ThreadSummary } from '../core/types.js';
import { DraftMetaCache, renderMatchesMessage } from '../draft-meta.js';
import type { DraftAccess, DraftGuard, DraftInput, HumanDraftCapable, ListThreadsQuery, MailProvider, Profile, RawDraft } from '../provider.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: 'follow' }) => Promise<{ status: number; text(): Promise<string> }>;

export interface AppsScriptProviderOptions {
  url: string;
  token: string;
  metaPath?: string;
  fetchImpl?: FetchLike;
}

interface WireMessage extends Omit<Message, 'date'> {
  date: string;
}
interface WireDraft {
  id: string;
  threadId?: string;
  messageId?: string;
  message: WireMessage;
  updatedAt: string;
  origin?: Draft['origin'];
  humanEdited?: boolean;
}

export class AppsScriptProvider implements MailProvider, HumanDraftCapable {
  readonly kind = 'appsscript' as const;
  private readonly meta: DraftMetaCache;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly opts: AppsScriptProviderOptions) {
    if (!opts.url) throw new Error('GMAIL_SEND_APPS_SCRIPT_URL is required for the appsscript provider');
    if (!opts.token) throw new Error('GMAIL_SEND_APPS_SCRIPT_TOKEN is required for the appsscript provider');
    // The token is a bearer credential for the mailbox, so where it is sent
    // matters as much as what it permits. Without this, a typo or an edited
    // .env could post it in cleartext, or to someone else's host, and the
    // first sign of trouble would be mail appearing somewhere unexpected.
    // A caller supplying its own fetch is a test double and reaches no network.
    if (!opts.fetchImpl) {
      let parsed: URL;
      try {
        parsed = new URL(opts.url);
      } catch {
        throw new Error(`GMAIL_SEND_APPS_SCRIPT_URL is not a valid URL: ${opts.url}`);
      }
      if (parsed.protocol !== 'https:') throw new Error('GMAIL_SEND_APPS_SCRIPT_URL must be https, so the token is never sent in cleartext');
      if (parsed.hostname !== 'script.google.com') {
        throw new Error(`GMAIL_SEND_APPS_SCRIPT_URL must point at script.google.com, not ${parsed.hostname}`);
      }
    }
    this.meta = new DraftMetaCache(opts.metaPath);
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  }

  async call<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchImpl(this.opts.url, {
      method: 'POST',
      // text/plain avoids a CORS preflight in browsers and is what Apps Script's doPost expects to parse from postData.contents.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: this.opts.token, action, ...params }),
      redirect: 'follow',
    });
    const text = await res.text();
    let data: { ok: boolean; result?: T; error?: string };
    try {
      data = JSON.parse(text);
    } catch {
      // The response body is deliberately not quoted here. An endpoint that
      // echoes the request would put the token into this message, and from
      // there into logs and agent transcripts.
      const looksLikeHtml = /^\s*<(?:!doctype|html)/i.test(text);
      throw new Error(
        `Apps Script returned non-JSON (HTTP ${res.status}, ${text.length} bytes${looksLikeHtml ? ', looks like an HTML sign-in page' : ''}). Is the web app deployed with access "Anyone", and is egress to script.googleusercontent.com allowed?`,
      );
    }
    if (!data.ok) throw new Error(data.error ?? `Apps Script error on ${action}`);
    return data.result as T;
  }

  private reviveMessage(m: WireMessage): Message {
    return { ...m, date: new Date(m.date) };
  }

  /**
   * The local render cache is only trustworthy while it still describes the
   * draft Gmail actually holds. A draft can change underneath it: the owner
   * corrects a recipient in Gmail, or something calls the endpoint directly.
   * Reporting the cached recipients then hides that change from the person
   * reviewing the draft, and re-rendering from the cache silently reinstates
   * it. So when the two disagree, the cache is dropped and the live message
   * is the answer; update_draft fails closed rather than reverting anything.
   */
  private reviveDraft(d: WireDraft): Draft {
    // Only a draft the backend still counts as ours may reuse the local render.
    // One the owner wrote or edited in Gmail must be re-read, never re-rendered.
    const owned = d.origin === undefined || d.origin === 'gmail-send';
    const meta = owned ? this.meta.get(d.id) : undefined;
    const message = this.reviveMessage(d.message);
    const fresh = meta ? renderMatchesMessage(meta.rendered, message, !!this.opts.fetchImpl) : false;
    return {
      id: d.id,
      threadId: d.threadId ?? meta?.rendered.threadId,
      message,
      rendered: fresh ? meta?.rendered : undefined,
      raw: fresh ? meta?.raw : undefined,
      updatedAt: new Date(d.updatedAt),
      origin: d.origin,
      humanEdited: d.humanEdited,
    };
  }

  async getProfile(): Promise<Profile> {
    // Carries tokenLabel, capabilities, canSend and canWriteSettings, which
    // describe what THIS token may do rather than what the mailbox allows.
    return this.call<Profile>('profile');
  }

  async listThreads(q: ListThreadsQuery = {}): Promise<ThreadSummary[]> {
    const list = await this.call<Array<Omit<ThreadSummary, 'lastDate'> & { lastDate: string }>>('listThreads', { query: q.query, max: q.max });
    return list.map((t) => ({ ...t, lastDate: new Date(t.lastDate) }));
  }

  async getThread(threadId: string): Promise<Thread> {
    const t = await this.call<{ id: string; messages: WireMessage[]; snippet?: string }>('getThread', { threadId });
    return { id: t.id, messages: t.messages.map((m) => this.reviveMessage(m)), snippet: t.snippet };
  }

  async getMessage(messageId: string): Promise<Message> {
    return this.reviveMessage(await this.call<WireMessage>('getMessage', { messageId }));
  }

  async listSignatures(): Promise<Signature[]> {
    return this.call<Signature[]>('listSignatures');
  }

  async saveSignature(sig: Signature): Promise<Signature> {
    return this.call<Signature>('saveSignature', { sendAsEmail: sig.sendAsEmail ?? sig.id, html: sig.html });
  }

  async listDrafts(threadId?: string, access: DraftAccess = {}): Promise<Draft[]> {
    return (await this.call<WireDraft[]>('listDrafts', { threadId, includeUnowned: access.includeUnowned === true })).map((d) => this.reviveDraft(d));
  }

  async getDraft(draftId: string, access: DraftAccess = {}): Promise<Draft> {
    return this.reviveDraft(await this.call<WireDraft>('getDraft', { draftId, includeUnowned: access.includeUnowned === true }));
  }

  async getDraftRaw(draftId: string, access: DraftAccess = {}): Promise<RawDraft> {
    return this.call<RawDraft>('getDraftRaw', { draftId, includeUnowned: access.includeUnowned === true });
  }

  async updateDraftRaw(draftId: string, input: { rawB64: string; threadId?: string; expectedSha256: string; expectedMessageId?: string }): Promise<Draft> {
    const d = await this.call<WireDraft>('updateDraft', { draftId, rawB64: input.rawB64, threadId: input.threadId, humanDraft: true, expectedSha256: input.expectedSha256, expectedMessageId: input.expectedMessageId });
    // The owner's draft is never cached as a render of ours.
    this.meta.delete(draftId);
    if (d.id !== draftId) this.meta.delete(d.id);
    return this.reviveDraft(d);
  }

  async createDraft(input: DraftInput): Promise<Draft> {
    const d = await this.call<WireDraft>('createDraft', { raw: input.raw, threadId: input.rendered.threadId });
    this.meta.set(d.id, input.rendered, input.raw);
    return this.reviveDraft(d);
  }

  async updateDraft(draftId: string, input: DraftInput, guard: DraftGuard = {}): Promise<Draft> {
    const d = await this.call<WireDraft>('updateDraft', { draftId, raw: input.raw, threadId: input.rendered.threadId, expectedMessageId: guard.expectedMessageId });
    this.meta.set(d.id, input.rendered, input.raw);
    return this.reviveDraft(d);
  }

  async deleteDraft(draftId: string): Promise<void> {
    await this.call('deleteDraft', { draftId });
    this.meta.delete(draftId);
  }

  async sendDraft(draftId: string): Promise<Message> {
    const m = await this.call<WireMessage>('sendDraft', { draftId });
    this.meta.delete(draftId);
    return this.reviveMessage(m);
  }
}
