/**
 * Editing a draft the owner wrote in Gmail, in place: only the typed part
 * changes; recipients, Bcc, threading, quote, attachments and an existing
 * signature are kept exactly; a signature is added at most once; the edit is
 * backed up, guarded against concurrent typing, and verified after saving.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Draft, RichBodyBlock, Signature } from '../src/core/types.js';
import { quotedPrintable } from '../src/core/mime.js';
import { bodyLeaves, countSignatures, decodeLeaf, fingerprint, parseMime, reviseHumanDraft, reviseRawDraft, spliceGmailHtml } from '../src/human-draft.js';
import type { HumanDraftCapable, RawDraft } from '../src/provider.js';

const SIG: Signature = { id: 'owner@example.com', name: 'Owner', html: '<div dir="ltr">Jason Long<br>CEO Tangent Solutions</div>', isDefault: true };
const QUOTE =
  '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Mon, Dec 14, 2026 at 9:32 AM Stefan Bucur &lt;<a href="mailto:stefan@jhmediagroup.com">stefan@jhmediagroup.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Hey Jason and Michelle,<div><b>Is it possible to transfer the support contract?</b></div></div></blockquote></div>';
const UI_SIG_AFTER = `<div><br clear="all"></div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div>`;
const QUOTE_TEXT = 'On Mon, Dec 14, 2026 at 9:32 AM Stefan Bucur <stefan@jhmediagroup.com>\nwrote:\n\n> Hey Jason and Michelle,\n> *Is it possible to transfer the support contract?*\n';

const BLOCKS: RichBodyBlock[] = [
  { type: 'paragraph', runs: [{ text: 'Hey Stefan,' }] },
  { type: 'paragraph', runs: [{ text: 'Here is how I would ' }, { text: 'proceed', bold: true }, { text: ':' }] },
  { type: 'bulletedList', items: [[{ text: 'Confirm the paying entity' }], [{ text: 'Draft the addendum', link: 'https://example.com/addendum' }]] },
  { type: 'numberedList', items: [[{ text: 'Approve' }], [{ text: 'Switch' }]] },
  { type: 'paragraph', runs: [{ text: 'Thank you!' }] },
];

function alt(html: string, text: string, boundary = '000000000000abcdef012345'): string {
  return (
    `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(text)}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(html)}\r\n--${boundary}--`
  );
}

const HEADERS =
  'MIME-Version: 1.0\r\nDate: Thu, 17 Dec 2026 16:20:00 -0600\r\nReferences: <CADS3HiV@mail.gmail.com>\r\nIn-Reply-To: <CADS3HiV@mail.gmail.com>\r\nSubject: Re: Shepherd.org SMW contract\r\nFrom: Jason Long <owner@example.com>\r\nTo: Stefan Bucur <stefan@jhmediagroup.com>\r\nCc: Michelle <michelle@jhmediagroup.com>\r\nBcc: ledger@example.com\r\n';

function replyDraft(withSig: boolean): string {
  const html = `<div dir="ltr">Hey Stefan,</div><br>${QUOTE}${withSig ? UI_SIG_AFTER : ''}\r\n`;
  const text = `Hey Stefan,\n\n${QUOTE_TEXT}${withSig ? '\n-- \nJason Long\nCEO Tangent Solutions\n' : ''}`;
  return `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
}

function withAttachment(inner: string): string {
  const pdf = Buffer.from('%PDF-1.4\n\u0000ÿ binary bytes \u0080\n', 'latin1').toString('base64');
  const innerBody = inner.slice(inner.indexOf('\r\n\r\n') + 4);
  return (
    `${HEADERS}Content-Type: multipart/mixed; boundary="000000000000mixed0000001"\r\n\r\n--000000000000mixed0000001\r\n` +
    `Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${innerBody.replace(/\r\n$/, '')}\r\n` +
    `--000000000000mixed0000001\r\nContent-Type: application/pdf; name="SOW.pdf"\r\nContent-Disposition: attachment; filename="SOW.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${pdf}\r\n--000000000000mixed0000001--\r\n`
  );
}

function htmlOf(raw: string): string {
  return decodeLeaf(raw, bodyLeaves(parseMime(raw)).html!);
}
function textOf(raw: string): string {
  return decodeLeaf(raw, bodyLeaves(parseMime(raw)).text!).replace(/\r\n/g, '\n');
}

describe('splicing the typed part of a Gmail draft', () => {
  it('reply with Gmail\'s signature under the quote: body replaced, quote and signature kept once', () => {
    const out = reviseRawDraft(replyDraft(true), { bodyBlocks: BLOCKS }, { signature: SIG, placement: 'after-quote' });
    const html = htmlOf(out.raw);
    expect(html.startsWith('<div dir="ltr"><div>Hey Stefan,</div>')).toBe(true);
    expect(html).toContain('<b>proceed</b>');
    expect(html).toContain('<ul><li>Confirm the paying entity</li><li><a href="https://example.com/addendum" target="_blank" rel="noopener noreferrer">Draft the addendum</a></li></ul>');
    expect(html).toContain('<ol><li>Approve</li><li>Switch</li></ol>');
    expect(html).toContain(QUOTE);
    expect(html).toContain(UI_SIG_AFTER);
    expect(countSignatures(html)).toBe(1);
    expect(out.signatureAdded).toBe(false);
    const text = textOf(out.raw);
    expect(text.startsWith('Hey Stefan,\n\nHere is how I would proceed:')).toBe(true);
    expect(text).toContain('wrote:\n\n> Hey Jason and Michelle,');
    expect(text.match(/^-- $/gm)).toHaveLength(1);
  });

  it('reply with no signature yet: the configured one is added once, under the quote', () => {
    const out = reviseRawDraft(replyDraft(false), { bodyBlocks: BLOCKS }, { signature: SIG, placement: 'after-quote' });
    const html = htmlOf(out.raw);
    expect(out.signatureAdded).toBe(true);
    expect(countSignatures(html)).toBe(1);
    expect(html.indexOf('gmail_signature')).toBeGreaterThan(html.indexOf('gmail_quote'));
    expect(textOf(out.raw)).toMatch(/> \*Is it possible to transfer the support contract\?\*\n\n-- \nJason Long/);
    // Revising again does not add a second one.
    const again = reviseRawDraft(out.raw, { body: 'Hey Stefan,\n\nShorter.\n\nThank you!' }, { signature: SIG, placement: 'after-quote' });
    expect(countSignatures(htmlOf(again.raw))).toBe(1);
    expect(textOf(again.raw).match(/^-- $/gm)).toHaveLength(1);
  });

  it('signature "none" adds nothing to a draft without one', () => {
    const out = reviseRawDraft(replyDraft(false), { body: 'Hey Stefan,\n\nOk.' }, { signature: null, placement: 'after-quote' });
    expect(countSignatures(htmlOf(out.raw))).toBe(0);
  });

  it('a new (standalone) message keeps the signature inside the typed div with Gmail\'s spacer', () => {
    const html = `<div dir="ltr">Hi team,<div>Notes to follow.</div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">${SIG.html}</div></div>\r\n`;
    const out = spliceGmailHtml(html, '<div>Hi team,</div><div><br></div><div>Agenda attached.</div>', { signature: SIG, placement: 'after-quote' });
    expect(out.html).toBe(`<div dir="ltr"><div>Hi team,</div><div><br></div><div>Agenda attached.</div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">${SIG.html}</div></div>\r\n`);
    expect(out.signatureAdded).toBe(false);
  });

  it('a new message with no signature gets one inside the div', () => {
    const out = spliceGmailHtml('<div dir="ltr">Hi team,</div>\r\n', '<div>Hi all,</div>', { signature: SIG, placement: 'after-quote' });
    expect(out.html).toContain('<div>Hi all,</div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">');
    expect(countSignatures(out.html)).toBe(1);
  });

  it('a signature the owner placed above the quote stays there', () => {
    const html = `<div dir="ltr">Hey<br clear="all"><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div></div><br>${QUOTE}\r\n`;
    const out = spliceGmailHtml(html, '<div>Hey Stefan,</div>', { signature: SIG, placement: 'before-quote' });
    expect(out.html).toBe(`<div dir="ltr"><div>Hey Stefan,</div><br clear="all"><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div></div><br>${QUOTE}\r\n`);
  });

  it('keeps every header, the Bcc and attachment bytes; only the two body parts change', () => {
    const raw = withAttachment(replyDraft(true));
    const out = reviseRawDraft(raw, { bodyBlocks: BLOCKS }, { signature: SIG, placement: 'after-quote' });
    expect(out.raw.slice(0, out.raw.indexOf('\r\n\r\n'))).toBe(raw.slice(0, raw.indexOf('\r\n\r\n')));
    const before = fingerprint(raw);
    const after = fingerprint(out.raw);
    expect(after.headers).toEqual(before.headers);
    expect(after.headers.bcc).toBe('ledger@example.com');
    expect(after.attachments).toEqual(before.attachments);
    expect(after.attachments).toHaveLength(1);
    const tail = (s: string) => s.slice(s.indexOf('--000000000000mixed0000001\r\nContent-Type: application/pdf'));
    expect(tail(out.raw)).toBe(tail(raw));
  });

  it('a plain-text-only draft becomes text plus HTML so formatting survives', () => {
    const raw = `From: Jason Long <owner@example.com>\r\nTo: stefan@jhmediagroup.com\r\nSubject: Note\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nHey Stefan,\r\n`;
    const out = reviseRawDraft(raw, { bodyBlocks: BLOCKS }, { signature: null, placement: 'after-quote' });
    const root = parseMime(out.raw);
    expect(root.contentType).toBe('multipart/alternative');
    expect(htmlOf(out.raw)).toContain('<ul>');
    expect(out.raw.startsWith('From: Jason Long <owner@example.com>\r\nTo: stefan@jhmediagroup.com\r\nSubject: Note\r\n')).toBe(true);
  });
});

class FakeHumanProvider implements HumanDraftCapable {
  raw: string;
  messageId = 'm1';
  saves = 0;
  constructor(
    raw: string,
    public id = 'r-4436393622087156059',
    public threadId = 't1',
    public tamper?: (raw: string) => string,
  ) {
    this.raw = raw;
  }
  private sha() {
    return createHash('sha256').update(Buffer.from(this.raw, 'latin1')).digest('hex');
  }
  async getDraftRaw(): Promise<RawDraft> {
    return { id: this.id, messageId: this.messageId, threadId: this.threadId, rawB64: Buffer.from(this.raw, 'latin1').toString('base64url'), sha256: this.sha(), origin: 'human' };
  }
  async updateDraftRaw(id: string, input: { rawB64: string; expectedSha256: string; expectedMessageId?: string }): Promise<Draft> {
    if (input.expectedSha256 !== this.sha()) throw new Error('[conflict] Draft changed after you read it.');
    let next = Buffer.from(input.rawB64, 'base64url').toString('latin1');
    if (this.tamper) next = this.tamper(next);
    this.raw = next;
    this.messageId = 'm' + (2 + this.saves++);
    return { id, threadId: this.threadId, message: { id: this.messageId, threadId: this.threadId, from: { email: 'owner@example.com' }, to: [], cc: [], bcc: [], subject: 'Re: x', date: new Date(), labelIds: ['DRAFT'] }, updatedAt: new Date(), origin: 'human' } as Draft;
  }
}

describe('reviseHumanDraft (service)', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gs-backup-'));

  it('backs up the exact source, saves in place, and verifies the result', async () => {
    const original = withAttachment(replyDraft(true));
    const p = new FakeHumanProvider(original);
    const dir = tmp();
    const res = await reviseHumanDraft(p, { draftId: p.id, bodyBlocks: BLOCKS, request: 'Jason: "finish my reply to Stefan"', signature: SIG, placement: 'after-quote', backupDir: dir, now: () => new Date('2026-12-17T23:00:00Z') });
    expect(res.draftId).toBe('r-4436393622087156059');
    expect(res.previousMessageId).toBe('m1');
    expect(fs.readFileSync(res.backup.eml).toString('latin1')).toBe(original);
    expect(JSON.parse(fs.readFileSync(res.backup.json, 'utf8')).sha256).toBe(createHash('sha256').update(Buffer.from(original, 'latin1')).digest('hex'));
    expect(res.verification).toMatchObject({ recipientsAndSubjectUnchanged: true, threadingUnchanged: true, sameConversation: true, attachmentsUnchanged: true, newBodyPresent: true, signatureCount: 1, problems: [] });
    expect(fs.readFileSync(path.join(dir, 'edits.jsonl'), 'utf8')).toContain('finish my reply to Stefan');
    expect(p.saves).toBe(1);
  });

  it('a draft the owner saved after it was read is not overwritten', async () => {
    const p = new FakeHumanProvider(replyDraft(false));
    const orig = p.getDraftRaw.bind(p);
    // The owner types between our read and our save.
    p.getDraftRaw = async () => {
      const r = await orig();
      p.raw = p.raw.replace('Hey Stefan,', 'Hey Stefan, typing now');
      return r;
    };
    await expect(reviseHumanDraft(p, { draftId: p.id, body: 'Hey Stefan,\n\nDone.', request: 'Jason: finish it', signature: SIG, placement: 'after-quote', backupDir: tmp() })).rejects.toThrow(/\[conflict\]/);
    expect(p.raw).toContain('typing now');
    expect(p.saves).toBe(0);
  });

  it('reports, rather than hides, a save that came back with different recipients', async () => {
    const p = new FakeHumanProvider(replyDraft(true), undefined, undefined, (raw) => raw.replace('To: Stefan Bucur <stefan@jhmediagroup.com>', 'To: someone@else.example'));
    const res = await reviseHumanDraft(p, { draftId: p.id, body: 'Hey Stefan,\n\nDone.\n\nThank you!', request: 'Jason: finish it', signature: SIG, placement: 'after-quote', backupDir: tmp() });
    expect(res.verification.recipientsAndSubjectUnchanged).toBe(false);
    expect(res.verification.problems.join(' ')).toMatch(/Recipients or subject differ/);
  });

  it('requires the owner\'s request', async () => {
    const p = new FakeHumanProvider(replyDraft(true));
    await expect(reviseHumanDraft(p, { draftId: p.id, body: 'x', request: '', signature: SIG, placement: 'after-quote', backupDir: tmp() })).rejects.toThrow(/request/);
  });
});

describe('2026-12-17 review findings (MIME)', () => {
  const sigNone = { signature: null, placement: 'after-quote' as const };

  it('M1: a non-UTF-8 quote is decoded once with its charset and saved intact', () => {
    const raw =
      `${HEADERS}Content-Type: multipart/alternative; boundary="bb"\r\n\r\n--bb\r\nContent-Type: text/plain; charset="iso-8859-1"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHey,\r\n\r\nOn Mon, Dana wrote:\r\n> caf=E9\r\n--bb\r\nContent-Type: text/html; charset="iso-8859-1"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<div dir=3D"ltr">Hey,</div><br><div class=3D"gmail_quote"><blockquote class=3D"gmail_quote">caf=E9</blockquote></div>\r\n--bb--\r\n`;
    const out = reviseRawDraft(raw, { body: 'Hey Dana,\n\nYes.' }, sigNone);
    expect(htmlOf(out.raw)).toContain('<blockquote class="gmail_quote">café</blockquote>');
    expect(textOf(out.raw)).toContain('> café');
    const bad = raw.replace(/iso-8859-1/g, 'x-made-up');
    expect(() => reviseRawDraft(bad, { body: 'x' }, sigNone)).toThrow(/^\[unsupported\] .*charset/);
  });

  it('M2: a plain-text-only reply with history is refused; an HTML-only reply keeps its history', () => {
    const plain = `From: Jason Long <owner@example.com>\r\nTo: dana@partner.example\r\nSubject: Re: x\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nHey Dana,\r\n\r\nOn Mon, Dana wrote:\r\n> numbers\r\n`;
    expect(() => reviseRawDraft(plain, { body: 'Hey Dana,\n\nOk.' }, sigNone)).toThrow(/^\[unsupported\] This draft is plain text with quoted history/);
    const htmlOnly = `From: Jason Long <owner@example.com>\r\nTo: dana@partner.example\r\nSubject: Re: x\r\nContent-Type: text/html; charset="UTF-8"\r\n\r\n<div dir="ltr">Hey,</div><br>${QUOTE}\r\n`;
    const out = reviseRawDraft(htmlOnly, { body: 'Hey Stefan,\n\nOk.' }, sigNone);
    expect(parseMime(out.raw).contentType).toBe('text/html');
    expect(htmlOf(out.raw)).toContain(QUOTE);
  });

  it('M3: a localized attribution line does not cost the plain-text history', () => {
    const html = `<div dir="ltr">Bonjour,</div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">Le lun. 14 déc. 2026, Dana a écrit :<br></div><blockquote class="gmail_quote">Chiffres</blockquote></div>\r\n`;
    const text = 'Bonjour,\n\nLe lun. 14 déc. 2026, Dana a écrit :\n\n> Chiffres\n';
    const raw = `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
    const out = reviseRawDraft(raw, { body: 'Bonjour Dana,\n\nOui.' }, sigNone);
    expect(textOf(out.raw)).toBe('Bonjour Dana,\n\nOui.\n\nLe lun. 14 déc. 2026, Dana a écrit :\n\n> Chiffres\n');
    expect(out.keptTailText).toContain('> Chiffres');
  });

  it('M4: a signature above the quote survives in plain text, also on a second revision', () => {
    const html = `<div dir="ltr">Hey<br clear="all"><div><br></div><div dir="ltr" class="gmail_signature">${SIG.html}</div></div><br>${QUOTE}\r\n`;
    const text = `Hey\n\nJason Long\nCEO Tangent Solutions\n\n${QUOTE_TEXT}`;
    const raw = `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
    const once = reviseRawDraft(raw, { body: 'Hey Stefan,\n\nFirst.' }, { signature: SIG, placement: 'before-quote' });
    expect(textOf(once.raw)).toMatch(/^Hey Stefan,\n\nFirst\.\n\nJason Long\nCEO Tangent Solutions\n\nOn Mon/);
    const twice = reviseRawDraft(once.raw, { body: 'Hey Stefan,\n\nSecond.' }, { signature: SIG, placement: 'before-quote' });
    expect(textOf(twice.raw)).toMatch(/^Hey Stefan,\n\nSecond\.\n\nJason Long\nCEO Tangent Solutions\n\nOn Mon/);
    expect(countSignatures(htmlOf(twice.raw))).toBe(1);
    // And our own before-quote insertion round-trips too.
    const own = reviseRawDraft(replyDraft(false), { body: 'Hey Stefan,\n\nA.' }, { signature: SIG, placement: 'before-quote' });
    const again = reviseRawDraft(own.raw, { body: 'Hey Stefan,\n\nB.' }, { signature: SIG, placement: 'before-quote' });
    expect(textOf(again.raw)).toMatch(/^Hey Stefan,\n\nB\.\n\n-- \nJason Long/);
    expect(countSignatures(htmlOf(again.raw))).toBe(1);
  });

  it('M5: old typed text nested beside the signature is dropped, the signature wrapper kept', () => {
    const html = `<div dir="ltr"><div>Old first</div><div>Old second<div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div></div></div>\r\n`;
    const out = spliceGmailHtml(html, '<div>New text</div>', { signature: SIG, placement: 'after-quote' });
    expect(out.html).not.toContain('Old');
    expect(out.html).toBe(`<div dir="ltr"><div>New text</div><div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div></div></div>\r\n`);
    expect(countSignatures(out.html)).toBe(1);
  });

  it('M6: a correspondent\'s signature inside the quote is not mistaken for the owner\'s', () => {
    const quotedWithSig = QUOTE.replace('</blockquote>', '<div dir="ltr" class="gmail_signature">Stefan Bucur<br>JHMG</div></blockquote>');
    const html = `<div dir="ltr">Hey Stefan,</div><br>${quotedWithSig}\r\n`;
    expect(countSignatures(html)).toBe(0);
    const out = spliceGmailHtml(html, '<div>Hey Stefan,</div>', { signature: SIG, placement: 'after-quote' });
    expect(out.signatureAdded).toBe(true);
    expect(countSignatures(out.html)).toBe(1);
    expect(out.html).toContain('Stefan Bucur<br>JHMG');
  });
});

describe('2026-12-17 end-pass findings (Gemini, MIME)', () => {
  const sigNone = { signature: null, placement: 'after-quote' as const };

  it('G5: an HTML-only draft keeps every header, and verification reads its HTML', async () => {
    const htmlOnly = `${HEADERS}Content-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(`<div dir="ltr">Hey,</div><br>${QUOTE}`)}\r\n`;
    const out = reviseRawDraft(htmlOnly, { body: 'Hey Stefan,\n\nOk.' }, sigNone);
    expect(fingerprint(out.raw).headers).toEqual(fingerprint(htmlOnly).headers);
    expect(out.raw.startsWith(HEADERS.trimEnd())).toBe(true);
    expect(htmlOf(out.raw)).toContain(QUOTE);
    const p = new FakeHumanProvider(htmlOnly);
    const res = await reviseHumanDraft(p, { draftId: p.id, body: 'Hey Stefan,\n\nOk.', request: 'Jason: finish it', signature: null, placement: 'after-quote', backupDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gs-')) });
    expect(res.verification.problems).toEqual([]);
  });

  it('G6: a draft that starts straight with the quote gets a fresh typed div in front', () => {
    const html = `${QUOTE}\r\n`;
    const out = spliceGmailHtml(html, '<div>Hey Stefan,</div>', sigNone);
    expect(out.html).toBe(`<div dir="ltr"><div>Hey Stefan,</div></div><br>${QUOTE}\r\n`);
  });

  it('G7: old typed text nested beside the signature leaves the plain text as well', () => {
    const html = `<div dir="ltr"><div>Old first</div><div>Old second<div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature">${SIG.html}</div></div></div>\r\n`;
    const text = 'Old first\nOld second\n\n-- \nJason Long\nCEO Tangent Solutions\n';
    const raw = `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
    const out = reviseRawDraft(raw, { body: 'New text' }, { signature: SIG, placement: 'after-quote' });
    expect(htmlOf(out.raw)).not.toContain('Old');
    expect(textOf(out.raw)).toBe('New text\n\n-- \nJason Long\nCEO Tangent Solutions\n');
  });

  it('G8: sibling typed divs before the quote are all replaced', () => {
    const html = `<div>First</div><div>Second</div><br>${QUOTE}\r\n`;
    const text = `First\nSecond\n\n${QUOTE_TEXT}`;
    const raw = `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
    const out = reviseRawDraft(raw, { body: 'Hey Stefan,\n\nNew.' }, sigNone);
    expect(htmlOf(out.raw)).not.toMatch(/First|Second/);
    expect(htmlOf(out.raw)).toContain(QUOTE);
    expect(textOf(out.raw)).not.toMatch(/First|Second/);
    expect(textOf(out.raw)).toContain('wrote:\n\n> Hey Jason and Michelle,');
  });

  it('G9: a plain-text forward is history, so it is refused rather than wiped', () => {
    const plain = `From: Jason Long <owner@example.com>\r\nTo: dana@partner.example\r\nSubject: Fwd: x\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nHey Dana,\r\n\r\n---------- Forwarded message ---------\r\nFrom: Alice <alice@example.com>\r\n\r\nOriginal body\r\n`;
    expect(() => reviseRawDraft(plain, { body: 'Hey Dana,\n\nSee below.' }, sigNone)).toThrow(/^\[unsupported\]/);
  });

  it('G10: a boundary that prefixes another boundary does not split the inner part', () => {
    const inner = `Content-Type: multipart/alternative; boundary="----=_Part_10"\r\n\r\n------=_Part_10\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nHey\r\n------=_Part_10\r\nContent-Type: text/html; charset="UTF-8"\r\n\r\n<div dir="ltr">Hey</div>\r\n------=_Part_10--`;
    const raw = `${HEADERS}Content-Type: multipart/mixed; boundary="----=_Part_1"\r\n\r\n------=_Part_1\r\n${inner}\r\n------=_Part_1\r\nContent-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n------=_Part_1--\r\n`;
    const root = parseMime(raw);
    expect(root.children).toHaveLength(2);
    expect(root.children[0].children).toHaveLength(2);
    const out = reviseRawDraft(raw, { body: 'Hello' }, sigNone);
    expect(fingerprint(out.raw).attachments).toEqual(fingerprint(raw).attachments);
    expect(htmlOf(out.raw)).toContain('Hello');
  });

  it('G11: a bold typed line leaves no stray emphasis mark in the plain text', () => {
    const html = `<div dir="ltr"><b>Hey Stefan,</b></div><br>${QUOTE}\r\n`;
    const text = `*Hey Stefan,*\n\n${QUOTE_TEXT}`;
    const raw = `${HEADERS}Content-Type: multipart/alternative; boundary="000000000000abcdef012345"\r\n\r\n${alt(html, text)}\r\n`;
    const out = reviseRawDraft(raw, { body: 'Hey Stefan,\n\nOk.' }, sigNone);
    expect(textOf(out.raw)).toMatch(/^Hey Stefan,\n\nOk\.\n\nOn Mon/);
  });
});
