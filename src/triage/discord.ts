/**
 * Posts the approval card to the triage approvals channel, verbatim as the
 * Apps Script produced it. Posting is the only Discord action here; deciding
 * whether the card was approved happens in the Apps Script, which reads the
 * channel itself, so nothing on this side can manufacture an approval.
 */
import fs from 'node:fs';
import { TRIAGE_CLIENT_VERSION } from './version.js';

export type DiscordFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text(): Promise<string> }>;

export interface CardPoster {
  post(text: string, nonce: string): Promise<string>;
}

export class DiscordCardPoster implements CardPoster {
  constructor(private readonly opts: { channelId: string; openclawJsonPath: string; fetchImpl?: DiscordFetch }) {}

  private token(): string {
    const cfg = JSON.parse(fs.readFileSync(this.opts.openclawJsonPath, 'utf8'));
    const token = cfg?.channels?.discord?.token;
    if (typeof token !== 'string' || !token) throw new Error('[approval] No Discord bot token is available to post the approval card.');
    return token;
  }

  async post(text: string, nonce: string): Promise<string> {
    const token = this.token();
    const fetchImpl = this.opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    const res = await fetchImpl(`https://discord.com/api/v10/channels/${this.opts.channelId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json', 'User-Agent': `DiscordBot (https://github.com/jasonmlong/gmail-send-remote, ${TRIAGE_CLIENT_VERSION})` },
      // No mentions ever ping from a card, whatever an email subject contains, and no link
      // previews (flag 4): the script only accepts a card that is plain text.
      body: JSON.stringify({ content: text, nonce: nonce.slice(0, 25), enforce_nonce: true, allowed_mentions: { parse: [] }, flags: 4 }),
    });
    const body = await res.text();
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`[approval] Discord refused the approval card (HTTP ${res.status}).`);
    }
    const id = JSON.parse(body)?.id;
    if (typeof id !== 'string') throw new Error('[approval] Discord did not return a message id for the card.');
    return id;
  }
}
