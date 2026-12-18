/**
 * HTTPS client for the gmail-triage Apps Script web app (apps-script-triage/).
 * Same protocol as the drafting client: POST {token, action, ...} -> {ok, result | error}.
 */
import type { FetchLike } from '../appsscript/client.js';

export class TriageClient {
  private readonly fetchImpl: FetchLike;

  constructor(private readonly opts: { url: string; token: string; fetchImpl?: FetchLike }) {
    if (!opts.url) throw new Error('GMAIL_SEND_TRIAGE_URL is required');
    if (!opts.token) throw new Error('The triage token is missing (GMAIL_SEND_TRIAGE_TOKEN or .triage-token)');
    if (!opts.fetchImpl) {
      let parsed: URL;
      try {
        parsed = new URL(opts.url);
      } catch {
        throw new Error('GMAIL_SEND_TRIAGE_URL is not a valid URL');
      }
      // The token is a bearer credential for the mailbox: only ever send it to Google over TLS.
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'script.google.com') {
        throw new Error('GMAIL_SEND_TRIAGE_URL must be an https://script.google.com URL');
      }
    }
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  }

  async call<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchImpl(this.opts.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: this.opts.token, action, ...params }),
      redirect: 'follow',
    });
    const text = await res.text();
    let data: { ok: boolean; result?: T; error?: string };
    try {
      data = JSON.parse(text);
    } catch {
      // Never quote the body: an endpoint that echoes the request would leak the token into logs.
      throw new Error(`[gmail_error] The triage endpoint returned HTTP ${res.status} without JSON. Check GMAIL_SEND_TRIAGE_URL and the deployment.`);
    }
    if (!data.ok) {
      const msg = data.error ?? 'unknown error';
      throw new Error(msg === 'Unauthorized' ? '[permission] The triage token was refused (revoked or wrong).' : msg);
    }
    return data.result as T;
  }
}
