import fs from 'node:fs';
import path from 'node:path';
import { loadDotEnv, projectRoot } from '../config.js';

/**
 * Settings for the gmail-triage MCP server. Kept apart from AppConfig so the
 * drafting server is unchanged. The triage token is its own credential for a
 * separate Apps Script project; it is never the drafting token.
 */
export interface TriageConfig {
  url: string;
  token: string;
  /** The only mailbox this server may act on. Every request carries it and the script refuses any other. */
  mailbox: string;
  /** Local switch for changes. Off means every apply and undo is a dry run, whatever the caller asks. */
  writeEnabled: boolean;
  /** The agent this server entry serves. Only "main" (Sam) is accepted. */
  caller: string;
  /** Sam's workspace; turn metadata naming any other workspace is refused. */
  callerWorkspace: string;
  discordChannelId?: string;
  openclawJsonPath: string;
  dataDir: string;
}

export const TRIAGE_ALLOWED_CALLER = 'main';

export function loadTriageConfig(rootDir = projectRoot()): TriageConfig {
  loadDotEnv(rootDir);
  const env = process.env;
  const r = (p: string) => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
  let token = env.GMAIL_SEND_TRIAGE_TOKEN ?? '';
  const tokenFile = r(env.GMAIL_SEND_TRIAGE_TOKEN_FILE ?? '.triage-token');
  if (!token && fs.existsSync(tokenFile)) token = fs.readFileSync(tokenFile, 'utf8').trim();
  return {
    url: env.GMAIL_SEND_TRIAGE_URL ?? '',
    token,
    mailbox: (env.GMAIL_SEND_TRIAGE_MAILBOX ?? '').trim().toLowerCase(),
    writeEnabled: env.GMAIL_SEND_TRIAGE_WRITE === '1',
    caller: env.GMAIL_SEND_TRIAGE_CALLER ?? '',
    callerWorkspace: (env.GMAIL_SEND_TRIAGE_WORKSPACE ?? '/home/node/.openclaw/workspace').replace(/\/+$/, ''),
    discordChannelId: env.GMAIL_SEND_TRIAGE_DISCORD_CHANNEL_ID || undefined,
    openclawJsonPath: env.OPENCLAW_JSON ?? '/home/node/.openclaw/openclaw.json',
    dataDir: r(env.GMAIL_SEND_TRIAGE_DIR ?? '.gmail-sim/triage'),
  };
}
