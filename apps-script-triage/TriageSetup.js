// ==========================================
// FILE: TriageSetup.gs
// Run these from the Apps Script editor. None is reachable over the web app,
// so switches, approvers and tokens can only be changed in person.
//
// Values that are not code (the Discord bot token, Catalina's Discord user
// id, the approvals channel) go in Project Settings > Script properties, so
// they never appear in the source. See docs/INBOX-TRIAGE.md.
// ==========================================

function triageCapabilities_() {
  return ['read', 'triage'];
}

/**
 * Run once. Pins the mailbox this deployment serves (the account you are signed
 * in as), makes the signing key, leaves triage in dry-run, and grants the
 * OAuth scopes when Google asks.
 */
function setupTriage() {
  var p = PropertiesService.getScriptProperties();
  var mailbox = String(Gmail.Users.getProfile('me').emailAddress || '').toLowerCase();
  var pinned = p.getProperty('GMAIL_TRIAGE_MAILBOX');
  if (pinned && pinned !== mailbox) throw new Error('This project is pinned to ' + pinned + ' but you are signed in as ' + mailbox + '. Nothing changed.');
  p.setProperty('GMAIL_TRIAGE_MAILBOX', mailbox);
  if (!p.getProperty('GMAIL_TRIAGE_MODE')) p.setProperty('GMAIL_TRIAGE_MODE', 'dry-run');
  triageSigningKey_();
  Logger.log('gmail-triage ' + GMAIL_TRIAGE_VERSION + ' is pinned to ' + mailbox + '. Mode: ' + triageMode_() + '.');
  Logger.log('Next: run mintTriageToken(), then deploy as a web app (Execute as: Me, Who has access: Anyone).');
}

/** Mint the token the OpenClaw box uses. It can read and triage; it cannot send, draft or change settings. */
function mintTriageToken() {
  var LABEL = 'openclaw-triage'; // <-- edit, then Run
  var tokens = triageLoadTokens_();
  for (var h in tokens) if (tokens[h].label === LABEL && !tokens[h].revoked) throw new Error('A live token is already labelled "' + LABEL + '". Revoke it first.');
  var secret = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  tokens[triageHashToken_(secret)] = { label: LABEL, caps: triageCapabilities_(), created: new Date().toISOString() };
  triageSaveTokens_(tokens);
  Logger.log('Minted "' + LABEL + '" [read, triage]. Copy it now, it is shown once:');
  Logger.log('  ' + secret);
}

/**
 * Register a token made on the box, so the token itself never passes through
 * this editor, a browser or chat. On the box:
 *   (umask 077; openssl rand -hex 32 | tr -d '[:space:]' > .triage-token)
 *   sha256sum .triage-token
 * (see docs/INBOX-TRIAGE.md). Put the 64-hex SHA-256 of
 * the token in Script property GMAIL_TRIAGE_PENDING_TOKEN_HASH, then Run this.
 * The hash is not a secret: it cannot be turned back into the token.
 */
function registerTriageTokenHash() {
  var LABEL = 'openclaw-triage'; // <-- edit, then Run
  var p = PropertiesService.getScriptProperties();
  var hash = String(p.getProperty('GMAIL_TRIAGE_PENDING_TOKEN_HASH') || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Set Script property GMAIL_TRIAGE_PENDING_TOKEN_HASH to the 64-hex SHA-256 of the token first. Nothing changed.');
  var tokens = triageLoadTokens_();
  for (var h in tokens) if (tokens[h].label === LABEL && !tokens[h].revoked) throw new Error('A live token is already labelled "' + LABEL + '". Revoke it first. Nothing changed.');
  if (Object.prototype.hasOwnProperty.call(tokens, hash)) throw new Error('That token was registered before (it may be revoked). Make a new one. Nothing changed.');
  tokens[hash] = { label: LABEL, caps: triageCapabilities_(), created: new Date().toISOString(), madeOn: 'box' };
  triageSaveTokens_(tokens);
  p.deleteProperty('GMAIL_TRIAGE_PENDING_TOKEN_HASH');
  Logger.log('Registered "' + LABEL + '" [read, triage] from its hash ' + hash.slice(0, 12) + '... The token itself never left the box.');
}

/** Mint a token that can only list labels and search. */
function mintTriageReadOnlyToken() {
  var LABEL = 'triage-read-only'; // <-- edit, then Run
  var tokens = triageLoadTokens_();
  var secret = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  tokens[triageHashToken_(secret)] = { label: LABEL, caps: ['read'], created: new Date().toISOString() };
  triageSaveTokens_(tokens);
  Logger.log('Minted "' + LABEL + '" [read]. Copy it now, it is shown once:');
  Logger.log('  ' + secret);
}

function revokeTriageToken() {
  var LABEL = 'openclaw-triage'; // <-- edit, then Run
  var tokens = triageLoadTokens_();
  var found = 0;
  for (var h in tokens) {
    if (tokens[h].label === LABEL && !tokens[h].revoked) {
      tokens[h].revoked = true;
      tokens[h].revokedAt = new Date().toISOString();
      found++;
    }
  }
  if (!found) throw new Error('No live token labelled "' + LABEL + '".');
  triageSaveTokens_(tokens);
  Logger.log('Revoked "' + LABEL + '". Refused from the next request.');
}

// ---- switches ----------------------------------------------------------------

function setTriageMode_(mode) {
  if (mode !== 'off' && mode !== 'dry-run' && mode !== 'live') throw new Error('Mode must be off, dry-run or live');
  var p = PropertiesService.getScriptProperties();
  p.setProperty('GMAIL_TRIAGE_MODE', mode);
  // The 14-day evaluation starts the first time changes are allowed.
  if (mode === 'live' && !p.getProperty('GMAIL_TRIAGE_EVALUATION_START')) p.setProperty('GMAIL_TRIAGE_EVALUATION_START', new Date().toISOString());
  Logger.log('Triage mode is now ' + mode + '.');
}

/** EMERGENCY STOP. Refuses every change (apply and undo) from the next request. Reads keep working. */
function triageEmergencyOff() {
  setTriageMode_('off');
}

/** Previews and dry runs only; nothing in Gmail changes. This is the default. */
function triageDryRunOnly() {
  setTriageMode_('dry-run');
}

/** Allow changes. The box must also have GMAIL_SEND_TRIAGE_WRITE=1. Trash still needs an approval per batch. */
function triageEnableLive() {
  setTriageMode_('live');
}

/** Print the current switches, policy and approval setup. Changes nothing. */
function showTriageSettings() {
  Logger.log(JSON.stringify(triageStatus_(), null, 2));
  var tokens = triageLoadTokens_();
  Object.keys(tokens).forEach(function (h) {
    var t = tokens[h];
    Logger.log(t.label + ' [' + t.caps.join(', ') + '] ' + (t.revoked ? 'REVOKED' : 'live') + ' since ' + t.created);
  });
}
