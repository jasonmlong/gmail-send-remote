// ==========================================
// FILE: GmailAdapter.gs
// Gmail access for the gmail-send Apps Script API: profile, threads,
// messages, signatures (sendAs settings) and drafts (raw MIME through the
// Advanced Gmail Service so To/Cc/Bcc and threading headers are exact).
// ==========================================

function allowSend_() {
  return PropertiesService.getScriptProperties().getProperty('GMAIL_SEND_ALLOW_SEND') === '1';
}

/**
 * Editing a draft the owner wrote by hand. Off by default and only switchable
 * from the editor (setAllowHumanDraftEdit), never over the wire, so a leaked
 * read+draft token alone cannot overwrite personal drafts.
 */
function allowHumanDraftEdit_() {
  return PropertiesService.getScriptProperties().getProperty('GMAIL_SEND_ALLOW_HUMAN_DRAFT_EDIT') === '1';
}

/** Writing the Gmail signature changes every message the owner types by hand, so it is gated too. */
function allowSettingsWrite_() {
  return PropertiesService.getScriptProperties().getProperty('GMAIL_SEND_ALLOW_SETTINGS_WRITE') === '1';
}

function signaturePlacement_() {
  return PropertiesService.getScriptProperties().getProperty('GMAIL_SEND_SIGNATURE_PLACEMENT') === 'before-quote' ? 'before-quote' : 'after-quote';
}

/** Optional Gmail search terms ANDed into every search, e.g. "-in:spam -in:trash newer_than:180d". */
function searchScope_() {
  return PropertiesService.getScriptProperties().getProperty('GMAIL_SEND_QUERY_SCOPE') || '';
}

/**
 * @param {{label: string, caps: string[]}} [auth] the calling token's record,
 *   when there is one. Reporting its capabilities back lets a client hide
 *   actions it cannot perform rather than discovering that by failing.
 */
function getProfile_(auth) {
  var email = Session.getEffectiveUser().getEmail();
  var sendAs = [];
  try {
    var res = Gmail.Users.Settings.SendAs.list('me');
    sendAs = (res.sendAs || []).map(function (s) {
      return { email: s.sendAsEmail, name: s.displayName || undefined, isDefault: !!s.isDefault, replyTo: s.replyToAddress || undefined };
    });
  } catch (e) {
    sendAs = [{ email: email, isDefault: true }];
  }
  var def = null;
  for (var i = 0; i < sendAs.length; i++) if (sendAs[i].isDefault) def = sendAs[i];

  // Drafting calls getProfile_ without a token record. Keep that fallback
  // local so a mixed deployment cannot fail on a shared capabilities global.
  var caps = auth ? (Array.isArray(auth.caps) ? auth.caps.slice() : []) : ['read', 'draft', 'send', 'settings'];
  return {
    email: email,
    name: def ? def.name : undefined,
    sendAs: sendAs,
    timeZone: userTimeZone_(),
    tokenLabel: auth ? auth.label : undefined,
    capabilities: caps,
    // What this caller can actually do, once both gates are applied.
    canSend: caps.indexOf('send') !== -1 && allowSend_(),
    canWriteSettings: caps.indexOf('settings') !== -1 && allowSettingsWrite_(),
    canEditHumanDrafts: caps.indexOf('draft') !== -1 && allowHumanDraftEdit_(),
  };
}

/** The user's timezone from their primary Google Calendar; falls back to the script timezone. */
function userTimeZone_() {
  try {
    var tz = CalendarApp.getDefaultCalendar().getTimeZone();
    if (tz) return tz;
  } catch (e) {
    /* calendar scope not granted */
  }
  return Session.getScriptTimeZone();
}

/** The signatures Gmail itself inserts, one per sendAs identity. */
function listSignatures_() {
  var res = Gmail.Users.Settings.SendAs.list('me');
  return (res.sendAs || []).map(function (s) {
    return {
      id: s.sendAsEmail,
      name: s.displayName ? s.displayName + ' <' + s.sendAsEmail + '>' : s.sendAsEmail,
      html: s.signature || '',
      sendAsEmail: s.sendAsEmail,
      displayName: s.displayName || undefined,
      isDefault: !!s.isDefault,
      source: 'gmail',
    };
  });
}

/**
 * Writes the Gmail signature. Gated, because this is the only write in the
 * API that lands outside the Drafts folder: it changes every message the
 * owner types by hand from then on, Gmail keeps no signature history, and an
 * empty value silently wipes the existing one. The previous value is stashed
 * in User Properties first so the change can be undone.
 */
function saveSignature_(sendAsEmail, html) {
  if (!allowSettingsWrite_()) {
    throw new Error('Writing Gmail settings is disabled on this deployment. Run setAllowSettingsWrite(true) in the editor to enable it.');
  }
  if (!html || !String(html).trim()) {
    throw new Error('Refusing to save an empty signature; that would wipe the existing one with no way back.');
  }
  var email = sendAsEmail || Session.getEffectiveUser().getEmail();
  var before = '';
  try {
    before = Gmail.Users.Settings.SendAs.get('me', email).signature || '';
  } catch (e) {
    before = '';
  }
  PropertiesService.getUserProperties().setProperty('gmail-send:signature-backup:' + email, before);
  var res = Gmail.Users.Settings.SendAs.patch({ signature: html }, 'me', email);
  return { id: email, name: res.displayName ? res.displayName + ' <' + email + '>' : email, html: res.signature || '', sendAsEmail: email, isDefault: !!res.isDefault, source: 'gmail' };
}

/** Restore the signature stashed by the last saveSignature_. Editor-only, via restoreSignature(). */
function restoreSignature_(sendAsEmail) {
  var email = sendAsEmail || Session.getEffectiveUser().getEmail();
  var key = 'gmail-send:signature-backup:' + email;
  var before = PropertiesService.getUserProperties().getProperty(key);
  if (before === null) throw new Error('No signature backup stored for ' + email);
  Gmail.Users.Settings.SendAs.patch({ signature: before }, 'me', email);
  return { restored: email, length: before.length };
}

function isMe_(address) {
  var me = Session.getEffectiveUser().getEmail().toLowerCase();
  return !!address && address.email && address.email.toLowerCase() === me;
}

function safeHeader_(message, name) {
  try {
    return message.getHeader(name) || undefined;
  } catch (e) {
    return undefined;
  }
}

function snippet_(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

/** GmailMessage -> the provider-agnostic Message shape GmailSendCore expects. */
function toCoreMessage_(m) {
  var refs = String(safeHeader_(m, 'References') || '').split(/\s+/).filter(Boolean);
  var from = GmailSendCore.parseAddress(m.getFrom());
  var labels = [];
  if (m.isInInbox()) labels.push('INBOX');
  if (m.isUnread()) labels.push('UNREAD');
  // SENT is inferred from the sender, so it must not be applied to a draft:
  // an unsent draft labelled DRAFT and SENT read as already delivered.
  var isDraft = m.isDraft();
  if (isDraft) labels.push('DRAFT');
  else if (isMe_(from)) labels.push('SENT');
  var attachments = m.getAttachments().map(function (a) {
    return { filename: a.getName(), mimeType: a.getContentType(), size: a.getSize() };
  });
  var replyTo = m.getReplyTo();
  return {
    id: m.getId(),
    threadId: m.getThread().getId(),
    from: from,
    to: GmailSendCore.parseAddressList(m.getTo()),
    cc: GmailSendCore.parseAddressList(m.getCc()),
    bcc: GmailSendCore.parseAddressList(m.getBcc()),
    replyTo: replyTo ? GmailSendCore.parseAddressList(replyTo) : undefined,
    subject: m.getSubject(),
    date: m.getDate(),
    messageId: safeHeader_(m, 'Message-ID'),
    inReplyTo: safeHeader_(m, 'In-Reply-To'),
    references: refs.length ? refs : undefined,
    html: m.getBody(),
    text: m.getPlainBody(),
    snippet: snippet_(m.getPlainBody()),
    labelIds: labels,
    attachments: attachments.length ? attachments : undefined,
  };
}

function summarizeThread_(t) {
  var msgs = t.getMessages();
  var seen = {};
  var participants = [];
  msgs.forEach(function (m) {
    [GmailSendCore.parseAddress(m.getFrom())].concat(GmailSendCore.parseAddressList(m.getTo()), GmailSendCore.parseAddressList(m.getCc())).forEach(function (a) {
      var k = (a.email || '').toLowerCase();
      if (k && !seen[k]) {
        seen[k] = true;
        participants.push(a);
      }
    });
  });
  var last = msgs[msgs.length - 1];
  return {
    id: t.getId(),
    subject: t.getFirstMessageSubject(),
    snippet: last ? snippet_(last.getPlainBody()) : '',
    lastDate: t.getLastMessageDate(),
    messageCount: t.getMessageCount(),
    participants: participants,
    labelIds: t.getLabels().map(function (l) { return l.getName(); }).concat(t.isInInbox() ? ['INBOX'] : [], t.isUnread() ? ['UNREAD'] : []),
  };
}

/**
 * Search, narrowed by the deployment's scope if one is set. The scope is
 * enforced here rather than in the Node client so that it also binds anyone
 * calling the endpoint directly with the token.
 */
function listThreads_(query, max) {
  var scope = searchScope_();
  var q = [scope, query || ''].filter(function (s) { return s && s.trim(); }).join(' ');
  var threads = GmailApp.search(q, 0, Math.min(max || 15, 50));
  return threads.map(summarizeThread_);
}

/**
 * The search scope has to bind reads by id as well as searches, or it is not
 * an access boundary at all: knowing a thread id was enough to read anything
 * the scope was meant to exclude.
 *
 * Gmail search syntax is too large to reimplement, so the operators this
 * understands are the ones the scope is documented to use. Anything else in
 * the scope string still narrows searching but is not enforced here, and
 * that limit is stated in the docs rather than glossed over.
 */
function assertThreadInScope_(t) {
  var scope = searchScope_();
  if (!scope) return;
  if (/-in:spam/.test(scope) && t.isInSpam && t.isInSpam()) throw new Error('Thread is outside this deployment\'s search scope');
  if (/-in:trash/.test(scope) && t.isInTrash && t.isInTrash()) throw new Error('Thread is outside this deployment\'s search scope');
  var m = /newer_than:(\d+)([dmy])/.exec(scope);
  if (m) {
    var days = Number(m[1]) * (m[2] === 'y' ? 365 : m[2] === 'm' ? 30 : 1);
    var cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    if (t.getLastMessageDate() < cutoff) throw new Error('Thread is outside this deployment\'s search scope');
  }
}

function getMessage_(messageId) {
  // getMessageById returns null for an unknown or foreign id, and reaching
  // into null further down produced a confusing internal error that also
  // worked as an existence oracle.
  var m = GmailApp.getMessageById(messageId);
  if (!m) throw new Error('Message not found: ' + messageId);
  assertThreadInScope_(m.getThread());
  return toCoreMessage_(m);
}

function getThread_(threadId) {
  var t = GmailApp.getThreadById(threadId);
  if (!t) throw new Error('Thread not found: ' + threadId);
  assertThreadInScope_(t);
  return { id: t.getId(), messages: t.getMessages().map(toCoreMessage_) };
}

function lastMessage_(threadId) {
  var t = GmailApp.getThreadById(threadId);
  if (!t) throw new Error('Thread not found: ' + threadId);
  assertThreadInScope_(t);
  var msgs = t.getMessages();
  if (!msgs.length) throw new Error('Thread has no messages: ' + threadId);
  return toCoreMessage_(msgs[msgs.length - 1]);
}

// ---- drafts ------------------------------------------------------------------

/**
 * Drafts are read and written through the Advanced Gmail Service rather than
 * GmailApp, so this project can declare gmail.compose instead of the broader
 * gmail.modify: GmailApp's draft methods ask for wider access than anything
 * here needs. The draft's message is then fetched by id through GmailApp,
 * which gmail.readonly covers, so there is still only one message converter
 * to keep faithful to Gmail's output.
 *
 * Ownership. Every draft this API writes gets a record in User Properties
 * holding the Gmail message id it last wrote. That gives three kinds of draft:
 *   gmail-send     created here and unchanged since (safe to update)
 *   human          written by the owner in Gmail (no record)
 *   human-edited   created here, then changed in Gmail: the message id moved
 *                  on, because Gmail replaces the message on every save
 * Only the first may be updated by an ordinary update. The other two are
 * readable on request, and editable only through the guarded human-draft path.
 *
 * Errors carry a bracketed code so a caller can tell them apart:
 *   [not_found] [restricted] [conflict] [permission] [disabled] [gmail_error]
 */

var MAX_DRAFT_PAGES = 20; // 20 x 500 = 10,000 drafts

/** What kind of failure a Gmail Advanced Service exception is. Locale-proof: the codes are in the message. */
function gmailErrorKind_(e) {
  var s = String((e && e.message) || e);
  if (/\b404\b|not ?found|requested entity was not found|no encontrado|invalid id/i.test(s)) return 'not_found';
  if (/\b403\b|insufficient|permission|forbidden|not authorized|unauthori[sz]ed/i.test(s)) return 'permission';
  return 'other';
}

function draftError_(code, text) {
  return new Error('[' + code + '] ' + text);
}

function ownershipOf_(resource, meta) {
  var currentMessageId = resource && resource.message && resource.message.id;
  if (!meta) return { origin: 'human', humanEdited: false };
  if (meta.origin === 'human') return { origin: 'human', humanEdited: false, adopted: true };
  // A record from before 0.5.0 has no baseline, so an edit made in Gmail since
  // cannot be ruled out. It is not treated as ours: readable, not overwritable.
  if (!meta.lastMessageId) return { origin: 'unverified', humanEdited: false };
  var edited = !!(currentMessageId && meta.lastMessageId !== currentMessageId);
  return { origin: edited ? 'human-edited' : 'gmail-send', humanEdited: edited };
}

/** One writer at a time, so two API calls cannot both pass the same precondition. */
function withDraftLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw draftError_('conflict', 'Another draft change is in progress. Try again in a moment.');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

var ENVELOPE_ADDRESS_FIELDS = ['from', 'to', 'cc', 'bcc', 'reply-to'];
var ENVELOPE_TEXT_FIELDS = ['subject', 'in-reply-to', 'references'];

/**
 * Editing the owner's draft may change what they typed, never who it goes to,
 * what it is called, or which conversation it answers. Enforced here, not
 * only in the client, so a direct caller holding the token cannot re-address
 * the owner's draft either.
 */
function assertSameEnvelope_(newHeaders, existingHeaders) {
  // Exact comparison of every occurrence, not a parsed address set: an
  // address parser can be fooled by crafted quoting into reading two headers
  // as the same recipients, and the client keeps these headers verbatim.
  var fields = ENVELOPE_ADDRESS_FIELDS.concat(ENVELOPE_TEXT_FIELDS);
  for (var i = 0; i < fields.length; i++) {
    var f = fields[i];
    if (headerValues_(newHeaders, f).join('\n') !== headerValues_(existingHeaders, f).join('\n')) {
      throw draftError_('restricted', 'Editing the owner\'s draft cannot change its ' + f + ' header.');
    }
  }
}

function draftToWire_(resource) {
  var meta = loadMeta_(resource.id);
  var messageId = resource.message && resource.message.id;
  var m = messageId ? GmailApp.getMessageById(messageId) : null;
  if (!m) throw draftError_('not_found', 'Draft has no readable message yet: ' + resource.id);
  var msg = toCoreMessage_(m);
  var own = ownershipOf_(resource, meta);
  return {
    id: resource.id,
    threadId: msg.threadId || (resource.message && resource.message.threadId) || (meta && meta.threadId) || undefined,
    messageId: messageId,
    message: msg,
    updatedAt: msg.date,
    origin: own.origin,
    humanEdited: own.humanEdited,
    // Only drafts gmail-send wrote and nobody has touched since count as ours.
    meta: own.origin === 'gmail-send' ? meta : undefined,
  };
}

/**
 * Every draft in the mailbox as {id, message: {id, threadId}}, across all
 * pages. The old code read one page of 100, so any draft past the hundredth
 * was invisible, and a mailbox with many staged drafts reaches that quickly.
 * Listing is cheap: no message bodies are fetched here.
 */
function allDraftRefs_() {
  var out = [];
  var pageToken;
  for (var page = 0; page < MAX_DRAFT_PAGES; page++) {
    var opts = { maxResults: 500 };
    if (pageToken) opts.pageToken = pageToken;
    var res;
    try {
      res = Gmail.Users.Drafts.list('me', opts);
    } catch (e) {
      if (gmailErrorKind_(e) === 'permission') throw draftError_('permission', 'Gmail refused to list drafts: ' + String(e.message || e));
      throw draftError_('gmail_error', 'Listing drafts failed: ' + String(e.message || e));
    }
    var drafts = (res && res.drafts) || [];
    for (var i = 0; i < drafts.length; i++) out.push(drafts[i]);
    pageToken = res && res.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

/**
 * Resolve a draft from a draft id ("r123..." or "r-123...") or from the id of
 * the draft's message, which is what get_thread shows. Returns the resource.
 */
function findDraft_(ref) {
  if (typeof ref !== 'string' || !ref) throw draftError_('not_found', 'A draftId is required');
  try {
    var direct = Gmail.Users.Drafts.get('me', ref, { format: 'minimal' });
    if (direct && direct.id) return direct;
  } catch (e) {
    var kind = gmailErrorKind_(e);
    if (kind === 'permission') throw draftError_('permission', 'Gmail refused access to draft ' + ref + ': ' + String(e.message || e));
    if (kind !== 'not_found') throw draftError_('gmail_error', 'Reading draft ' + ref + ' failed: ' + String(e.message || e));
  }
  var refs = allDraftRefs_();
  for (var i = 0; i < refs.length; i++) {
    if (refs[i].id === ref || (refs[i].message && refs[i].message.id === ref)) return refs[i];
  }
  throw draftError_('not_found', 'Draft not found: ' + ref + '. It may have been sent or deleted, or Gmail gave it a new id after an edit. Use list_drafts with the threadId to find the current one.');
}

function restrictedError_(resource, own) {
  var why = own.origin === 'human-edited'
    ? 'it was created by gmail-send but has since been edited in Gmail'
    : own.origin === 'unverified'
      ? 'it was created by gmail-send before 0.5.0, so an edit in Gmail since then cannot be ruled out'
      : 'it was written in Gmail, not by gmail-send';
  return draftError_('restricted', 'Draft ' + resource.id + ' exists but ' + why + '. Read it with includeUnowned only when the owner asked you to work on this draft.');
}

/**
 * Drafts for one conversation, or every draft this API owns. Drafts the owner
 * wrote are included only with includeUnowned AND a threadId: a half-written
 * personal draft is often more sensitive than sent mail, so the whole mailbox
 * is never enumerated that way.
 */
function listDrafts_(threadId, includeUnowned) {
  var wantUnowned = !!includeUnowned && !!threadId;
  var refs = allDraftRefs_();
  var out = [];
  for (var i = 0; i < refs.length; i++) {
    var ref = refs[i];
    if (threadId && (!ref.message || ref.message.threadId !== threadId)) continue;
    var meta = loadMeta_(ref.id);
    var own = ownershipOf_(ref, meta);
    // Drafts gmail-send created stay listed even after an edit in Gmail, so a
    // review sees them and does not write a duplicate; only the owner's own
    // drafts need the opt-in.
    if (own.origin === 'human' && !wantUnowned) continue;
    try {
      out.push(draftToWire_(ref));
    } catch (e) {
      /* a draft whose message cannot be read yet */
    }
  }
  return out;
}

function getDraft_(draftRef, includeUnowned) {
  var resource = findDraft_(draftRef);
  var own = ownershipOf_(resource, loadMeta_(resource.id));
  if (own.origin === 'human' && !includeUnowned) throw restrictedError_(resource, own);
  return draftToWire_(resource);
}

// ---- raw bytes ----------------------------------------------------------------

/** The Advanced Service returns `raw` as bytes or as base64url depending on version; accept both. */
function rawBytes_(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return Utilities.base64DecodeWebSafe(raw);
  return raw;
}

function bytesToBinaryString_(bytes, limit) {
  var n = limit === undefined ? bytes.length : Math.min(limit, bytes.length);
  var s = '';
  for (var i = 0; i < n; i++) s += String.fromCharCode(bytes[i] & 0xff);
  return s;
}

function sha256Hex_(bytes) {
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  var out = '';
  for (var i = 0; i < d.length; i++) out += ('0' + (d[i] & 0xff).toString(16)).slice(-2);
  return out;
}

/** The header block of a raw message, as a binary string. */
function headerSection_(binary) {
  var m = /\r?\n\r?\n/.exec(binary);
  return m ? binary.slice(0, m.index) : binary;
}

function headerField_(headers, name) {
  var lines = headers.split(/\r?\n/);
  var found = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var idx = line.indexOf(':');
    if (idx > 0 && !/^[ \t]/.test(line) && line.slice(0, idx).trim().toLowerCase() === name) {
      found = line.slice(idx + 1);
      while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) found += ' ' + lines[++i].trim();
      return found.trim();
    }
  }
  return null;
}

/** Every occurrence of a header, unfolded, in order. */
function headerValues_(headers, name) {
  var lines = headers.split(/\r?\n/);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var idx = line.indexOf(':');
    if (idx > 0 && !/^[ \t]/.test(line) && line.slice(0, idx).trim().toLowerCase() === name) {
      var v = line.slice(idx + 1);
      while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) v += ' ' + lines[++i].trim();
      out.push(v.replace(/\s+/g, ' ').trim());
    }
  }
  return out;
}

/**
 * The header block of a raw message given as bytes, found by locating the
 * blank line in the bytes themselves. Refuses rather than truncates: checking
 * only a prefix of the headers while sending all of them would let a header
 * placed past the limit through unchecked.
 */
function headerSectionFromBytes_(bytes) {
  var cap = Math.min(bytes.length, 256 * 1024);
  for (var i = 0; i < cap; i++) {
    var b = bytes[i] & 0xff;
    if (b === 10 && i + 1 < bytes.length && (bytes[i + 1] & 0xff) === 10) return bytesToBinaryString_(bytes, i);
    if (b === 13 && i + 3 < bytes.length && (bytes[i + 1] & 0xff) === 10 && (bytes[i + 2] & 0xff) === 13 && (bytes[i + 3] & 0xff) === 10) return bytesToBinaryString_(bytes, i);
  }
  throw new Error('Malformed raw message: no end of headers within 256 KB');
}

function addressSet_(value) {
  if (!value) return '';
  return GmailSendCore.parseAddressList(value).map(function (a) { return String(a.email || '').toLowerCase(); }).filter(Boolean).sort().join(',');
}

/**
 * The exact source of a draft, base64url, with its SHA-256. The digest is the
 * concurrency token for editing it: an update must name the digest of what is
 * in Gmail at that moment, so a draft the owner changed in between is refused
 * rather than overwritten.
 */
function getDraftRaw_(draftRef, includeUnowned) {
  var ref = findDraft_(draftRef);
  var full;
  try {
    full = Gmail.Users.Drafts.get('me', ref.id, { format: 'raw' });
  } catch (e) {
    var kind = gmailErrorKind_(e);
    throw draftError_(kind === 'other' ? 'gmail_error' : kind, 'Reading draft ' + ref.id + ' failed: ' + String(e.message || e));
  }
  var meta = loadMeta_(ref.id);
  var own = ownershipOf_(full, meta);
  if (own.origin === 'human' && !includeUnowned) throw restrictedError_(full, own);
  var bytes = rawBytes_(full.message && full.message.raw);
  return {
    id: full.id,
    messageId: full.message && full.message.id,
    threadId: full.message && full.message.threadId,
    rawB64: Utilities.base64EncodeWebSafe(bytes),
    sha256: sha256Hex_(bytes),
    size: bytes.length,
    origin: own.origin,
    humanEdited: own.humanEdited,
  };
}

/**
 * Read-only health check for one draft: does Gmail know it, is there an
 * ownership record, and how full is the property store that holds those
 * records. Exists because a draft that "was not found" can mean four
 * different things and the old error hid which.
 */
function diagnoseDraft_(draftRef) {
  var out = { ref: draftRef };
  try {
    var r = Gmail.Users.Drafts.get('me', draftRef, { format: 'minimal' });
    out.gmail = { found: true, id: r.id, messageId: r.message && r.message.id, threadId: r.message && r.message.threadId };
  } catch (e) {
    out.gmail = { found: false, kind: gmailErrorKind_(e), error: String((e && e.message) || e).slice(0, 300) };
  }
  var meta = loadMeta_(out.gmail.id || draftRef);
  out.ownershipRecord = meta ? { origin: meta.origin || 'gmail-send', lastMessageId: meta.lastMessageId || null, mode: meta.mode || null } : null;
  var all = PropertiesService.getUserProperties().getProperties();
  var count = 0;
  var bytes = 0;
  for (var k in all) {
    if (!Object.prototype.hasOwnProperty.call(all, k)) continue;
    bytes += k.length + String(all[k]).length;
    if (k.indexOf('gmail-send:draft:') === 0) count++;
  }
  out.propertyStore = { draftRecords: count, approxBytes: bytes, limitBytes: 500 * 1024 };
  return out;
}

function rawToWebSafe_(raw) {
  return Utilities.base64EncodeWebSafe(raw, Utilities.Charset.UTF_8);
}

// Headers the renderer legitimately produces. Anything else in a submitted raw
// message is refused, so holding the token does not confer arbitrary control
// over the headers of a staged draft.
var ALLOWED_RAW_HEADERS = {
  'mime-version': true,
  date: true,
  subject: true,
  from: true,
  to: true,
  cc: true,
  // Bcc is deliberately absent. Gmail honours a Bcc present in a raw draft
  // when a human later sends it, and hides it from the visible copy, which
  // makes it the one header that turns "stage a draft for review" into silent
  // delivery to a third party. This deployment has no legitimate use for it.
  // The one exception is editing the owner's own draft, where a Bcc the owner
  // typed is carried over unchanged (see assertSafeRaw_).
  'reply-to': true,
  'in-reply-to': true,
  references: true,
  'content-type': true,
  'content-transfer-encoding': true,
  'message-id': true,
};

// Headers that may appear once. A second To, Cc or Bcc line is delivered to as
// well, so allowing repeats would let extra recipients ride past every check
// that only reads the first one.
var SINGLETON_HEADERS = { 'mime-version': true, date: true, subject: true, from: true, to: true, cc: true, bcc: true, 'reply-to': true, 'in-reply-to': true, references: true, 'content-type': true, 'content-transfer-encoding': true, 'message-id': true };

/**
 * @param {string} raw header text is all that is inspected
 * @param {string} [existingHeaders] when editing the owner's draft, that
 *   draft's current header block. A header outside the allowlist is then
 *   accepted only if the same header with the same value is already there,
 *   and Bcc only if it names exactly the same addresses: carrying the owner's
 *   own headers over is allowed, introducing new ones is not.
 */
function assertSafeRaw_(raw, existingHeaders) {
  if (typeof raw !== 'string' || !raw) throw new Error('raw is required');
  var lines = raw.split(/\r?\n\r?\n/)[0].split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (line === '' || /^[ \t]/.test(line)) continue; // folded continuation of the line above
    var idx = line.indexOf(':');
    if (idx < 1) throw new Error('Malformed header line in raw message');
    var name = line.slice(0, idx).trim().toLowerCase();
    var head = raw.split(/\r?\n\r?\n/)[0];
    if (Object.prototype.hasOwnProperty.call(SINGLETON_HEADERS, name) && headerValues_(head, name).length > 1) {
      throw new Error('Header may appear only once in a raw draft: ' + name);
    }
    if (Object.prototype.hasOwnProperty.call(ALLOWED_RAW_HEADERS, name)) continue;
    if (existingHeaders !== undefined) {
      // Carried over from the owner's draft only if every occurrence is what
      // is already there (whitespace aside).
      var mine = headerValues_(head, name);
      var theirs = headerValues_(existingHeaders, name);
      if (theirs.length && mine.join('\n') === theirs.join('\n')) continue;
    }
    throw new Error('Header not permitted in a raw draft: ' + name);
  }
  return raw;
}

/** Creates the draft from RFC 822 source. threadId files it into the conversation like a typed reply. */
function createDraftFromRaw_(raw, threadId) {
  var resource = { message: { raw: rawToWebSafe_(assertSafeRaw_(raw)) } };
  if (threadId) resource.message.threadId = threadId;
  var created = Gmail.Users.Drafts.create(resource, 'me');
  // Mark it as ours so it can later be updated or deleted through this API,
  // and remember which message we wrote, so a later edit in Gmail shows.
  var msgId = created.message && created.message.id;
  saveMeta_(created.id, { mode: 'raw', threadId: threadId, lastMessageId: msgId });
  return getDraft_(created.id);
}

/**
 * Updates a draft.
 *
 * An update replaces the draft's entire message. An ordinary update is
 * therefore allowed only for a draft this API created and nobody has edited
 * since; otherwise it could overwrite words the owner typed. Ownership records
 * are never minted for someone else's draft here, because deleteOwnDraft_
 * accepts that record as proof, and updating used to launder a hand-written
 * draft into a deletable one.
 *
 * @param {Object} [opts]
 * @param {string} [opts.rawB64] the new source as base64url, used instead of
 *   `raw` when the message carries bytes that are not UTF-8 text (attachments
 *   kept from the owner's draft).
 * @param {string} [opts.expectedMessageId] refuse unless the draft still holds
 *   this message: Gmail replaces the message on every save, so a mismatch
 *   means someone edited it after the caller read it.
 * @param {boolean} [opts.humanDraft] the caller means to edit a draft the owner
 *   wrote, or one the owner has edited. Needs the editor switch and
 *   expectedSha256.
 * @param {string} [opts.expectedSha256] digest of the exact source the caller
 *   read with getDraftRaw. Required with humanDraft.
 */
function updateDraftFromRaw_(draftId, raw, threadId, opts) {
  return withDraftLock_(function () {
    return updateDraftLocked_(draftId, raw, threadId, opts || {});
  });
}

function updateDraftLocked_(draftId, raw, threadId, opts) {
  var current = findDraft_(draftId);
  var id = current.id;
  var meta = loadMeta_(id);
  var own = ownershipOf_(current, meta);
  var currentMessageId = current.message && current.message.id;

  if (opts.expectedMessageId && opts.expectedMessageId !== currentMessageId) {
    throw draftError_('conflict', 'Draft ' + id + ' changed after you read it (it now holds message ' + currentMessageId + '). Read it again before editing.');
  }

  var existingHeaders;
  if (own.origin !== 'gmail-send') {
    if (!opts.humanDraft) {
      if (own.origin === 'human-edited') {
        throw draftError_('restricted', 'Refusing to update draft ' + id + ': it was edited in Gmail after gmail-send created it, and an update would overwrite those edits.');
      }
      if (own.origin === 'unverified') {
        throw draftError_('restricted', 'Refusing to update draft ' + id + ': it was created before gmail-send 0.5.0 recorded what it wrote, so an edit made in Gmail since cannot be ruled out.');
      }
      throw draftError_('restricted', 'Refusing to update draft ' + id + ': gmail-send did not create it. Edit it in Gmail if that is what you meant.');
    }
    if (!allowHumanDraftEdit_()) {
      throw draftError_('disabled', 'Editing drafts the owner wrote is disabled on this deployment. Run setAllowHumanDraftEdit(true) in the editor to enable it.');
    }
    if (typeof opts.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(opts.expectedSha256)) {
      throw draftError_('conflict', 'expectedSha256 is required to edit a draft the owner wrote. Read it with getDraftRaw first.');
    }
    var full = Gmail.Users.Drafts.get('me', id, { format: 'raw' });
    var bytes = rawBytes_(full.message && full.message.raw);
    if (sha256Hex_(bytes) !== opts.expectedSha256) {
      throw draftError_('conflict', 'Draft ' + id + ' changed after you read it. Read it again before editing; nothing was overwritten.');
    }
    existingHeaders = headerSectionFromBytes_(bytes);
    // The owner's draft stays in its own conversation.
    if (threadId && current.message && current.message.threadId && threadId !== current.message.threadId) {
      throw draftError_('restricted', 'Editing the owner\'s draft cannot move it to another conversation.');
    }
  }

  var resource;
  if (opts.rawB64) {
    if (typeof opts.rawB64 !== 'string') throw new Error('rawB64 must be a string');
    var newBytes = Utilities.base64DecodeWebSafe(opts.rawB64);
    var newHeaders = headerSectionFromBytes_(newBytes);
    assertSafeRaw_(newHeaders + '\r\n\r\n', existingHeaders);
    if (existingHeaders !== undefined) assertSameEnvelope_(newHeaders, existingHeaders);
    resource = { message: { raw: Utilities.base64EncodeWebSafe(newBytes) } };
  } else {
    resource = { message: { raw: rawToWebSafe_(assertSafeRaw_(raw, existingHeaders)) } };
    if (existingHeaders !== undefined) assertSameEnvelope_(headerSection_(raw), existingHeaders);
  }
  var keepThread = existingHeaders !== undefined ? current.message && current.message.threadId : threadId || (current.message && current.message.threadId);
  if (keepThread) resource.message.threadId = keepThread;

  var updated = Gmail.Users.Drafts.update(resource, 'me', id);
  var newId = updated.id || id;
  var newMessageId = updated.message && updated.message.id;
  var record;
  if (own.origin === 'gmail-send') {
    record = meta || { mode: 'raw', threadId: keepThread };
  } else {
    // Remember that this one is the owner's, so it can be found and checked
    // again, but never treated as ours: deletion stays refused.
    record = { mode: 'raw', origin: 'human', threadId: keepThread, adoptedAt: new Date().toISOString() };
  }
  record.lastMessageId = newMessageId || record.lastMessageId;
  saveMeta_(newId, record);
  if (newId !== id) clearMeta_(id);
  return getDraft_(newId, own.origin !== 'gmail-send');
}

/**
 * Deletes a draft, but only one this API created and nobody has edited since.
 * Gmail's delete bypasses Trash and cannot be undone, and the agent can
 * enumerate drafts, including half-written personal ones it had no part in.
 */
function deleteOwnDraft_(draftId) {
  return withDraftLock_(function () {
    return deleteOwnDraftLocked_(draftId);
  });
}

function deleteOwnDraftLocked_(draftId) {
  var current = findDraft_(draftId);
  var own = ownershipOf_(current, loadMeta_(current.id));
  if (own.origin !== 'gmail-send') {
    throw draftError_('restricted', 'Refusing to delete draft ' + current.id + ': gmail-send did not create it' + (own.origin === 'human-edited' ? ', or it has been edited in Gmail since' : own.origin === 'unverified' ? ', or cannot prove it was not edited in Gmail since (created before 0.5.0)' : '') + '. Delete it in Gmail if that is what you meant.');
  }
  Gmail.Users.Drafts.remove('me', current.id);
  clearMeta_(current.id);
  return { deleted: current.id };
}

function sendDraft_(draftId) {
  if (!allowSend_()) throw new Error('Sending is disabled on this deployment. Run setAllowSend(true) in the editor to enable it.');
  var sent = Gmail.Users.Drafts.send({ id: draftId }, 'me');
  clearMeta_(draftId);
  var m = sent && sent.id ? GmailApp.getMessageById(sent.id) : null;
  if (!m) throw new Error('The draft was sent but could not be read back: ' + draftId);
  return toCoreMessage_(m);
}

// ---- per-draft metadata so redraft() can re-render from the typed body ------

function metaKey_(draftId) {
  return 'gmail-send:draft:' + draftId;
}

function saveMeta_(draftId, meta) {
  PropertiesService.getUserProperties().setProperty(metaKey_(draftId), JSON.stringify(meta));
}

function loadMeta_(draftId) {
  var s = PropertiesService.getUserProperties().getProperty(metaKey_(draftId));
  return s ? JSON.parse(s) : null;
}

function clearMeta_(draftId) {
  PropertiesService.getUserProperties().deleteProperty(metaKey_(draftId));
}
