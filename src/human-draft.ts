/**
 * Finishing a draft the owner started in Gmail.
 *
 * The other drafting paths render a whole message from scratch. That is wrong
 * for a draft a person wrote: it would drop their attachments, any Bcc, any
 * trimming they did to the quoted text, and risk a second signature. So this
 * path edits the draft's own MIME source instead. Only the two body leaves
 * (text/html and text/plain) are replaced, and inside the HTML only the part
 * the person typed: the quote, the attribution line and an existing signature
 * are carried over byte for byte. Every other part and every header is left
 * exactly as Gmail stored it.
 *
 * Runs only when the owner asked for it (the MCP tool requires their words),
 * reads the exact source with its SHA-256, writes a recoverable backup, saves
 * with that digest as a precondition (so typing done meanwhile in Gmail is
 * never overwritten), then reads the draft back and verifies it.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { signatureBlockAfterQuote, signatureBlockBeforeQuote, signatureBlockNew, signatureText } from './core/compose.js';
import { htmlToText, textToGmailHtml } from './core/html.js';
import { quotedPrintable } from './core/mime.js';
import { richBodyToHtml, richBodyToText } from './core/rich-body.js';
import type { Draft, RichBodyBlock, Signature, SignaturePlacement } from './core/types.js';
import { wrapText } from './core/wrap.js';
import type { HumanDraftCapable, RawDraft } from './provider.js';

// ---- MIME, on a binary string so attachment bytes survive untouched ----------

export interface MimePart {
  /** Offset of the part's first header line (or of the body when it has none). */
  start: number;
  bodyStart: number;
  end: number;
  headers: Map<string, string>;
  contentType: string;
  children: MimePart[];
}

function unfoldHeaders(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx < 1 || /^[ \t]/.test(line)) continue;
    let value = line.slice(idx + 1);
    while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) value += ' ' + lines[++i].trim();
    const name = line.slice(0, idx).trim().toLowerCase();
    if (!out.has(name)) out.set(name, value.trim());
  }
  return out;
}

function param(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value);
  return m ? (m[1] ?? m[2]) : undefined;
}

function headerBlockEnd(src: string, from: number, to: number): { headerEnd: number; bodyStart: number } {
  // A part that begins with a blank line has no headers.
  if (src.startsWith('\r\n', from)) return { headerEnd: from, bodyStart: from + 2 };
  if (src.startsWith('\n', from)) return { headerEnd: from, bodyStart: from + 1 };
  const crlf = src.indexOf('\r\n\r\n', from);
  const lf = src.indexOf('\n\n', from);
  const cands = [crlf >= 0 && crlf < to ? { headerEnd: crlf, bodyStart: crlf + 4 } : null, lf >= 0 && lf < to ? { headerEnd: lf, bodyStart: lf + 2 } : null].filter(
    (x): x is { headerEnd: number; bodyStart: number } => !!x,
  );
  if (!cands.length) return { headerEnd: to, bodyStart: to };
  return cands.sort((a, b) => a.headerEnd - b.headerEnd)[0];
}

export function parseMime(src: string, start = 0, end = src.length): MimePart {
  const { headerEnd, bodyStart } = headerBlockEnd(src, start, end);
  const headers = unfoldHeaders(src.slice(start, headerEnd));
  const contentType = (headers.get('content-type') ?? 'text/plain').split(';')[0].trim().toLowerCase();
  const part: MimePart = { start, bodyStart, end, headers, contentType, children: [] };
  if (!contentType.startsWith('multipart/')) return part;
  const boundary = param(headers.get('content-type'), 'boundary');
  if (!boundary) return part;
  const delim = '--' + boundary;
  const marks: number[] = [];
  for (let i = src.indexOf(delim, bodyStart); i >= 0 && i < end; i = src.indexOf(delim, i + delim.length)) {
    const after = src.slice(i + delim.length, i + delim.length + 80);
    if ((i === bodyStart || src[i - 1] === '\n') && /^(?:--)?[ \t]*(?:\r?\n|$)/.test(after)) marks.push(i);
  }
  for (let k = 0; k < marks.length; k++) {
    const m = marks[k];
    if (src.startsWith(delim + '--', m)) break;
    const eol = src.indexOf('\n', m);
    if (eol < 0) break;
    const childStart = eol + 1;
    let childEnd = k + 1 < marks.length ? marks[k + 1] : end;
    if (src[childEnd - 1] === '\n') childEnd -= 1;
    if (src[childEnd - 1] === '\r') childEnd -= 1;
    if (childEnd < childStart) childEnd = childStart;
    part.children.push(parseMime(src, childStart, childEnd));
  }
  return part;
}

function isAttachment(p: MimePart): boolean {
  const disp = p.headers.get('content-disposition') ?? '';
  return /^\s*attachment/i.test(disp) || !!param(disp, 'filename') || !!param(p.headers.get('content-type'), 'name');
}

function leaves(p: MimePart, acc: MimePart[] = []): MimePart[] {
  if (p.children.length) for (const c of p.children) leaves(c, acc);
  else acc.push(p);
  return acc;
}

/** The text/html and text/plain parts that hold the typed message (not attachments). */
export function bodyLeaves(root: MimePart): { html?: MimePart; text?: MimePart } {
  const all = leaves(root).filter((p) => !isAttachment(p));
  return { html: all.find((p) => p.contentType === 'text/html'), text: all.find((p) => p.contentType === 'text/plain') };
}

function binaryToBytes(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
}

function bytesToBinary(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

/** Quoted-printable to bytes, without assuming any charset. */
function qpToBytes(s: string): Uint8Array {
  const joined = s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      out.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(ch.charCodeAt(0) & 0xff);
  }
  return Uint8Array.from(out);
}

/** The bytes a leaf carries, transfer encoding removed. */
function leafBytes(src: string, p: MimePart): Uint8Array {
  const body = src.slice(p.bodyStart, p.end);
  const cte = (p.headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  if (cte === 'quoted-printable') return qpToBytes(body);
  if (cte === 'base64') return Uint8Array.from(Buffer.from(body.replace(/\s+/g, ''), 'base64'));
  return binaryToBytes(body);
}

/**
 * A text leaf as a string: transfer encoding removed first, then the declared
 * charset applied exactly once. An unknown charset is refused rather than
 * guessed, because the preserved quote is saved back as UTF-8 and a wrong
 * guess would corrupt the owner's quoted history permanently.
 */
export function decodeLeaf(src: string, p: MimePart): string {
  const charset = (param(p.headers.get('content-type'), 'charset') ?? 'us-ascii').toLowerCase();
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset === 'us-ascii' ? 'utf-8' : charset);
  } catch {
    throw new Error(`[unsupported] The draft's text uses the charset "${charset}", which cannot be decoded safely. Nothing was changed.`);
  }
  return decoder.decode(leafBytes(src, p));
}

function leafSource(contentType: 'text/plain' | 'text/html', content: string): string {
  return `Content-Type: ${contentType}; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(content)}`;
}

/** Replace parts by offset, last first so earlier offsets stay valid. */
function replaceRanges(src: string, edits: Array<{ start: number; end: number; text: string }>): string {
  let out = src;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

// ---- HTML: replace only what the person typed --------------------------------

const MARKER = /<(?:div|span|blockquote)\b[^>]*\bclass="[^"]*\bgmail_(?:quote|quote_container|signature|signature_prefix|attr)\b[^"]*"[^>]*>/i;
const SIGNATURE_CLASS = /\bclass="[^"]*\bgmail_signature\b(?!_)[^"]*"/gi;
const HAS_QUOTE = /\bclass="[^"]*\bgmail_quote\b/i;
const QUOTE_OPEN = /<(div|blockquote)\b[^>]*\bclass="[^"]*\bgmail_quote\b[^"]*"[^>]*>/i;
const SPACER = /(?:\s|<br(?:\s+clear="all")?\s*\/?>|<div><br><\/div>)*$/i;

/** The HTML with every quoted block removed: what the sender wrote, not what they quote. */
export function withoutQuotes(html: string): string {
  let out = html;
  for (let guard = 0; guard < 100; guard++) {
    const m = QUOTE_OPEN.exec(out);
    if (!m) break;
    const tag = m[1].toLowerCase();
    const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1;
    let end = out.length;
    let t: RegExpExecArray | null;
    while ((t = re.exec(out))) {
      depth += t[0][1] === '/' ? -1 : 1;
      if (depth === 0) {
        end = t.index + t[0].length;
        break;
      }
    }
    out = out.slice(0, m.index) + out.slice(end);
  }
  return out;
}

/** Signatures the owner's own message carries; a quoted correspondent's do not count. */
export function countSignatures(html: string): number {
  return (withoutQuotes(html).match(SIGNATURE_CLASS) ?? []).length;
}

export interface SpliceOptions {
  /** Signature to add when the draft has none. null = add nothing. */
  signature: Signature | null;
  placement: SignaturePlacement;
}

export interface HtmlSplice {
  html: string;
  signatureAdded: boolean;
  /** The typed part that was replaced. */
  oldTypedHtml: string;
  /** Everything kept verbatim from the first Gmail marker on (quote, attribution, signature). */
  keptTailHtml: string;
}

/**
 * Gmail's compose HTML is `<div dir="ltr">TYPED</div>` followed by the quote,
 * or with the signature inside that div for a new message. The typed region is
 * everything before the first Gmail structure marker (quote, attribution or
 * signature). When the marker sits inside the typed div, the tags that enclose
 * it are kept (without the text they also held), together with the blank
 * lines Gmail puts in front of a signature or quote.
 */
export function spliceGmailHtml(oldHtml: string, newBodyHtml: string, opts: SpliceOptions): HtmlSplice {
  const trailing = /\s*$/.exec(oldHtml)?.[0] ?? '';
  const html = oldHtml.slice(0, oldHtml.length - trailing.length);
  const marker = MARKER.exec(html);
  const cut = marker ? marker.index : html.length;
  const hasSig = countSignatures(oldHtml) > 0;
  const sig = hasSig ? null : opts.signature;
  const hasQuote = HAS_QUOTE.test(html);
  const spacer = (s: string) => SPACER.exec(s)?.[0] ?? '';

  let bodyInside = newBodyHtml;
  if (sig && !hasQuote) bodyInside += `<div><br></div>${signatureBlockNew(sig)}`;
  else if (sig && opts.placement === 'before-quote') bodyInside += signatureBlockBeforeQuote(sig);

  const outerMatch = /^\s*<div\b[^>]*>/i.exec(html);
  // A draft can start straight with the quote or signature; that div is not
  // a typed wrapper and must not be reopened around the new body.
  const outer = outerMatch && outerMatch.index + outerMatch[0].length <= cut ? outerMatch : null;
  let out: string;
  let oldTypedHtml: string;
  if (!outer) {
    oldTypedHtml = html.slice(0, cut);
    out = `<div dir="ltr">${bodyInside}</div>` + (cut < html.length ? '<br>' + html.slice(cut) : '');
  } else {
    const outerEnd = outer.index + outer[0].length;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = outerEnd;
    let closeIdx = -1;
    const open: Array<{ start: number; end: number }> = [];
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(html)) && t.index < cut) {
      if (t[0][1] === '/') {
        if (!open.length) {
          closeIdx = t.index;
          break;
        }
        open.pop();
      } else {
        open.push({ start: t.index, end: t.index + t[0].length });
      }
    }
    const head = html.slice(0, outerEnd);
    const between = closeIdx >= 0 ? html.slice(closeIdx + 6, cut) : '';
    if (closeIdx >= 0 && between.length === spacer(between).length) {
      oldTypedHtml = html.slice(outerEnd, closeIdx);
      out = head + bodyInside + html.slice(closeIdx);
    } else if (closeIdx >= 0) {
      // More typed blocks follow the first one (Gmail mobile writes sibling
      // divs): all of them up to the marker are what the person typed.
      oldTypedHtml = html.slice(outer.index, cut);
      out = `<div dir="ltr">${bodyInside}</div>` + spacer(between) + html.slice(cut);
    } else {
      // Everything before the marker is typed, including text inside the
      // tags that also enclose the signature.
      oldTypedHtml = html.slice(outerEnd, cut);
      out = head + bodyInside;
      let prev = outerEnd;
      for (const a of open) {
        out += spacer(html.slice(prev, a.start)) + html.slice(a.start, a.end);
        prev = a.end;
      }
      out += spacer(html.slice(prev, cut)) + html.slice(cut);
    }
  }
  let signatureAdded = false;
  if (sig) {
    signatureAdded = true;
    if (hasQuote && opts.placement !== 'before-quote') out += signatureBlockAfterQuote(sig, false);
  }
  return { html: out + trailing, signatureAdded, oldTypedHtml, keptTailHtml: html.slice(cut) };
}

// ---- plain text: keep everything after what the person typed ------------------

const IGNORABLE = /[\s*_\-•>]/;
const ATTRIBUTION = /(^|\n)[^\n]{0,300}(?:wrote|escribi[oó]|a [ée]crit|schrieb|ha scritto|escreveu|schreef|napisa[lł]|написал)\s*:?[ \t]*(?=\n|$)/i;
const FALLBACK_TAIL = [ATTRIBUTION, /(^|\n)-- ?(?=\n)/, /(^|\n)---------- Forwarded message/];

/**
 * Where the typed part ends in the plain-text alternative. Primary method:
 * walk the old text alongside the typed HTML's own text, ignoring whitespace
 * and the marks Gmail adds (bullets, *bold*), so a localized attribution line
 * or a signature without "-- " is still recognised as history. Fallback: the
 * attribution and separator patterns. null when neither finds a boundary.
 */
export function typedTextEnd(oldText: string, typedText: string): number | null {
  const want = typedText.replace(/\s+/g, '');
  if (!want) return 0;
  let i = 0;
  let j = 0;
  while (j < want.length && i < oldText.length) {
    if (oldText[i] === want[j]) {
      i++;
      j++;
    } else if (IGNORABLE.test(oldText[i])) i++;
    else if (IGNORABLE.test(want[j])) j++;
    else break;
  }
  while (j < want.length && IGNORABLE.test(want[j])) j++;
  if (j === want.length) {
    while (i < oldText.length && (oldText[i] === '*' || oldText[i] === '_')) i++;
    return i;
  }
  let idx: number | null = null;
  for (const re of FALLBACK_TAIL) {
    const m = re.exec(oldText);
    if (m) idx = Math.min(idx ?? Infinity, m.index + m[1].length);
  }
  return idx;
}

export function spliceGmailText(
  oldText: string,
  newBodyText: string,
  opts: SpliceOptions & { signatureAdded: boolean; hasQuote: boolean; oldTypedText: string },
): { text: string; keptTailText: string } {
  const text = oldText.replace(/\r\n?/g, '\n');
  const end = typedTextEnd(text, opts.oldTypedText);
  if (end === null) {
    throw new Error('[unsupported] Could not tell the typed text from the quoted history in the plain-text part of this draft. Nothing was changed.');
  }
  const body = wrapText(newBodyText);
  const tail = text.slice(end).replace(/^\s+/, '').replace(/\s+$/, '');
  const sig = opts.signatureAdded && opts.signature ? signatureText(opts.signature) : '';
  let out: string;
  if (!sig) out = tail ? `${body}\n\n${tail}\n` : `${body}\n`;
  else if (!opts.hasQuote) out = `${body}\n\n-- \n${sig}\n`;
  else if (opts.placement === 'before-quote') out = `${body}\n\n-- \n${sig}\n\n${tail}\n`;
  else out = `${body}\n\n${tail}\n\n-- \n${sig}\n`;
  return { text: out, keptTailText: tail };
}

// ---- the whole edit ------------------------------------------------------------

export interface HumanDraftBody {
  body?: string;
  bodyBlocks?: RichBodyBlock[];
}

export function typedBody(b: HumanDraftBody): { html: string; text: string } {
  if (b.body !== undefined && b.bodyBlocks !== undefined) throw new Error('Pass body or bodyBlocks, not both.');
  if (b.bodyBlocks !== undefined) return { html: richBodyToHtml(b.bodyBlocks), text: richBodyToText(b.bodyBlocks) };
  if (b.body === undefined || !b.body.trim()) throw new Error('Pass body or bodyBlocks.');
  return { html: textToGmailHtml(b.body, 'reply'), text: b.body.trim() };
}

export interface RevisedRaw {
  raw: string;
  signatureAdded: boolean;
  signatureCount: number;
  keptTailHtml: string;
  keptTailText: string;
}

/** A single-part message's headers minus Content-Type and Content-Transfer-Encoding. */
function keptHeaders(raw: string, root: MimePart): string {
  return raw
    .slice(0, root.bodyStart)
    .replace(/\r?\n\r?\n$/, '')
    .split(/\r?\n(?![ \t])/)
    .filter((h) => !/^content-(type|transfer-encoding)\s*:/i.test(h))
    .join('\r\n');
}

const PLAIN_HISTORY = /(^|\n)>|(^|\n)-- ?\n|(^|\n)-{5,} ?Forwarded message/;

/** Rewrite the typed part of a raw draft. Returns the new raw (binary string). */
export function reviseRawDraft(raw: string, body: HumanDraftBody, opts: SpliceOptions): RevisedRaw {
  const root = parseMime(raw);
  const { html: htmlLeaf, text: textLeaf } = bodyLeaves(root);
  const typed = typedBody(body);
  if (!htmlLeaf && !textLeaf) throw new Error('[unsupported] This draft has no text body part to edit.');

  if (htmlLeaf) {
    const oldHtml = decodeLeaf(raw, htmlLeaf);
    const spliced = spliceGmailHtml(oldHtml, typed.html, opts);
    if (htmlLeaf === root) {
      // The whole message is one HTML part: keep every header except the two
      // that describe the body, which are rewritten for the new content.
      return {
        raw: `${keptHeaders(raw, root)}\r\n${leafSource('text/html', spliced.html)}\r\n`,
        signatureAdded: spliced.signatureAdded,
        signatureCount: countSignatures(spliced.html),
        keptTailHtml: spliced.keptTailHtml,
        keptTailText: '',
      };
    }
    const edits = [{ start: htmlLeaf.start, end: htmlLeaf.end, text: leafSource('text/html', spliced.html) }];
    let keptTailText = '';
    if (textLeaf) {
      // Same draft in two formats: both must keep the same history.
      const t = spliceGmailText(decodeLeaf(raw, textLeaf), typed.text, {
        ...opts,
        signatureAdded: spliced.signatureAdded,
        hasQuote: HAS_QUOTE.test(oldHtml),
        oldTypedText: htmlToText(spliced.oldTypedHtml),
      });
      keptTailText = t.keptTailText;
      edits.push({ start: textLeaf.start, end: textLeaf.end, text: leafSource('text/plain', t.text) });
    }
    return { raw: replaceRanges(raw, edits), signatureAdded: spliced.signatureAdded, signatureCount: countSignatures(spliced.html), keptTailHtml: spliced.keptTailHtml, keptTailText };
  }

  // Plain text only. It can become text plus HTML only when there is no
  // quoted history or signature to carry, since a plain quote has no Gmail
  // structure to keep in the HTML version.
  const leaf = textLeaf as MimePart;
  const oldText = decodeLeaf(raw, leaf).replace(/\r\n?/g, '\n');
  if (PLAIN_HISTORY.test(oldText) || ATTRIBUTION.test(oldText)) {
    throw new Error('[unsupported] This draft is plain text with quoted history or a signature. Editing it would lose that history in the formatted version, so nothing was changed. Ask the owner to switch it to rich formatting in Gmail, or edit it by hand.');
  }
  const spliced = spliceGmailHtml('', typed.html, opts);
  const newText = spliceGmailText('', typed.text, { ...opts, signatureAdded: spliced.signatureAdded, hasQuote: false, oldTypedText: '' }).text;
  const b = '000000000000' + createHash('sha256').update(raw).digest('hex').slice(0, 12);
  const alt =
    `Content-Type: multipart/alternative; boundary="${b}"\r\n\r\n` +
    `--${b}\r\n${leafSource('text/plain', newText)}\r\n--${b}\r\n${leafSource('text/html', spliced.html)}\r\n--${b}--`;
  const result = { signatureAdded: spliced.signatureAdded, signatureCount: countSignatures(spliced.html), keptTailHtml: '', keptTailText: '' };
  if (leaf === root) return { raw: `${keptHeaders(raw, root)}\r\n${alt}\r\n`, ...result };
  return { raw: replaceRanges(raw, [{ start: leaf.start, end: leaf.end, text: alt }]), ...result };
}

// ---- comparing before and after -------------------------------------------------

const KEPT_HEADERS = ['from', 'to', 'cc', 'bcc', 'subject', 'in-reply-to', 'references'];

export interface DraftFingerprint {
  headers: Record<string, string | null>;
  attachments: Array<{ name: string; sha256: string; bytes: number }>;
  html: string;
  text: string;
}

export function fingerprint(raw: string): DraftFingerprint {
  const root = parseMime(raw);
  const headers: Record<string, string | null> = {};
  for (const h of KEPT_HEADERS) headers[h] = root.headers.get(h)?.replace(/\s+/g, ' ').trim() ?? null;
  const { html, text } = bodyLeaves(root);
  const atts = leaves(root)
    .filter((p) => p !== html && p !== text && (isAttachment(p) || !p.contentType.startsWith('text/')))
    .map((p) => {
      const bytes = leafBytes(raw, p);
      const name = param(p.headers.get('content-disposition'), 'filename') ?? param(p.headers.get('content-type'), 'name') ?? p.contentType;
      return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    });
  return { headers, attachments: atts, html: html ? decodeLeaf(raw, html) : '', text: text ? decodeLeaf(raw, text) : '' };
}

export interface ReviseHumanDraftOptions extends HumanDraftBody {
  draftId: string;
  /** The owner's own words asking for this, recorded in the audit log. */
  request: string;
  signature: Signature | null;
  placement: SignaturePlacement;
  backupDir: string;
  now?: () => Date;
}

export interface ReviseHumanDraftResult {
  draftId: string;
  messageId?: string;
  previousMessageId?: string;
  threadId?: string;
  origin: RawDraft['origin'];
  backup: { eml: string; json: string };
  verification: {
    recipientsAndSubjectUnchanged: boolean;
    threadingUnchanged: boolean;
    sameConversation: boolean;
    attachmentsUnchanged: boolean;
    newBodyPresent: boolean;
    historyPreserved: boolean;
    signatureCount: number;
    signatureAddedNow: boolean;
    problems: string[];
  };
  draft?: Draft;
}

function writePrivate(file: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, data, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* not POSIX */
  }
}

function plainStart(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 40);
}

export async function reviseHumanDraft(provider: HumanDraftCapable, o: ReviseHumanDraftOptions): Promise<ReviseHumanDraftResult> {
  if (!o.request || o.request.trim().length < 8) throw new Error('request must quote what the owner asked for.');
  const before = await provider.getDraftRaw(o.draftId, { includeUnowned: true });
  const beforeBytes = Uint8Array.from(Buffer.from(before.rawB64, 'base64url'));
  const localSha = createHash('sha256').update(beforeBytes).digest('hex');
  if (localSha !== before.sha256) throw new Error('[gmail_error] The draft source did not match its digest; nothing was changed.');
  const beforeRaw = bytesToBinary(beforeBytes);

  // Backup first. If anything below fails, the owner's words are on disk.
  const stamp = (o.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const base = path.join(o.backupDir, `${before.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}`);
  const backup = { eml: `${base}.eml`, json: `${base}.json` };
  writePrivate(backup.eml, beforeBytes);
  writePrivate(
    backup.json,
    JSON.stringify(
      {
        draftId: before.id,
        messageId: before.messageId,
        threadId: before.threadId,
        sha256: before.sha256,
        origin: before.origin,
        savedAt: new Date().toISOString(),
        request: o.request,
        restore: 'The .eml beside this file is the exact draft source as Gmail held it. To restore, create a draft from it in the same thread (gmail-send createDraft with this raw and threadId), or open it in any mail client.',
      },
      null,
      2,
    ),
  );

  const revised = reviseRawDraft(beforeRaw, o, { signature: o.signature, placement: o.placement });
  const newB64 = Buffer.from(binaryToBytes(revised.raw)).toString('base64url');
  const draft = await provider.updateDraftRaw(before.id, {
    rawB64: newB64,
    threadId: before.threadId,
    expectedSha256: before.sha256,
    expectedMessageId: before.messageId,
  });

  // Read it back from Gmail and check what matters actually held.
  const after = await provider.getDraftRaw(draft.id, { includeUnowned: true });
  const afterRaw = bytesToBinary(Uint8Array.from(Buffer.from(after.rawB64, 'base64url')));
  const fb = fingerprint(beforeRaw);
  const fa = fingerprint(afterRaw);
  const problems: string[] = [];
  const same = (k: string) => (fb.headers[k] ?? '') === (fa.headers[k] ?? '');
  const recipientsAndSubjectUnchanged = ['from', 'to', 'cc', 'bcc', 'subject'].every(same);
  if (!recipientsAndSubjectUnchanged) problems.push('Recipients or subject differ from the original draft.');
  const threadingUnchanged = ['in-reply-to', 'references'].every(same);
  if (!threadingUnchanged) problems.push('Threading headers differ from the original draft.');
  const sameConversation = !before.threadId || after.threadId === before.threadId;
  if (!sameConversation) problems.push('The draft is no longer in the same conversation.');
  const attKey = (a: DraftFingerprint['attachments']) => a.map((x) => `${x.name}:${x.sha256}`).sort().join('|');
  const attachmentsUnchanged = attKey(fb.attachments) === attKey(fa.attachments);
  if (!attachmentsUnchanged) problems.push('Attachments differ from the original draft.');
  const expected = plainStart(typedBody(o).text);
  const savedText = fa.text || htmlToText(fa.html);
  const newBodyPresent = !!expected && savedText.replace(/\s+/g, ' ').includes(expected);
  if (!newBodyPresent) problems.push('The saved draft does not start with the new text.');
  // The quote, attribution and any signature must have come through verbatim.
  const flat = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
  const lf = (s: string) => s.replace(/\r\n?/g, '\n');
  const historyPreserved = lf(fa.html).includes(lf(revised.keptTailHtml)) && flat(fa.text).includes(flat(revised.keptTailText));
  if (!historyPreserved) problems.push('The quoted history or signature did not come through unchanged.');
  const signatureCount = countSignatures(fa.html);
  if (signatureCount > 1) problems.push(`The saved draft carries ${signatureCount} signatures.`);
  if (o.signature && signatureCount === 0) problems.push('The saved draft has no signature.');

  // Append-only audit trail: who asked, which message was replaced, where the backup is.
  const log = path.join(o.backupDir, 'edits.jsonl');
  fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), draftId: after.id, from: before.messageId, to: after.messageId, request: o.request, backup: backup.eml, problems }) + '\n', { mode: 0o600 });
  return {
    draftId: after.id,
    messageId: after.messageId,
    previousMessageId: before.messageId,
    threadId: after.threadId,
    origin: before.origin,
    backup,
    verification: {
      recipientsAndSubjectUnchanged,
      threadingUnchanged,
      sameConversation,
      attachmentsUnchanged,
      newBodyPresent,
      historyPreserved,
      signatureCount,
      signatureAddedNow: revised.signatureAdded,
      problems,
    },
    draft,
  };
}
