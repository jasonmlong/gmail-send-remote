import type { Draft, Message, RenderedMessage, Signature, Thread, ThreadSummary } from './core/types.js';

export interface DraftInput {
  rendered: RenderedMessage;
  /** Full RFC 822 source (what the Gmail API receives as `raw`). */
  raw: string;
}

export interface ListThreadsQuery {
  /** Gmail search syntax. The simulator supports from:, to:, subject:, in:inbox, in:sent, is:unread and bare words. */
  query?: string;
  max?: number;
}

export interface SendAsIdentity {
  email: string;
  name?: string;
  isDefault: boolean;
  replyTo?: string;
}

export type Capability = 'read' | 'draft' | 'send' | 'settings';

export interface Profile {
  email: string;
  name?: string;
  sendAs: SendAsIdentity[];
  /** The user's timezone as reported by their Google Calendar (best available proxy for the clock Gmail's attribution line uses). */
  timeZone?: string;
  /** Label of the credential in use, when the backend issues named ones. */
  tokenLabel?: string;
  /** What this credential is permitted to do. Absent means the backend does not scope capabilities. */
  capabilities?: Capability[];
  /** Apps Script code version serving the configured /exec URL. */
  deploymentVersion?: string;
  /**
   * Whether sending is actually possible for this caller right now, after both
   * the credential's own capabilities and the deployment's switches are applied.
   * A draft-only token reports false even when sending is enabled globally.
   */
  canSend?: boolean;
  canWriteSettings?: boolean;
}

export type ProviderKind = 'sim' | 'gmail' | 'appsscript';

/** Opt in to drafts the owner wrote. Never the default. */
export interface DraftAccess {
  includeUnowned?: boolean;
}

/** Preconditions for an update: refuse if the draft moved on since it was read. */
export interface DraftGuard {
  expectedMessageId?: string;
}

export type DraftOrigin = 'gmail-send' | 'human' | 'human-edited' | 'unverified';

/** A draft's exact source as Gmail stores it. */
export interface RawDraft {
  id: string;
  messageId?: string;
  threadId?: string;
  /** RFC 822 source, base64url. */
  rawB64: string;
  /** SHA-256 of the decoded source: the precondition for editing it. */
  sha256: string;
  size?: number;
  origin: DraftOrigin;
  humanEdited?: boolean;
}

/**
 * Backends that can edit a draft the owner wrote, in place. Kept separate from
 * MailProvider so a backend without the guarded path simply lacks the tool.
 */
export interface HumanDraftCapable {
  getDraftRaw(draftId: string, access?: DraftAccess): Promise<RawDraft>;
  updateDraftRaw(draftId: string, input: { rawB64: string; threadId?: string; expectedSha256: string; expectedMessageId?: string }): Promise<Draft>;
}

export function isHumanDraftCapable(p: unknown): p is HumanDraftCapable {
  return !!p && typeof (p as HumanDraftCapable).getDraftRaw === 'function' && typeof (p as HumanDraftCapable).updateDraftRaw === 'function';
}

/**
 * The one interface every backend implements: the offline simulator, the
 * direct Gmail API adapter, and the Apps Script web-app client. Everything
 * above this line (drafting service, MCP, CLI) is written against it, so a
 * workflow tested in the simulator runs unchanged against a real mailbox.
 */
export interface MailProvider {
  readonly kind: ProviderKind;
  getProfile(): Promise<Profile>;
  listThreads(q?: ListThreadsQuery): Promise<ThreadSummary[]>;
  getThread(threadId: string): Promise<Thread>;
  getMessage(messageId: string): Promise<Message>;
  listSignatures(): Promise<Signature[]>;
  saveSignature(sig: Signature): Promise<Signature>;
  listDrafts(threadId?: string, access?: DraftAccess): Promise<Draft[]>;
  getDraft(draftId: string, access?: DraftAccess): Promise<Draft>;
  createDraft(input: DraftInput): Promise<Draft>;
  updateDraft(draftId: string, input: DraftInput, guard?: DraftGuard): Promise<Draft>;
  deleteDraft(draftId: string): Promise<void>;
  sendDraft(draftId: string): Promise<Message>;
}
