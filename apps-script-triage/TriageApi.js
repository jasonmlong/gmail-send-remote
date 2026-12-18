// ==========================================
// FILE: TriageApi.gs
// gmail-triage: inbox triage for one mailbox, as a separate Apps Script
// project from gmail-send's drafting project. Keeping it separate means the
// drafting deployment keeps its narrower scopes and cannot be broken by a
// triage change, and triage has its own tokens and switches.
//
// Protocol:  POST { token, action, ...params } -> { ok: true, result } | { ok: false, error }
// Errors carry a bracketed code: [disabled] [not_found] [refused] [approval]
// [conflict] [permission] [wrong_mailbox] [bad_request] [gmail_error].
//
// What this project can never do, whatever token or switch: send mail,
// delete mail permanently (gmail.modify cannot), touch drafts, change
// settings, filters, forwarding or labels themselves. Every request needs a
// token holding the "triage" capability for anything that changes mail.
// ==========================================

var GMAIL_TRIAGE_VERSION = '0.1.0';
var MAX_REQUEST_BYTES = 512 * 1024;

function doGet(e) {
  return triageJson_({ ok: true, result: { name: 'gmail-triage' } });
}

function doPost(e) {
  var body = (e && e.postData && e.postData.contents) || '{}';
  if (body.length > MAX_REQUEST_BYTES) return triageJson_({ ok: false, error: '[bad_request] Request too large' });
  var req;
  try {
    req = JSON.parse(body);
  } catch (parseError) {
    return triageJson_({ ok: false, error: '[bad_request] Bad request' });
  }
  if (!req || typeof req !== 'object') return triageJson_({ ok: false, error: '[bad_request] Bad request' });

  var auth = triageAuthenticate_(req.token);
  if (!auth) return triageJson_({ ok: false, error: 'Unauthorized' });
  if (typeof req.action !== 'string' || !Object.prototype.hasOwnProperty.call(TRIAGE_API, req.action)) {
    return triageJson_({ ok: false, error: '[bad_request] Unknown action' });
  }
  var entry = TRIAGE_API[req.action];
  if (auth.caps.indexOf(entry.cap) === -1) {
    return triageJson_({ ok: false, error: '[permission] This token cannot ' + req.action + '. That action needs the "' + entry.cap + '" capability.' });
  }
  try {
    return triageJson_({ ok: true, result: entry.fn(req, auth) });
  } catch (err) {
    var message = String((err && err.message) || err);
    if (!/^\[[a-z_]+\]/.test(message)) message = '[gmail_error] ' + message;
    console.error('gmail-triage ' + req.action + ' [' + auth.label + '] failed: ' + message);
    return triageJson_({ ok: false, error: message });
  }
}

var TRIAGE_API = {
  // ---- read ----
  status: { cap: 'read', fn: function (r, auth) { return triageStatus_(auth); } },
  listLabels: { cap: 'read', fn: function (r) { return triageListLabels_(r, r.includeCounts !== false); } },
  search: { cap: 'read', fn: function (r) { return triageSearch_(r); } },
  // ---- triage: preview never changes mail; apply and undo are mode-gated ----
  preview: { cap: 'triage', fn: function (r) { return triagePreview_(r); } },
  apply: { cap: 'triage', fn: function (r) { return triageApply_(r); } },
  undo: { cap: 'triage', fn: function (r) { return triageUndo_(r); } },
};

function triageJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---- tokens (hashed, as in gmail-send) -----------------------------------------

function triageHashToken_(token) {
  return triageHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8));
}

function triageHex_(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += ('0' + (bytes[i] & 0xff).toString(16)).slice(-2);
  return out;
}

function triageLoadTokens_() {
  var raw = PropertiesService.getScriptProperties().getProperty('GMAIL_TRIAGE_TOKENS');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

function triageSaveTokens_(map) {
  PropertiesService.getScriptProperties().setProperty('GMAIL_TRIAGE_TOKENS', JSON.stringify(map));
}

var TRIAGE_TOKEN_SHAPE = /^[0-9a-f]{64}$/;

function triageAuthenticate_(token) {
  if (typeof token !== 'string' || !TRIAGE_TOKEN_SHAPE.test(token)) return null;
  var rec = triageLoadTokens_()[triageHashToken_(token)];
  if (!rec || rec.revoked) return null;
  if (!Array.isArray(rec.caps) || !rec.caps.length) return null;
  return rec;
}
