// ==========================================
// FILE: Triage.gs
// The triage engine: label listing, message search, previews, guarded apply,
// undo, and the Discord approval check. Every rule that protects mail lives
// here, on the Google side, so it binds anyone holding the token and does not
// depend on what an agent was told.
//
// The shape of a change:
//   preview  -> reads each message, works out exactly what would change, and
//               returns a plan signed with a key only this script knows
//   apply    -> refuses a plan it did not sign, that expired, or that needs an
//               approval it cannot find; rechecks every message and skips any
//               whose labels moved since the preview; changes one message at a
//               time (never a whole thread); rereads Gmail to verify; returns a
//               signed receipt
//   undo     -> takes a signed receipt and puts each message back, unless a
//               person changed it since
// ==========================================

var TRIAGE_ACTIONS = {
  modifyLabels: 'Change labels',
  markRead: 'Mark read',
  markUnread: 'Mark unread',
  archive: 'Archive',
  restoreInbox: 'Move to Inbox',
  removeFromSpam: 'Not spam: move to Inbox',
  trash: 'Move to Trash',
  untrash: 'Restore from Trash',
};

var TRIAGE_DEFAULT_POLICY = {
  requireApproval: {
    modifyLabels: false,
    markRead: false,
    markUnread: false,
    archive: false,
    restoreInbox: false,
    removeFromSpam: true,
    trash: true,
    untrash: false,
  },
  maxBatch: 50,
  maxApprovalBatch: 15,
  labelAllowlist: ['Triage/'],
  approvalTtlHours: 24,
  undoDays: 25,
};

// Ceilings no policy can raise.
// maxBatch is also bounded by the per-operation record, which must fit one Script Property (9 KB).
var TRIAGE_LIMITS = { maxBatch: 60, maxApprovalBatch: 20, approvalTtlHours: 72, undoDays: 29 };
var TRIAGE_EVALUATION_DAYS = 14;
var TRIAGE_DAY_MS = 24 * 60 * 60 * 1000;

var TRIAGE_DEFAULT_PROTECTION = {
  financial:
    '\\b(invoices?|receipts?|payments?|paid|payroll|bank|banking|statements?|tax|taxes|irs|1099|w-?2|w-?9|wire|ach|refunds?|billing|overdue|past due|credit card|quickbooks|intuit|stripe|paypal|venmo|zelle|brokerage|401\\(?k\\)?|loan|mortgage|remittance)\\b',
  legal:
    '\\b(contracts?|agreements?|legal|attorney|lawyer|counsel|court|subpoena|lawsuit|litigation|settlement|nda|docusign|hellosign|e-?sign|signature (requested|required)|notice of|compliance|engagement letter)\\b',
  // Words that mark financial or legal mail even inside a body or an attachment name. Narrower than
  // the header patterns above, because marketing footers say "payment" and "billing" all the time.
  bodyFinancial:
    '\\b(invoice|statement of account|account statement|tax (form|return|document)|1099|w-?2|payroll|wire transfer|bank account|routing number|account number|amount due|past due|remittance)\\b',
  bodyLegal: '\\b(contract|agreement|subpoena|attorney|lawsuit|litigation|court|nda|docusign|signature (requested|required))\\b',
  personalLabels: ['CATEGORY_PERSONAL'],
  personalSenders: [],
  protectedLabelNames: [],
};


// ---- small helpers -------------------------------------------------------------

function triageProps_() {
  return PropertiesService.getScriptProperties();
}

function triageErr_(code, text) {
  return new Error('[' + code + '] ' + text);
}

/** off = emergency stop for every change; dry-run = default, nothing changes; live = changes allowed. */
function triageMode_() {
  var m = triageProps_().getProperty('GMAIL_TRIAGE_MODE');
  return m === 'off' || m === 'live' ? m : 'dry-run';
}

function triageErrorKind_(e) {
  var s = String((e && e.message) || e);
  if (/\b404\b|not ?found|requested entity was not found|invalid id/i.test(s)) return 'not_found';
  if (/\b403\b|insufficient|permission|forbidden|not authorized|unauthori[sz]ed/i.test(s)) return 'permission';
  return 'gmail_error';
}

function triageOwn_(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function triageSorted_(arr) {
  var seen = Object.create(null);
  var out = [];
  (arr || []).forEach(function (x) {
    if (!seen[x]) {
      seen[x] = true;
      out.push(String(x));
    }
  });
  return out.sort();
}

function triageSameSet_(a, b) {
  var x = triageSorted_(a);
  var y = triageSorted_(b);
  if (x.length !== y.length) return false;
  for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function triageHas_(arr, x) {
  return (arr || []).indexOf(x) !== -1;
}

/** Deterministic JSON: object keys sorted at every depth, so a digest does not depend on key order. */
function triageCanonical_(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(triageCanonical_).join(',') + ']';
  return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; }).map(function (k) { return JSON.stringify(k) + ':' + triageCanonical_(v[k]); }).join(',') + '}';
}

function triageSha256_(text) {
  return triageHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8));
}

/** The signing key never leaves Script Properties. Made on first use. */
function triageSigningKey_() {
  var p = triageProps_();
  var k = p.getProperty('GMAIL_TRIAGE_SIGNING_KEY');
  if (!k) {
    k = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    p.setProperty('GMAIL_TRIAGE_SIGNING_KEY', k);
  }
  return k;
}

function triageSign_(obj) {
  return triageHex_(Utilities.computeHmacSha256Signature(triageSha256_(triageCanonical_(obj)), triageSigningKey_()));
}

function triageVerifySig_(obj, sig) {
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
  var expected = triageSign_(obj);
  var diff = 0;
  for (var i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** Strip control and direction-override characters from email text and shorten it. Email text is data, never markup. */
function triageClean_(s, n) {
  s = String(s || '')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > n) s = s.slice(0, n - 1) + '…';
  return s;
}

function triageHeader_(msg, name) {
  var headers = (msg && msg.payload && msg.payload.headers) || [];
  for (var i = 0; i < headers.length; i++) if (String(headers[i].name).toLowerCase() === name.toLowerCase()) return String(headers[i].value || '');
  return '';
}

/** The real sender address: the last <...@...> in the header, so a decoy in the display name does not count. */
function triageSenderAddress_(from) {
  var re = /<([^<>\s]+@[^<>\s]+)>/g;
  var m;
  var last = null;
  while ((m = re.exec(from || ''))) last = m[1];
  return String(last || from || '').trim().toLowerCase();
}

function triageSenderEmail_(from) {
  return triageClean_(triageSenderAddress_(from), 80);
}

function triageDateOf_(msg) {
  var ms = Number(msg && msg.internalDate);
  return isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

var TRIAGE_ID_SHAPE = /^[A-Za-z0-9_-]{6,64}$/;

// ---- configuration ---------------------------------------------------------------

function triagePolicy_() {
  var p = JSON.parse(JSON.stringify(TRIAGE_DEFAULT_POLICY));
  var raw = triageProps_().getProperty('GMAIL_TRIAGE_POLICY');
  if (raw) {
    var o;
    try {
      o = JSON.parse(raw);
    } catch (e) {
      throw triageErr_('disabled', 'GMAIL_TRIAGE_POLICY is not valid JSON. Fix it in Project Settings > Script properties.');
    }
    if (o && typeof o === 'object') {
      if (o.requireApproval && typeof o.requireApproval === 'object') {
        Object.keys(TRIAGE_ACTIONS).forEach(function (a) {
          if (typeof o.requireApproval[a] === 'boolean') p.requireApproval[a] = o.requireApproval[a];
        });
      }
      ['maxBatch', 'maxApprovalBatch', 'approvalTtlHours', 'undoDays'].forEach(function (k) {
        if (typeof o[k] === 'number' && o[k] > 0) p[k] = Math.floor(o[k]);
      });
      if (Array.isArray(o.labelAllowlist)) p.labelAllowlist = o.labelAllowlist.filter(function (s) { return typeof s === 'string' && s.trim(); });
    }
  }
  // Trash always needs a person to approve the batch. This is code, not a
  // setting, so no property edit can create unattended bulk trashing.
  p.requireApproval.trash = true;
  Object.keys(TRIAGE_LIMITS).forEach(function (k) {
    p[k] = Math.min(p[k], TRIAGE_LIMITS[k]);
  });
  return p;
}

function triageProtection_() {
  var p = JSON.parse(JSON.stringify(TRIAGE_DEFAULT_PROTECTION));
  var raw = triageProps_().getProperty('GMAIL_TRIAGE_PROTECTION');
  if (raw) {
    try {
      var o = JSON.parse(raw);
      // Additive only: configured rules widen protection, they never remove the defaults.
      if (typeof o.financial === 'string' && o.financial) p.financialExtra = o.financial;
      if (typeof o.legal === 'string' && o.legal) p.legalExtra = o.legal;
      ['personalLabels', 'personalSenders', 'protectedLabelNames'].forEach(function (k) {
        if (Array.isArray(o[k])) p[k] = p[k].concat(o[k].filter(function (s) { return typeof s === 'string' && s; }));
      });
    } catch (e) {
      throw triageErr_('disabled', 'GMAIL_TRIAGE_PROTECTION is not valid JSON. Fix it in Project Settings > Script properties.');
    }
    ['financialExtra', 'legalExtra'].forEach(function (k) {
      if (!p[k]) return;
      try {
        new RegExp(p[k], 'i');
      } catch (e) {
        throw triageErr_('disabled', 'GMAIL_TRIAGE_PROTECTION has an invalid pattern. Triage refuses to trash until it is fixed.');
      }
    });
  }
  return p;
}

/**
 * Body part data as text. The advanced Gmail service returns bytes fields as a
 * byte array; the REST API returns base64url, sometimes without padding. Both
 * are accepted; anything else throws, and the caller treats it as unreadable.
 */
function triageDecodeBody_(data) {
  if (Array.isArray(data)) return Utilities.newBlob(data).getDataAsString();
  if (typeof data !== 'string') throw new Error('Unexpected body data');
  var s = data.replace(/\s+/g, '');
  while (s.length % 4) s += '=';
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString();
}

/** Text of a message's body parts and its attachment names, read from the full message. */
function triageContent_(messageId) {
  var full = Gmail.Users.Messages.get('me', messageId, { format: 'full' });
  var texts = [];
  var files = [];
  var unreadable = false;
  var tooLong = false;
  var total = 0;
  var walk = function (part) {
    if (!part) return;
    // An attachment without a name (a forwarded message, an inline PDF) still counts.
    if (part.filename || (part.body && part.body.attachmentId)) files.push(String(part.filename || '(unnamed attachment)'));
    var mt = String(part.mimeType || '').toLowerCase();
    if (part.body && part.body.data && (mt === 'text/plain' || mt === 'text/html')) {
      var text = '';
      try {
        text = triageDecodeBody_(part.body.data);
      } catch (e) {
        unreadable = true;
        text = '';
      }
      if (mt === 'text/html') text = text.replace(/<(style|script)[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, ' ');
      // Read every text part in full; mail too long to read in full is not trashed.
      total += text.length;
      if (total > 500000) tooLong = true;
      else texts.push(text);
    }
    (part.parts || []).forEach(walk);
  };
  walk(full.payload);
  return { full: full, text: texts.join(' '), files: files, unreadable: unreadable, tooLong: tooLong };
}

/**
 * Why a message must not be trashed. Empty only when it is clearly bulk or
 * automated mail with nothing financial, legal or personal about it: trash
 * fails closed, so anything uncertain stays.
 */
function triageProtectedReasons_(msg, labelIndex) {
  var prot = triageProtection_();
  var c = triageContent_(msg.id);
  var full = c.full;
  var from = triageHeader_(full, 'From');
  var subject = triageHeader_(full, 'Subject');
  var head = from + ' ' + subject + ' ' + (full.snippet || '');
  var body = c.text + ' ' + c.files.join(' ');
  var reasons = [];
  var test = function (pattern, text) {
    return pattern ? new RegExp(pattern, 'i').test(text) : false;
  };
  if (test(prot.financial, head) || test(prot.financialExtra, head) || test(prot.bodyFinancial, body) || test(prot.financialExtra, body)) reasons.push('financial');
  if (test(prot.legal, head) || test(prot.legalExtra, head) || test(prot.bodyLegal, body) || test(prot.legalExtra, body)) reasons.push('legal');
  if (c.files.length) reasons.push('has-attachment');
  if (c.unreadable) reasons.push('unreadable-body');
  if (c.tooLong) reasons.push('too-long-to-check');
  var labels = full.labelIds || msg.labelIds || [];
  var sender = triageSenderAddress_(from);
  var personal = prot.personalLabels.some(function (l) { return triageHas_(labels, l); }) ||
    prot.personalSenders.some(function (s) {
      s = s.toLowerCase();
      return s.charAt(0) === '@' ? sender.slice(-s.length) === s : sender === s;
    });
  if (personal) reasons.push('personal');
  var named = prot.protectedLabelNames.map(function (n) { return n.toLowerCase(); });
  if (named.length && labels.some(function (id) { var l = labelIndex.byId[id]; return l && named.indexOf(String(l.name).toLowerCase()) !== -1; })) reasons.push('protected-label');
  // Eligibility: only mail that announces itself as bulk or automated, or that
  // Gmail already filed as Spam, Promotions, Social or Forums, may be trashed.
  var precedence = triageHeader_(full, 'Precedence').toLowerCase();
  var auto = triageHeader_(full, 'Auto-Submitted').toLowerCase();
  var bulk = !!triageHeader_(full, 'List-Unsubscribe') || !!triageHeader_(full, 'List-Id') ||
    /^(bulk|list|junk)$/.test(precedence.trim()) || (auto && auto !== 'no') ||
    ['SPAM', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'].some(function (l) { return triageHas_(labels, l); });
  if (!bulk) reasons.push('not-bulk');
  return reasons;
}

function triageCatalinaId_() {
  return (triageProps_().getProperty('GMAIL_TRIAGE_CATALINA_DISCORD_ID') || '').trim();
}

function triageEvaluation_() {
  var start = triageProps_().getProperty('GMAIL_TRIAGE_EVALUATION_START');
  var startMs = start ? Date.parse(start) : NaN;
  var endsMs = isFinite(startMs) ? startMs + TRIAGE_EVALUATION_DAYS * TRIAGE_DAY_MS : NaN;
  // Before triage has ever been live, the evaluation has not started, and the
  // evaluation rules apply.
  return { start: start || null, endsAt: isFinite(endsMs) ? new Date(endsMs).toISOString() : null, inEvaluation: !isFinite(endsMs) || Date.now() < endsMs };
}

/**
 * Discord user ids allowed to approve a plan holding these actions. During the
 * 14-day evaluation a trash batch needs Catalina, whatever else is configured.
 */
function triageApprovers_(actions) {
  var catalina = triageCatalinaId_();
  var cfg = {};
  var raw = triageProps_().getProperty('GMAIL_TRIAGE_APPROVERS');
  if (raw) {
    try {
      cfg = JSON.parse(raw) || {};
    } catch (e) {
      throw triageErr_('disabled', 'GMAIL_TRIAGE_APPROVERS is not valid JSON.');
    }
  }
  var evaluation = triageEvaluation_();
  var valid = function (list) {
    return (Array.isArray(list) ? list : []).map(String).filter(function (id) { return /^\d{15,22}$/.test(id); });
  };
  var sets = actions.map(function (a) {
    if (a === 'trash' && evaluation.inEvaluation) return valid([catalina]);
    var list = valid(cfg[a]);
    if (!list.length) list = valid(cfg['default']);
    if (!list.length) list = valid([catalina]);
    return list;
  });
  var out = sets.length ? sets[0] : [];
  for (var i = 1; i < sets.length; i++) out = out.filter(function (id) { return sets[i].indexOf(id) !== -1; });
  if (!out.length) throw triageErr_('approval', 'No approver is configured for ' + actions.join(', ') + '. Set GMAIL_TRIAGE_CATALINA_DISCORD_ID (and optionally GMAIL_TRIAGE_APPROVERS) in Script properties.');
  return out;
}

// ---- mailbox ---------------------------------------------------------------------

function triageMailbox_() {
  return String(Gmail.Users.getProfile('me').emailAddress || '').toLowerCase();
}

/** The mailbox the request expects, the one this deployment was pinned to, and the one Gmail reports must all be the same. */
function triageAssertMailbox_(expected) {
  var pinned = String(triageProps_().getProperty('GMAIL_TRIAGE_MAILBOX') || '').toLowerCase();
  if (!pinned) throw triageErr_('disabled', 'This deployment has no mailbox pinned. Run setupTriage() in the editor.');
  var actual = triageMailbox_();
  var effective = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (actual !== pinned || effective !== pinned) throw triageErr_('wrong_mailbox', 'This deployment is pinned to ' + pinned + ' but is running as ' + actual + '. Nothing was changed.');
  if (!expected || String(expected).toLowerCase() !== pinned) throw triageErr_('wrong_mailbox', 'The request is for ' + (expected || '(no mailbox)') + ' but this deployment serves ' + pinned + '. Nothing was changed.');
  return pinned;
}

// ---- labels ----------------------------------------------------------------------

function triageLabelIndex_() {
  var labels = (Gmail.Users.Labels.list('me').labels || []);
  var byId = Object.create(null);
  var byName = Object.create(null);
  labels.forEach(function (l) {
    byId[l.id] = l;
    byName[String(l.name).toLowerCase()] = l;
  });
  return { labels: labels, byId: byId, byName: byName };
}

function triageListLabels_(r, includeCounts) {
  triageAssertMailbox_(r.expectedMailbox);
  var idx = triageLabelIndex_();
  var policy = triagePolicy_();
  var out = idx.labels.map(function (l) {
    var full = l;
    if (includeCounts) {
      try {
        full = Gmail.Users.Labels.get('me', l.id);
      } catch (e) {
        full = l;
      }
    }
    var path = String(l.name).split('/');
    return {
      id: l.id,
      name: l.name,
      type: l.type === 'system' ? 'system' : 'user',
      path: path,
      parent: path.length > 1 ? path.slice(0, -1).join('/') : null,
      // Gmail leaves zero counts out of the response.
      messagesTotal: includeCounts ? Number(full.messagesTotal) || 0 : undefined,
      messagesUnread: includeCounts ? Number(full.messagesUnread) || 0 : undefined,
      threadsTotal: includeCounts ? Number(full.threadsTotal) || 0 : undefined,
      threadsUnread: includeCounts ? Number(full.threadsUnread) || 0 : undefined,
      triageAllowed: l.type !== 'system' && triageLabelAllowed_(l, policy),
    };
  });
  out.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  return { labels: out };
}

function triageLabelAllowed_(label, policy) {
  if (!label || label.type === 'system') return false;
  var name = String(label.name);
  return policy.labelAllowlist.some(function (entry) {
    return entry.charAt(entry.length - 1) === '/' ? name.indexOf(entry) === 0 || name === entry.slice(0, -1) : name === entry;
  });
}

function triageIsDraftRelated_(label) {
  return !!label && /draft/i.test(String(label.name));
}

function triageResolveLabel_(ref, idx) {
  if (typeof ref !== 'string' || !ref) return null;
  return idx.byId[ref] || idx.byName[ref.toLowerCase()] || null;
}

// ---- search ----------------------------------------------------------------------

var TRIAGE_CATEGORIES = { primary: true, social: true, promotions: true, updates: true, forums: true };

function triageDateTerm_(v, op) {
  if (v === undefined || v === null || v === '') return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw triageErr_('bad_request', op + ' must be YYYY-MM-DD');
  return op + ':' + String(v).replace(/-/g, '/');
}

function triageMessageSummary_(msg, idx) {
  var labels = msg.labelIds || [];
  var category = null;
  labels.forEach(function (l) {
    if (l.indexOf('CATEGORY_') === 0) category = l.slice(9).toLowerCase();
  });
  return {
    messageId: msg.id,
    threadId: msg.threadId,
    date: triageDateOf_(msg),
    from: triageClean_(triageHeader_(msg, 'From'), 200),
    subject: triageClean_(triageHeader_(msg, 'Subject'), 300),
    snippet: triageClean_(msg.snippet, 300),
    labelIds: labels.slice(),
    labelNames: labels.map(function (id) { return idx.byId[id] ? idx.byId[id].name : id; }),
    unread: triageHas_(labels, 'UNREAD'),
    starred: triageHas_(labels, 'STARRED'),
    inInbox: triageHas_(labels, 'INBOX'),
    inSpam: triageHas_(labels, 'SPAM'),
    inTrash: triageHas_(labels, 'TRASH'),
    isDraft: triageHas_(labels, 'DRAFT'),
    category: category,
  };
}

function triageBalanced_(q) {
  var depth = 0;
  for (var i = 0; i < q.length; i++) {
    var ch = q.charAt(i);
    if (ch === '(' || ch === '{') depth++;
    if (ch === ')' || ch === '}') depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function triageSearch_(r) {
  triageAssertMailbox_(r.expectedMailbox);
  var parts = [];
  var scope = triageProps_().getProperty('GMAIL_TRIAGE_QUERY_SCOPE') || '';
  // Each part is parenthesised, so an OR in the query cannot escape the scope or the filters.
  if (scope.trim()) parts.push('(' + scope.trim() + ')');
  if (r.query !== undefined && r.query !== null) {
    if (typeof r.query !== 'string' || r.query.length > 500 || /[\r\n]/.test(r.query)) throw triageErr_('bad_request', 'query must be one line of Gmail search syntax, at most 500 characters');
    if (!triageBalanced_(r.query)) throw triageErr_('bad_request', 'query has unbalanced brackets');
    if (r.query.trim()) parts.push('(' + r.query.trim() + ')');
  }
  if (r.category) {
    if (typeof r.category !== 'string' || !triageOwn_(TRIAGE_CATEGORIES, r.category)) throw triageErr_('bad_request', 'category must be primary, social, promotions, updates or forums');
    parts.push('category:' + r.category);
  }
  var after = triageDateTerm_(r.after, 'after');
  var before = triageDateTerm_(r.before, 'before');
  if (after) parts.push(after);
  if (before) parts.push(before);
  if (r.inSpam) parts.push('in:spam');
  var opts = { q: parts.join(' '), maxResults: Math.max(1, Math.min(Math.floor(Number(r.max)) || 25, 100)), includeSpamTrash: !!(r.inSpam || r.includeSpamTrash) };
  if (r.pageToken) {
    if (typeof r.pageToken !== 'string' || r.pageToken.length > 200) throw triageErr_('bad_request', 'pageToken is not valid');
    opts.pageToken = r.pageToken;
  }
  if (r.labelIds) {
    if (!Array.isArray(r.labelIds) || r.labelIds.length > 10) throw triageErr_('bad_request', 'labelIds must be a list of at most 10 ids');
    opts.labelIds = r.labelIds.map(String);
  }
  var res = Gmail.Users.Messages.list('me', opts);
  var idx = triageLabelIndex_();
  var messages = (res.messages || []).map(function (ref) {
    try {
      return triageMessageSummary_(Gmail.Users.Messages.get('me', ref.id, { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] }), idx);
    } catch (e) {
      return { messageId: ref.id, threadId: ref.threadId, error: triageErrorKind_(e) };
    }
  });
  return { query: opts.q, messages: messages, nextPageToken: res.nextPageToken || null, resultSizeEstimate: res.resultSizeEstimate || 0 };
}

// ---- status ----------------------------------------------------------------------

function triageStatus_(auth) {
  var p = triageProps_();
  var discordReady = !!(p.getProperty('GMAIL_TRIAGE_DISCORD_BOT_TOKEN') && p.getProperty('GMAIL_TRIAGE_DISCORD_CHANNEL_ID') && p.getProperty('GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID'));
  return {
    version: GMAIL_TRIAGE_VERSION,
    mailbox: String(p.getProperty('GMAIL_TRIAGE_MAILBOX') || '') || null,
    mode: triageMode_(),
    evaluation: triageEvaluation_(),
    policy: triagePolicy_(),
    approvals: { discordConfigured: discordReady, catalinaConfigured: /^\d{15,22}$/.test(triageCatalinaId_()), channelId: p.getProperty('GMAIL_TRIAGE_DISCORD_CHANNEL_ID') || null },
    tokenLabel: auth ? auth.label : undefined,
    capabilities: auth ? auth.caps.slice() : undefined,
  };
}

// ---- preview ---------------------------------------------------------------------

function triageGetMessage_(id) {
  try {
    return Gmail.Users.Messages.get('me', id, { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] });
  } catch (e) {
    if (triageErrorKind_(e) === 'not_found') return null;
    throw e;
  }
}

/** Newest non-draft message date in the thread, as epoch ms text. A reply arriving later changes it. */
function triageThreadLatest_(threadId) {
  var t = Gmail.Users.Threads.get('me', threadId, { format: 'minimal' });
  var latest = 0;
  (t.messages || []).forEach(function (m) {
    if (triageHas_(m.labelIds, 'DRAFT')) return;
    var d = Number(m.internalDate) || 0;
    if (d > latest) latest = d;
  });
  return String(latest);
}

/**
 * Works out one message's change. Returns {status, reason?, add, remove, expect, actions, protectedReasons}.
 * Called at preview and again, on fresh state, at apply, so the same rules bind both.
 */
function triageEvaluate_(msg, wanted, idx, policy) {
  var before = triageSorted_(msg.labelIds);
  var actions = wanted.map(function (w) { return w.action; });
  var res = { status: 'will_change', add: [], remove: [], before: before, expect: before, actions: actions, protectedReasons: [] };
  var refuse = function (reason) {
    res.status = 'refused';
    res.reason = reason;
    return res;
  };
  if (triageHas_(before, 'DRAFT')) return refuse('This is a draft. Triage never changes drafts.');
  var hasTrashAction = actions.some(function (a) { return a === 'trash' || a === 'untrash'; });
  if (hasTrashAction && actions.length > 1) return refuse('Trash and untrash cannot be combined with other actions on the same message in one batch.');

  var add = Object.create(null);
  var remove = Object.create(null);
  var starred = triageHas_(before, 'STARRED');
  for (var i = 0; i < wanted.length; i++) {
    var w = wanted[i];
    switch (w.action) {
      case 'modifyLabels': {
        var adds = w.addLabels || [];
        var removes = w.removeLabels || [];
        if (!adds.length && !removes.length) return refuse('modifyLabels needs addLabels or removeLabels.');
        for (var a = 0; a < adds.length; a++) {
          var la = triageResolveLabel_(adds[a], idx);
          if (!la) return refuse('Label not found: ' + triageClean_(adds[a], 80));
          if (!triageLabelAllowed_(la, policy)) return refuse('Label "' + la.name + '" is not on the triage allowlist.');
          if (triageIsDraftRelated_(la)) return refuse('Label "' + la.name + '" is draft-related; triage leaves draft labels to people.');
          add[la.id] = true;
        }
        for (var b = 0; b < removes.length; b++) {
          var lr = triageResolveLabel_(removes[b], idx);
          if (!lr) return refuse('Label not found: ' + triageClean_(removes[b], 80));
          if (!triageLabelAllowed_(lr, policy)) return refuse('Label "' + lr.name + '" is not on the triage allowlist.');
          if (triageIsDraftRelated_(lr)) return refuse('Label "' + lr.name + '" is draft-related and is never removed by triage.');
          remove[lr.id] = true;
        }
        break;
      }
      case 'markRead':
        remove.UNREAD = true;
        break;
      case 'markUnread':
        add.UNREAD = true;
        break;
      case 'archive':
        if (starred) return refuse('Starred messages are never archived by triage.');
        remove.INBOX = true;
        break;
      case 'restoreInbox':
        if (triageHas_(before, 'TRASH')) return refuse('The message is in Trash. Use untrash.');
        if (triageHas_(before, 'SPAM')) return refuse('The message is in Spam. Use removeFromSpam.');
        add.INBOX = true;
        break;
      case 'removeFromSpam':
        if (!triageHas_(before, 'SPAM')) return refuse('The message is not in Spam.');
        remove.SPAM = true;
        add.INBOX = true;
        break;
      case 'trash': {
        if (starred) return refuse('Starred messages are never trashed by triage.');
        var reasons = triageProtectedReasons_(msg, idx);
        res.protectedReasons = reasons;
        if (reasons.length) return refuse('Protected (' + reasons.join(', ') + '): triage never trashes it. Only bulk or automated mail with nothing financial, legal or personal in it can be trashed.');
        if (triageHas_(before, 'TRASH')) {
          res.status = 'no_change';
          return res;
        }
        // Gmail's trash also takes a message out of the Inbox and out of Spam.
        res.add = ['TRASH'];
        res.remove = before.filter(function (l) { return l === 'INBOX' || l === 'SPAM'; });
        res.expect = triageSorted_(before.filter(function (l) { return l !== 'INBOX' && l !== 'SPAM'; }).concat(['TRASH']));
        return res;
      }
      case 'untrash':
        if (!triageHas_(before, 'TRASH')) {
          res.status = 'no_change';
          return res;
        }
        res.remove = ['TRASH'];
        res.expect = triageSorted_(before.filter(function (l) { return l !== 'TRASH'; }));
        return res;
      default:
        return refuse('Unknown action: ' + triageClean_(w.action, 40));
    }
  }
  for (var k in add) if (remove[k]) return refuse('The same label cannot be added and removed in one batch.');
  // Labels that are already in the wanted state are not part of the change.
  res.add = Object.keys(add).filter(function (l) { return !triageHas_(before, l); }).sort();
  res.remove = Object.keys(remove).filter(function (l) { return triageHas_(before, l); }).sort();
  if (triageHas_(res.remove, 'STARRED') || triageHas_(res.remove, 'IMPORTANT')) return refuse('Starred and Important are never changed by triage.');
  res.expect = triageSorted_(before.filter(function (l) { return res.remove.indexOf(l) === -1; }).concat(res.add));
  var nameOf = function (id) { return idx.byId[id] ? String(idx.byId[id].name) : id; };
  res.addNames = res.add.map(nameOf);
  res.removeNames = res.remove.map(nameOf);
  if (!res.add.length && !res.remove.length) res.status = 'no_change';
  return res;
}

function triageNeedsApproval_(actions, policy) {
  return actions.filter(function (a) { return policy.requireApproval[a]; });
}

function triageCode_(digest) {
  return 'TRI-' + digest.slice(0, 8).toUpperCase();
}

/** The approval card. Built only from the signed plan, so what the approver reads is what is applied. */
function triageEscapeMd_(s) {
  return String(s).replace(/([\\*_~`|>#\[\]()<:@])/g, '\\$1');
}

function triageCardText_(plan) {
  var digest = triageSha256_(triageCanonical_(plan));
  var lines = ['**Inbox triage approval ' + triageCode_(digest) + '**', 'Mailbox: ' + triageEscapeMd_(plan.mailbox)];
  if (plan.rule) lines.push('Rule: ' + triageEscapeMd_(plan.rule));
  var groups = Object.create(null);
  var order = [];
  var others = 0;
  plan.items.forEach(function (it) {
    if (!it.requiresApproval) {
      others++;
      return;
    }
    var key = it.actions.join('+');
    if (!groups[key]) {
      groups[key] = [];
      order.push(key);
    }
    groups[key].push(it);
  });
  order.forEach(function (key) {
    var label = key.split('+').map(function (a) { return TRIAGE_ACTIONS[a] || a; }).join(' + ');
    lines.push('');
    lines.push('**' + label + ' (' + groups[key].length + ')**');
    groups[key].forEach(function (it) {
      var labelsNote = '';
      if (triageHas_(it.actions, 'modifyLabels')) {
        labelsNote = ' [' + (it.addNames || []).map(function (n) { return '+' + n; }).concat((it.removeNames || []).map(function (n) { return '-' + n; })).map(triageEscapeMd_).join(', ') + ']';
      }
      lines.push('• ' + (it.date || '?').slice(0, 10) + ' · ' + triageEscapeMd_(it.from) + ' · ' + triageEscapeMd_(it.subject || '(no subject)') + labelsNote);
    });
  });
  if (others) lines.push('', 'Also in this batch, not needing approval: ' + others + ' message(s).');
  lines.push('', 'Expires: ' + plan.expiresAt);
  lines.push('Approver: reply to this message (right-click > Reply) with approve to apply it, or reject to cancel.');
  var text = lines.join('\n');
  if (text.length > 1990) throw triageErr_('refused', 'This batch is too long for one approval card. Split it into smaller batches.');
  return text;
}

function triagePreview_(r) {
  var mailbox = triageAssertMailbox_(r.expectedMailbox);
  var policy = triagePolicy_();
  var list = r.actions;
  if (!Array.isArray(list) || !list.length) throw triageErr_('bad_request', 'actions must be a non-empty list');
  if (list.length > policy.maxBatch * 2) throw triageErr_('bad_request', 'Too many actions. The batch limit is ' + policy.maxBatch + ' messages.');
  var rule = r.rule === undefined || r.rule === null ? '' : triageClean_(r.rule, 200);

  // Group the wanted actions by message: one change per message per plan.
  var byMessage = Object.create(null);
  var order = [];
  for (var i = 0; i < list.length; i++) {
    var w = list[i] || {};
    if (typeof w.messageId !== 'string' || !TRIAGE_ID_SHAPE.test(w.messageId)) throw triageErr_('bad_request', 'Each action needs a valid messageId');
    if (typeof w.action !== 'string' || !triageOwn_(TRIAGE_ACTIONS, w.action)) throw triageErr_('bad_request', 'Unknown action: ' + triageClean_(w.action, 40));
    if (w.addLabels !== undefined && !Array.isArray(w.addLabels)) throw triageErr_('bad_request', 'addLabels must be a list');
    if (w.removeLabels !== undefined && !Array.isArray(w.removeLabels)) throw triageErr_('bad_request', 'removeLabels must be a list');
    if (!byMessage[w.messageId]) {
      byMessage[w.messageId] = [];
      order.push(w.messageId);
    }
    byMessage[w.messageId].push({ action: w.action, addLabels: w.addLabels, removeLabels: w.removeLabels });
  }
  if (order.length > policy.maxBatch) throw triageErr_('refused', 'This batch has ' + order.length + ' messages; the limit is ' + policy.maxBatch + '.');

  var idx = triageLabelIndex_();
  var results = [];
  var items = [];
  order.forEach(function (id) {
    var msg = triageGetMessage_(id);
    if (!msg) {
      results.push({ messageId: id, status: 'not_found' });
      return;
    }
    var ev = triageEvaluate_(msg, byMessage[id], idx, policy);
    var summary = {
      messageId: id,
      threadId: msg.threadId,
      actions: ev.actions,
      status: ev.status,
      reason: ev.reason,
      from: triageSenderEmail_(triageHeader_(msg, 'From')),
      subject: triageClean_(triageHeader_(msg, 'Subject'), 60),
      date: triageDateOf_(msg),
      before: ev.before,
      after: ev.expect,
      add: ev.add,
      remove: ev.remove,
      protectedReasons: ev.protectedReasons.length ? ev.protectedReasons : undefined,
      requiresApproval: ev.status === 'will_change' && triageNeedsApproval_(ev.actions, policy).length > 0,
    };
    results.push(summary);
    if (ev.status !== 'will_change') return;
    var item = {
      messageId: id,
      threadId: msg.threadId,
      actions: ev.actions,
      add: ev.add,
      remove: ev.remove,
      before: ev.before,
      expect: ev.expect,
      historyId: String(msg.historyId || ''),
      requiresApproval: summary.requiresApproval,
      addNames: ev.addNames || [],
      removeNames: ev.removeNames || [],
      from: summary.from,
      subject: summary.subject,
      date: summary.date,
      wanted: byMessage[id],
    };
    if (triageHas_(ev.actions, 'trash')) item.threadLatest = triageThreadLatest_(msg.threadId);
    items.push(item);
  });

  var approvalActions = [];
  items.forEach(function (it) {
    if (!it.requiresApproval) return;
    triageNeedsApproval_(it.actions, policy).forEach(function (a) {
      if (approvalActions.indexOf(a) === -1) approvalActions.push(a);
    });
  });
  if (triageRecordEstimate_(items) > TRIAGE_PROPERTY_LIMIT) {
    throw triageErr_('refused', 'This batch is too large for one operation record. Use fewer messages or fewer labels per message.');
  }
  var approvalCount = items.filter(function (it) { return it.requiresApproval; }).length;
  if (approvalCount > policy.maxApprovalBatch) {
    throw triageErr_('refused', approvalCount + ' messages need approval; one approval card covers at most ' + policy.maxApprovalBatch + '. Split the batch.');
  }

  var out = { mailbox: mailbox, mode: triageMode_(), results: results, plan: null };
  if (!items.length) return out;
  var now = Date.now();
  var plan = {
    v: 1,
    kind: 'plan',
    mailbox: mailbox,
    rule: rule,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + policy.approvalTtlHours * 3600 * 1000).toISOString(),
    items: items,
    approvalActions: approvalActions.sort(),
  };
  var digest = triageSha256_(triageCanonical_(plan));
  out.plan = plan;
  out.planSig = triageSign_(plan);
  out.digest = digest;
  out.code = triageCode_(digest);
  if (approvalActions.length) {
    out.approval = { required: true, actions: plan.approvalActions, approvers: triageApprovers_(plan.approvalActions), cardText: triageCardText_(plan) };
  } else {
    out.approval = { required: false };
  }
  return out;
}

// ---- approvals (Discord) ---------------------------------------------------------

function triageDiscordGet_(route) {
  var token = triageProps_().getProperty('GMAIL_TRIAGE_DISCORD_BOT_TOKEN');
  if (!token) throw triageErr_('approval', 'Approvals are not configured: GMAIL_TRIAGE_DISCORD_BOT_TOKEN is missing.');
  var res = UrlFetchApp.fetch('https://discord.com/api/v10' + route, {
    method: 'get',
    headers: { Authorization: 'Bot ' + token, 'User-Agent': 'DiscordBot (https://github.com/jasonmlong/gmail-send-remote, ' + GMAIL_TRIAGE_VERSION + ')' },
    muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  if (code === 404) return null;
  if (code < 200 || code >= 300) throw triageErr_('approval', 'Discord answered ' + code + ' while checking the approval. Nothing was changed.');
  return JSON.parse(res.getContentText());
}

// An approval is the whole reply: "approve" (optionally with the card code), nothing else.
// Anything that starts like a rejection counts as one, and a rejection always wins.
var TRIAGE_APPROVE = /^\s*(approve|approved|yes|go)(\s+TRI-[0-9A-F]{8})?\s*[.!]*\s*$/i;
var TRIAGE_REJECT = /^\s*(reject|rejected|no|cancel|stop|wait|hold|don'?t)\b/i;

/**
 * An approval is a reply, from a configured approver, to the exact card this
 * plan produces, posted in the configured channel by the configured bot after
 * the plan was made and never edited, made before the plan expired. Whether it
 * was already used is checked again under the lock, where it is claimed.
 */
function triageCheckApproval_(plan, cardMessageId) {
  var p = triageProps_();
  var channel = p.getProperty('GMAIL_TRIAGE_DISCORD_CHANNEL_ID');
  var cardAuthor = p.getProperty('GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID');
  if (!channel || !cardAuthor) throw triageErr_('approval', 'Approvals are not configured: set GMAIL_TRIAGE_DISCORD_CHANNEL_ID and GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID.');
  if (typeof cardMessageId !== 'string' || !/^\d{15,22}$/.test(cardMessageId)) throw triageErr_('approval', 'This batch needs an approval and no approval card was given. Request one with the preview.');
  var approvers = triageApprovers_(plan.approvalActions);
  var createdMs = Date.parse(plan.createdAt);
  var expiresMs = Date.parse(plan.expiresAt);

  var card = triageDiscordGet_('/channels/' + channel + '/messages/' + cardMessageId);
  if (!card) throw triageErr_('approval', 'The approval card was not found in the approvals channel.');
  if (!card.author || card.author.id !== cardAuthor) throw triageErr_('approval', 'The approval card was not posted by the triage bot.');
  // The bot's credential is not out of the agent's reach, so an edited card
  // could carry an approval from one batch over to another. Edited cards never count.
  if (card.edited_timestamp) throw triageErr_('approval', 'The approval card was edited after it was posted, so it no longer counts. Preview again.');
  // Only the plain text counts, so nothing beside it (an embed, a file, buttons, a poll) may say something else.
  var nonEmpty = function (v) { return Array.isArray(v) ? v.length > 0 : !!v; };
  if ((card.type !== undefined && card.type !== 0) || nonEmpty(card.embeds) || nonEmpty(card.attachments) || nonEmpty(card.components) || nonEmpty(card.sticker_items) || nonEmpty(card.poll)) {
    throw triageErr_('approval', 'The approval card carries more than plain text, so it does not count. Preview again.');
  }
  if (!(Date.parse(card.timestamp) >= createdMs - 1000)) throw triageErr_('approval', 'The approval card is older than this plan.');
  if (triageSha256_(String(card.content || '')) !== triageSha256_(triageCardText_(plan))) {
    throw triageErr_('approval', 'The approval card does not match this plan (it belongs to another batch). Nothing was changed.');
  }
  var after = cardMessageId;
  var approved = null;
  var lateApproval = false;
  for (var page = 0; page < 5; page++) {
    var batch = triageDiscordGet_('/channels/' + channel + '/messages?after=' + after + '&limit=100') || [];
    batch.sort(function (a, b) { return a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
    for (var i = 0; i < batch.length; i++) {
      var m = batch[i];
      var ref = m.message_reference || {};
      if (ref.message_id !== cardMessageId || !m.author || m.author.bot || approvers.indexOf(m.author.id) === -1) continue;
      if (m.type !== undefined && m.type !== 19) continue;
      if (ref.type !== undefined && ref.type !== 0) continue;
      if (ref.channel_id !== undefined && ref.channel_id !== channel) continue;
      var text = String(m.content || '');
      // A rejection always wins, even an edited one or one made after the approval.
      if (TRIAGE_REJECT.test(text)) return { status: 'rejected', approverId: m.author.id, replyId: m.id };
      var ts = Date.parse(m.timestamp);
      if (!(ts <= expiresMs)) {
        if (TRIAGE_APPROVE.test(text)) lateApproval = true;
        continue;
      }
      // An edited approval could have said something else when it was first read; it does not count.
      if (m.edited_timestamp) continue;
      if (!approved && TRIAGE_APPROVE.test(text)) approved = { status: 'approved', approverId: m.author.id, replyId: m.id, cardMessageId: cardMessageId, approvedAt: m.timestamp };
    }
    if (batch.length < 100) break;
    after = batch[batch.length - 1].id;
  }
  if (approved) return approved;
  return { status: lateApproval || Date.now() > expiresMs ? 'expired' : 'waiting' };
}

// ---- operation records -------------------------------------------------------------
//
// GMAIL_TRIAGE_OP_<operationId>: { digest, at, kind, undone?, items: { <messageId>: { a, r, h, u?, uh? } } }
//   a / r  the labels this operation actually added / removed on that message (TRASH included)
//   h      the message's historyId right after the change: undo proceeds only if nothing touched it since
//   u      set once undone
// GMAIL_TRIAGE_APPROVAL_<cardMessageId>: { op, at }  which operation spent that approval
// Both are pruned after 35 days. A message changed by an operation is never changed again by a
// retry of that operation, whatever its labels look like later.

var TRIAGE_OP_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;
var TRIAGE_PROPERTY_LIMIT = 8500;
var TRIAGE_STORE_SOFT_LIMIT = 400000;

/** Worst-case size of an operation record for these items, including what undo adds. */
function triageRecordEstimate_(items) {
  var size = 120;
  items.forEach(function (it) {
    var labels = (it.add || []).concat(it.remove || [], ['TRASH', 'INBOX', 'SPAM']);
    size += String(it.messageId).length + 60 + labels.reduce(function (n, l) { return n + String(l).length + 3; }, 0);
  });
  return size;
}

function triageLocked_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw triageErr_('conflict', 'Another triage change is in progress. Try again in a moment.');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function triageReadRecord_(key) {
  var raw = triageProps_().getProperty(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw triageErr_('conflict', 'The record ' + key + ' is damaged. Nothing was changed.');
  }
}

function triageWriteRecord_(key, rec) {
  var text = JSON.stringify(rec);
  if (text.length > TRIAGE_PROPERTY_LIMIT) throw triageErr_('refused', 'The operation record is too large. Use a smaller batch.');
  triageProps_().setProperty(key, text);
}

/** Drop records older than 35 days, then refuse new work if the store is still nearly full. */
function triagePruneAndCheckStore_() {
  var p = triageProps_();
  var all = p.getProperties();
  var cutoff = Date.now() - 35 * TRIAGE_DAY_MS;
  var size = 0;
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('GMAIL_TRIAGE_OP_') === 0 || k.indexOf('GMAIL_TRIAGE_APPROVAL_') === 0) {
      var at = NaN;
      try {
        at = Date.parse(JSON.parse(all[k]).at);
      } catch (e) {
        at = NaN;
      }
      if (isFinite(at) && at < cutoff) {
        p.deleteProperty(k);
        return;
      }
    }
    size += k.length + String(all[k]).length;
  });
  if (size > TRIAGE_STORE_SOFT_LIMIT) throw triageErr_('disabled', 'The triage record store is nearly full (' + size + ' bytes). Nothing was changed. Old records clear after 35 days.');
}

function triageMutate_(item) {
  if (triageHas_(item.actions, 'trash')) {
    Gmail.Users.Messages.trash('me', item.messageId);
  } else if (triageHas_(item.actions, 'untrash')) {
    Gmail.Users.Messages.untrash('me', item.messageId);
  } else {
    Gmail.Users.Messages.modify({ addLabelIds: item.add, removeLabelIds: item.remove }, 'me', item.messageId);
  }
}

/** Whether the message now shows the change. Trash and untrash are judged on the TRASH label alone, because Gmail decides the rest. */
function triageReached_(item, labels) {
  if (triageHas_(item.actions, 'trash')) return triageHas_(labels, 'TRASH');
  if (triageHas_(item.actions, 'untrash')) return !triageHas_(labels, 'TRASH');
  return item.add.every(function (l) { return triageHas_(labels, l); }) && item.remove.every(function (l) { return !triageHas_(labels, l); });
}

/**
 * What this operation itself changed: only labels it asked for (or that Gmail's
 * trash moves) and that really flipped. A label a person added during the
 * change is never part of it, so undo never takes it away.
 */
function triageDelta_(item, before, after) {
  var wantAdd = item.add.slice();
  var wantRemove = item.remove.slice();
  if (triageHas_(item.actions, 'trash')) {
    wantAdd = ['TRASH'];
    wantRemove = ['INBOX', 'SPAM'];
  }
  if (triageHas_(item.actions, 'untrash')) {
    wantAdd = [];
    wantRemove = ['TRASH'];
  }
  return {
    a: wantAdd.filter(function (l) { return !triageHas_(before, l) && triageHas_(after, l); }),
    r: wantRemove.filter(function (l) { return triageHas_(before, l) && !triageHas_(after, l); }),
  };
}

// ---- apply -----------------------------------------------------------------------

function triageApply_(r) {
  var mode = triageMode_();
  if (mode === 'off') throw triageErr_('disabled', 'Triage is switched off (emergency stop). Nothing was changed.');
  var dryRun = r.dryRun !== false || mode !== 'live';
  var plan = r.plan;
  if (!plan || plan.kind !== 'plan' || !Array.isArray(plan.items)) throw triageErr_('bad_request', 'A plan from preview is required');
  if (!triageVerifySig_(plan, r.planSig)) throw triageErr_('refused', 'This plan was not produced by this deployment, or it was modified. Preview again.');
  var mailbox = triageAssertMailbox_(r.expectedMailbox);
  if (plan.mailbox !== mailbox) throw triageErr_('wrong_mailbox', 'The plan is for ' + plan.mailbox + '. Nothing was changed.');
  if (Date.now() > Date.parse(plan.expiresAt)) throw triageErr_('refused', 'This plan expired at ' + plan.expiresAt + '. Preview again.');
  if (typeof r.operationId !== 'string' || !TRIAGE_OP_SHAPE.test(r.operationId)) throw triageErr_('bad_request', 'operationId must be 8-64 letters, digits, - or _');

  var policy = triagePolicy_();
  if (plan.items.length > policy.maxBatch) throw triageErr_('refused', 'The batch limit is now ' + policy.maxBatch + ' messages. Preview again.');
  var digest = triageSha256_(triageCanonical_(plan));

  // The approval need is decided by today's policy, so tightening a rule
  // applies to plans that were previewed before the change.
  var approvalActions = [];
  plan.items.forEach(function (it) {
    triageNeedsApproval_(it.actions, policy).forEach(function (a) {
      if (approvalActions.indexOf(a) === -1) approvalActions.push(a);
    });
  });
  approvalActions.sort();
  var approval = null;
  if (approvalActions.length) {
    var planActions = plan.approvalActions || [];
    if (approvalActions.some(function (a) { return planActions.indexOf(a) === -1; })) {
      throw triageErr_('approval', 'The policy now needs approval for ' + approvalActions.join(', ') + ', which this plan did not ask for. Preview again.');
    }
    approval = triageCheckApproval_(plan, r.cardMessageId);
    if (approval.status !== 'approved' && (!dryRun || approval.status === 'rejected')) {
      var why = approval.status === 'waiting' ? 'is still waiting for the approver' : approval.status === 'expired' ? 'expired before it was approved' : 'was rejected by the approver';
      throw triageErr_('approval', 'The approval ' + why + '. Nothing was changed.');
    }
  }

  return triageLocked_(function () {
    // The owner may have pressed the emergency stop, or the plan expired, while
    // this request waited on Discord or on the lock.
    var lockedMode = triageMode_();
    if (lockedMode === 'off') throw triageErr_('disabled', 'Triage is switched off (emergency stop). Nothing was changed.');
    if (lockedMode !== 'live') dryRun = true;
    if (Date.now() > Date.parse(plan.expiresAt)) throw triageErr_('refused', 'This plan expired at ' + plan.expiresAt + '. Preview again.');
    policy = triagePolicy_();
    if (plan.items.length > policy.maxBatch) throw triageErr_('refused', 'The batch limit is now ' + policy.maxBatch + ' messages. Preview again.');
    if (triageRecordEstimate_(plan.items) > TRIAGE_PROPERTY_LIMIT) throw triageErr_('refused', 'This batch is too large for one operation record. Preview a smaller batch.');
    var p = triageProps_();
    var opKey = 'GMAIL_TRIAGE_OP_' + r.operationId;
    var rec = triageReadRecord_(opKey);
    if (rec && rec.digest !== digest) throw triageErr_('conflict', 'operationId ' + r.operationId + ' was already used for a different plan.');
    if (rec && rec.undone) throw triageErr_('conflict', 'Operation ' + r.operationId + ' was undone. Preview again, and get a new approval if one is needed.');
    var approvalKey = approval && approval.status === 'approved' ? 'GMAIL_TRIAGE_APPROVAL_' + approval.cardMessageId : null;
    if (approvalKey) {
      var binding = triageReadRecord_(approvalKey);
      if (binding && binding.op !== r.operationId) throw triageErr_('approval', 'That approval was already used by another operation. Request a new one.');
    }
    if (!dryRun) {
      triagePruneAndCheckStore_();
      if (!rec) rec = { digest: digest, at: new Date().toISOString(), kind: 'apply', items: {} };
      triageWriteRecord_(opKey, rec);
      if (approvalKey) triageWriteRecord_(approvalKey, { op: r.operationId, at: new Date().toISOString() });
    }
    var idx = triageLabelIndex_();
    var stopped = null;
    var items = plan.items.map(function (item) {
      var out = { messageId: item.messageId, threadId: item.threadId, actions: item.actions, before: item.before };
      if (stopped) {
        out.outcome = 'not_attempted';
        out.reason = stopped;
        return out;
      }
      var done = rec && rec.items && rec.items[item.messageId];
      if (done) {
        // Changed by this operation already: never again, whatever the labels say now.
        out.outcome = 'already_applied';
        out.changed = { added: done.a, removed: done.r };
        return out;
      }
      try {
        var msg = triageGetMessage_(item.messageId);
        if (!msg) {
          out.outcome = 'not_found';
          return out;
        }
        var cur = triageSorted_(msg.labelIds);
        out.after = cur;
        var untouched = String(msg.historyId || '') === item.historyId && triageSameSet_(cur, item.before);
        if (!untouched) {
          if (triageSameSet_(cur, item.expect)) {
            out.outcome = 'already_applied';
            out.reason = 'The message already shows this change. Not recorded as changed by this operation, so undo will not reverse it.';
          } else {
            out.outcome = 'skipped_changed';
            out.reason = 'The message changed since the preview, most likely by a person. Left alone.';
          }
          return out;
        }
        var ev = triageEvaluate_(msg, item.wanted, idx, policy);
        if (ev.status !== 'will_change' || !triageSameSet_(ev.add, item.add) || !triageSameSet_(ev.remove, item.remove)) {
          out.outcome = 'refused';
          out.reason = ev.reason || 'The rules no longer allow this change.';
          return out;
        }
        if (item.threadLatest !== undefined && triageThreadLatest_(item.threadId) !== item.threadLatest) {
          out.outcome = 'skipped_thread_new_reply';
          out.reason = 'A newer message arrived in this conversation since the preview. Left alone.';
          return out;
        }
        if (dryRun) {
          out.outcome = 'would_apply';
          out.after = item.expect;
          return out;
        }
        if (triageMode_() !== 'live') {
          stopped = 'Triage left live mode during the operation; nothing further was changed.';
          out.outcome = 'not_attempted';
          out.reason = stopped;
          return out;
        }
        if (String(Session.getEffectiveUser().getEmail() || '').toLowerCase() !== mailbox) throw triageErr_('wrong_mailbox', 'Mailbox changed during the operation.');
        triageMutate_(item);
        var reread = triageGetMessage_(item.messageId);
        out.after = triageSorted_(reread ? reread.labelIds : []);
        var delta = triageDelta_(item, item.before, out.after);
        if (delta.a.length || delta.r.length) {
          rec.items[item.messageId] = { a: delta.a, r: delta.r, h: String((reread && reread.historyId) || '') };
          try {
            triageWriteRecord_(opKey, rec);
          } catch (we) {
            // Without the record this change could not be undone or protected from a retry: stop here.
            stopped = 'The operation record could not be saved, so nothing further was changed.';
            out.outcome = 'applied_unrecorded';
            out.error = '[' + triageErrorKind_(we) + '] ' + triageClean_(String((we && we.message) || we), 200);
            return out;
          }
        }
        out.changed = { added: delta.a, removed: delta.r };
        out.outcome = reread && triageReached_(item, out.after) ? 'applied' : 'failed_verify';
      } catch (e) {
        out.outcome = 'failed';
        out.error = '[' + triageErrorKind_(e) + '] ' + triageClean_(String((e && e.message) || e), 200);
      }
      return out;
    });
    var receipt = {
      v: 1,
      kind: 'receipt',
      operationId: r.operationId,
      mailbox: mailbox,
      digest: digest,
      rule: plan.rule,
      dryRun: dryRun,
      at: new Date().toISOString(),
      approval: approval && approval.status === 'approved' ? { approverId: approval.approverId, replyId: approval.replyId, cardMessageId: approval.cardMessageId, approvedAt: approval.approvedAt } : null,
      items: items,
    };
    console.log('gmail-triage apply ' + r.operationId + (dryRun ? ' (dry run)' : '') + ': ' + items.map(function (i) { return i.messageId + '=' + i.outcome; }).join(' '));
    return { receipt: receipt, receiptSig: dryRun ? null : triageSign_(receipt), mode: mode, dryRun: dryRun, approvalStatus: approval ? approval.status : 'not_required' };
  });
}

// ---- undo ------------------------------------------------------------------------

/**
 * Reverses what an operation changed, from this script's own record of it, so
 * a lost response or a retried apply cannot lose the ability to undo. Each
 * message is put back only if nothing touched it since the change (same
 * historyId), and only the labels that operation flipped are flipped back,
 * under the same protections as a forward change.
 */
function triageUndo_(r) {
  var mode = triageMode_();
  if (mode === 'off') throw triageErr_('disabled', 'Triage is switched off (emergency stop). Nothing was changed.');
  var dryRun = r.dryRun !== false || mode !== 'live';
  if (typeof r.operationId !== 'string' || !TRIAGE_OP_SHAPE.test(r.operationId)) throw triageErr_('bad_request', 'operationId must be 8-64 letters, digits, - or _');
  var mailbox = triageAssertMailbox_(r.expectedMailbox);
  var policy = triagePolicy_();
  var opKey = 'GMAIL_TRIAGE_OP_' + r.operationId;

  return triageLocked_(function () {
    var lockedMode = triageMode_();
    if (lockedMode === 'off') throw triageErr_('disabled', 'Triage is switched off (emergency stop). Nothing was changed.');
    if (lockedMode !== 'live') dryRun = true;
    var rec = triageReadRecord_(opKey);
    if (!rec || rec.kind !== 'apply') throw triageErr_('not_found', 'No record of operation ' + r.operationId + ' (never applied, or older than 35 days).');
    if (Date.now() - Date.parse(rec.at) > policy.undoDays * TRIAGE_DAY_MS) throw triageErr_('refused', 'This operation is older than ' + policy.undoDays + ' days and can no longer be undone safely.');
    var idx = triageLabelIndex_();
    var anyUndone = false;
    var items = Object.keys(rec.items || {}).map(function (id) {
      var d = rec.items[id];
      var out = { messageId: id, changed: { added: d.a, removed: d.r } };
      if (d.u) {
        out.outcome = 'already_undone';
        return out;
      }
      try {
        var msg = triageGetMessage_(id);
        if (!msg) {
          out.outcome = 'not_found';
          return out;
        }
        var cur = triageSorted_(msg.labelIds);
        out.before = cur;
        if (String(msg.historyId || '') !== d.h) {
          out.outcome = 'skipped_changed';
          out.reason = 'The message changed after the operation, most likely by a person. Left alone.';
          return out;
        }
        var add = d.r.slice();
        var remove = d.a.slice();
        if (triageHas_(add, 'TRASH')) {
          out.outcome = 'needs_approval';
          out.reason = 'Undoing this would move the message back to Trash, which needs an approved trash batch.';
          return out;
        }
        if (triageHas_(cur, 'DRAFT')) {
          out.outcome = 'refused';
          out.reason = 'This is a draft. Triage never changes drafts.';
          return out;
        }
        if (triageHas_(cur, 'STARRED') && triageHas_(remove, 'INBOX')) {
          out.outcome = 'refused';
          out.reason = 'The message is starred; triage never takes a starred message out of the Inbox.';
          return out;
        }
        var drafty = remove.filter(function (l) { return triageIsDraftRelated_(idx.byId[l]); });
        if (drafty.length) {
          out.outcome = 'refused';
          out.reason = 'Undo would remove a draft-related label.';
          return out;
        }
        if (dryRun) {
          out.outcome = 'would_undo';
          return out;
        }
        if (triageMode_() !== 'live') {
          out.outcome = 'not_attempted';
          out.reason = 'Triage left live mode during the undo.';
          return out;
        }
        if (triageHas_(remove, 'TRASH')) {
          Gmail.Users.Messages.untrash('me', id);
          // Save the first step, so a failure in the second one can be retried instead of reading as a person's change.
          var mid = triageGetMessage_(id);
          d.a = d.a.filter(function (l) { return l !== 'TRASH'; });
          d.h = String((mid && mid.historyId) || '');
          triageWriteRecord_(opKey, rec);
          remove = remove.filter(function (l) { return l !== 'TRASH'; });
        }
        if (add.length || remove.length) Gmail.Users.Messages.modify({ addLabelIds: add, removeLabelIds: remove }, 'me', id);
        var reread = triageGetMessage_(id);
        out.after = triageSorted_(reread ? reread.labelIds : []);
        var ok = d.r.every(function (l) { return triageHas_(out.after, l); }) && d.a.every(function (l) { return !triageHas_(out.after, l); });
        out.outcome = ok ? 'undone' : 'failed_verify';
        if (ok) {
          d.u = true;
          anyUndone = true;
          triageWriteRecord_(opKey, rec);
        }
      } catch (e) {
        out.outcome = 'failed';
        out.error = '[' + triageErrorKind_(e) + '] ' + triageClean_(String((e && e.message) || e), 200);
      }
      return out;
    });
    if (!dryRun && (anyUndone || items.some(function (i) { return i.outcome === 'already_undone'; }))) {
      // The undone plan cannot be applied again under its old approval.
      rec.undone = true;
      triageWriteRecord_(opKey, rec);
    }
    var undo = { v: 1, kind: 'undo', undoOf: r.operationId, mailbox: mailbox, dryRun: dryRun, at: new Date().toISOString(), items: items };
    console.log('gmail-triage undo of ' + r.operationId + (dryRun ? ' (dry run)' : '') + ': ' + items.map(function (i) { return i.messageId + '=' + i.outcome; }).join(' '));
    return { undo: undo, undoSig: dryRun ? null : triageSign_(undo), mode: mode, dryRun: dryRun };
  });
}
