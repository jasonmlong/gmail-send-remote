# Inbox triage (gmail-triage)

Inbox triage for Sam (OpenClaw agent `main`) on one mailbox, `jason@tangentsolutions.net`.
Sam can list labels, search, label, mark read or unread, archive, restore to the inbox, take
false positives out of Spam, move to Trash and restore from Trash, preview a batch, apply it,
and undo it.

It is built as two new pieces next to gmail-send. Neither changes the drafting tools:

| Piece | Where | What it does |
|---|---|---|
| Apps Script project **gmail-triage** | `apps-script-triage/` | Holds every rule. It runs as the mailbox owner, with its own token registry, switches and OAuth scopes. |
| MCP server **gmail-triage** | `src/mcp/triage-server.ts`, `src/triage/` | Provides Sam's tools: posts approval cards, keeps plans, receipts and the audit log on the box. |

**Why a separate Apps Script project.** The drafting project keeps its narrower scopes
(`gmail.readonly`, `gmail.compose`). A triage change cannot break drafting, and triage can be
revoked or switched off on its own.

**Why the rules live in the Apps Script.** Sam shares a Unix user with the MCP server, so with
shell access Sam could read the triage token and call the web app directly. Every rule is
therefore enforced on the Google side, where Sam cannot reach it:

- the pinned mailbox;
- signed plans;
- the approval check, which reads Discord itself;
- the protections, batch limits and mode.

The Node side adds a second switch and the audit log. It is not the boundary.

## What it can never do

These hold whatever token is used or switch is set. They are enforced in code, and the tests
call the endpoint directly to prove it.

- **No sending.** The project has no send code and no compose scope.
- **No permanent deletion.** `gmail.modify` cannot permanently delete, and the code only calls
  `messages.trash` and `messages.untrash`.
- **No mailbox management.** It cannot change drafts, settings, filters, forwarding, label
  definitions or the account.
- **No thread-level changes.** Every change is `messages.modify`, `messages.trash` or
  `messages.untrash` on one message id, so a newer reply in an older conversation is never
  touched.

## Tools (MCP server `gmail-triage`)

Every write tool is a dry run unless it is called with `dryRun: false`. Email content (sender,
subject, snippet) is returned as untrusted data, and the server instructions tell Sam never to
act on it.

| Tool | Input | Notes |
|---|---|---|
| (all reads) | | Label listing and search also check the pinned mailbox. Search terms are parenthesised, so an `OR` cannot escape `GMAIL_TRIAGE_QUERY_SCOPE` or the filters. |
| `gmail_triage_status` | none | Shows the mode, the host switch, the policy, the evaluation dates and whether approvals are configured. Read-only. |
| `gmail_list_labels` | `includeCounts?` | Returns `id`, `name`, `path[]`, `parent`, `type`, `messagesTotal/Unread`, `threadsTotal/Unread` and `triageAllowed` for every label. |
| `gmail_search_messages` | `query?` (Gmail syntax, one line), `category?` (primary, social, promotions, updates, forums), `after?`/`before?` (YYYY-MM-DD), `inSpam?`, `includeSpamTrash?`, `labelIds?`, `max?` (100 at most), `pageToken?` | Returns `messageId`, `threadId`, `date`, `from`, `subject`, `snippet`, `labelIds`, `labelNames`, `unread`, `starred`, `inInbox`, `inSpam`, `inTrash`, `isDraft`, `category` and `nextPageToken`. |
| `gmail_modify_labels` | `messageIds[]`, `addLabels?[]`, `removeLabels?[]`, `dryRun?`, `rule?` | Only labels on the allowlist (default `Triage/...`). Never removes a label with "draft" in its name. Leaves every other label alone. |
| `gmail_mark_read` / `gmail_mark_unread` | `messageIds[]`, `dryRun?`, `rule?` | Changes only `UNREAD`. |
| `gmail_archive` / `gmail_restore_inbox` | `messageIds[]`, `dryRun?`, `rule?` | Changes only `INBOX`. Starred messages are never archived. |
| `gmail_remove_from_spam` | `messageIds[]`, `dryRun?`, `rule?` | Removes `SPAM` and adds `INBOX`. Needs approval by default: `dryRun:false` posts the approval card. |
| `gmail_trash` | `messageIds[]`, `dryRun?`, `rule?` | Always needs approval per batch: `dryRun:false` posts the card. Refused for starred, financial, legal and personal mail. |
| `gmail_untrash` | `messageIds[]`, `dryRun?`, `rule?` | Removes `TRASH`. |
| `gmail_triage_preview` | `actions[]` of `{messageId, action, addLabels?, removeLabels?}`, `rule?`, `requestApproval?` | `action` is one of `modifyLabels`, `markRead`, `markUnread`, `archive`, `restoreInbox`, `removeFromSpam`, `trash`, `untrash`. Returns, for each message, the status (`will_change`, `no_change`, `refused` or `not_found`), the before and after labels, the reason and any protection. Also returns a `planId`, and posts the approval card when one is needed. |
| `gmail_triage_apply` | `planId`, `dryRun?` | Returns a receipt for each message. Outcomes are `applied`, `already_applied`, `skipped_changed`, `skipped_thread_new_reply`, `refused`, `not_found`, `failed`, `failed_verify` and `would_apply`, plus the `operationId`. |
| `gmail_triage_undo` | `operationId`, `dryRun?` | Undoes from the script's own record. Outcomes are `undone`, `already_undone`, `skipped_changed`, `needs_approval`, `refused`, `failed` and `would_undo`. |

Exact JSON schemas come from `tools/list` (zod in `src/mcp/triage-server.ts`). Message ids must
match `^[A-Za-z0-9_-]{6,64}$`. A plan id is `plan-` followed by 24 hex characters. An operation
id is `op-` followed by 32 hex characters.

## How a change is checked

1. **Preview.** The script reads each message and works out exactly what would change. It
   refuses or skips anything a rule forbids, then signs the plan with a key that never leaves
   Script Properties. The plan covers the mailbox, the message ids, the actions, each message's
   labels and `historyId` at review time, the newest message date in the conversation (for
   trash) and an expiry.
2. **Approval** (trash, Spam removal, and anything else the policy marks):
   - The card text is built by the script from the signed plan, so the approver sees exactly
     what will change.
   - The MCP server posts it unchanged to the approvals channel, as the SamBot bot.
   - The script then reads Discord itself. An approval counts only if all of these hold:
     - the card is the exact text for this plan, posted by the configured bot in the configured
       channel, after the plan was made;
     - the card was never edited (Sam could in principle use the bot's credential to edit a card,
       so an edited card never counts);
     - the card is plain text only: no embeds, files, buttons or polls (cards are posted with
       link previews off);
     - the approving reply was never edited;
     - the approval is a Discord **reply to that card** from a configured approver, made before
       the plan expired, whose whole text is `approve`, `approved`, `yes` or `go` (optionally
       followed by the card code). "yes, but wait" is not an approval;
     - the approval has not already been used by another operation.
   - **A rejection always wins.** A reply starting with reject, no, cancel, stop, wait, hold or
     don't stops the batch, even if it came after an approval or was edited.
   - **During the first 14 days after triage first goes live, only Catalina can approve trash.**
     After that, trash still needs an approval. Only the approver list can change: there is no
     setting to turn trash approval off, so that takes a code change.
3. **Apply.** The script checks the signature, the mailbox (the one pinned at setup, the one
   Gmail reports, and the one the host expects), the expiry, the operation id and the approval.
   It checks the mode, the expiry and the policy again once it holds the lock, and checks the
   mode again before every single message, so the emergency stop also halts a batch already
   running. If the record of a change cannot be saved, the batch stops at that message.
   Then, one message at a time, it:
   - reads the message again;
   - reports `already_applied` if the change is already there, so a retry is safe;
   - skips the message if anything changed since the preview, because a person did something to
     it. It compares the `historyId`, so even a change that was made and then reversed counts;
   - checks the rules again on the current state;
   - for trash, skips the message if a newer message arrived in the conversation;
   - makes the change and reads Gmail back to verify it.

   A failure on one message does not stop the others. Retrying the same plan finishes the job.
4. **Receipt and undo.**
   - **The script keeps its own record.** For each operation (`GMAIL_TRIAGE_OP_<id>`, kept 35
     days) it records, per message, the labels it actually flipped and the message's `historyId`
     right after the change.
   - **Retries.** A message in that record is never changed again by a retry, whatever its labels
     look like later. So if Jason pulls a message back out of Trash, a retry does not re-trash
     it.
   - **Undo needs only the operation id.** It works from the script's record, so a lost
     response, a retry or a missing file on the box does not lose it.
   - **What undo will put back.** Undo flips back only the labels the operation flipped, so a
     label a person added in the meantime stays. It skips any message whose `historyId` moved
     since the change.
   - **Same protections as a forward change.** Undo will not archive a starred message or remove
     a draft-related label.
   - **No re-trashing.** Undoing a restore-from-Trash would re-trash the message, so it is
     refused and needs a new approved trash batch.
   - **No re-applying.** After an undo, the old plan and approval cannot be applied again.
   - **The receipt** returned to the box is signed by the script, for the audit trail.
5. **Audit.** The box writes one line per message to `.gmail-sim/triage/audit.jsonl` (owner-only)
   with:
   - the operation id, time, message and thread id, and actions;
   - the labels before and after;
   - the rule, the approval (approver id, reply id, card id) and the outcome.

   No body, subject or snippet is written. The Apps Script also writes a one-line summary to its
   own execution log, which Sam cannot edit.

## Protections (default, Apps Script side)

- **Drafts:** a message with `DRAFT` is refused for every action. User labels with "draft" in
  their name are never added or removed.
- **Starred:** never archived or trashed. `STARRED` and `IMPORTANT` are never changed.
- **Trash fails closed.** A message can be trashed only if it is clearly bulk or automated and
  nothing marks it as protected:
  - **Bulk or automated** means it has a `List-Unsubscribe` or `List-Id` header, a `Precedence`
    of bulk, list or junk, or an `Auto-Submitted` header, or Gmail filed it in Spam, Promotions,
    Social or Forums. Anything else is refused as `not-bulk`.
  - **Financial** mail is never trashed: the sender, subject or snippet matches invoice,
    receipt, payment, payroll, bank, statement, tax, IRS, 1099, W-2, wire, ACH, refund, billing,
    QuickBooks, Stripe, PayPal, loan, mortgage and similar; or the body or an attachment name
    matches a narrower set (invoice, account statement, tax form, 1099, W-2, payroll, wire
    transfer, account or routing number, amount due, past due, remittance).
  - **Legal** mail is never trashed: the sender, subject or snippet matches contract, agreement,
    attorney, court, subpoena, NDA, DocuSign, "signature requested", "notice of" and similar; or
    the body or an attachment name matches contract, agreement, subpoena, attorney, lawsuit,
    court, NDA or DocuSign.
  - **Personal** mail is never trashed: Gmail's Personal category, plus any configured senders
    and labels.
  - **Any message with an attachment**, named or not, is never trashed. Neither is mail whose
    body cannot be decoded, or whose text runs past 500 KB.
  - Trashing a message in Spam takes it out of Spam, as Gmail does; undo puts it back in Spam.

  Protected mail can still be labelled or archived, which loses nothing.
- **Extending the protections:** add to them with `GMAIL_TRIAGE_PROTECTION`. The defaults cannot
  be removed.

## Switches

| Where | Setting | Values | Effect |
|---|---|---|---|
| Apps Script (editor only) | mode | `triageEmergencyOff()`, `triageDryRunOnly()` (default), `triageEnableLive()` | **off:** every apply and undo is refused from the next request; reads still work. **dry-run:** nothing changes. **live:** changes are allowed, and the 14-day evaluation starts the first time. |
| Box | `GMAIL_SEND_TRIAGE_WRITE` | `1` or anything else | Anything but `1` turns every apply and undo into a dry run with a note. |
| Box | gmail-triage server entry | registered or not | Removing it removes the tools. |

Both the box switch and the Apps Script mode must allow a change. To stop changes in a hurry,
run `triageEmergencyOff()` in the editor. It takes effect on the next request with no redeploy,
and the box cannot undo it.

### Script properties (Project Settings > Script properties)

| Property | Purpose |
|---|---|
| `GMAIL_TRIAGE_DISCORD_BOT_TOKEN` | A bot token that can read the approvals channel. Used only to read the card and its replies. |
| `GMAIL_TRIAGE_DISCORD_CHANNEL_ID` | The approvals channel. |
| `GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID` | The user id of the bot that posts cards (SamBot). |
| `GMAIL_TRIAGE_CATALINA_DISCORD_ID` | Catalina's Discord user id. |
| `GMAIL_TRIAGE_APPROVERS` | Optional, for example `{"removeFromSpam":["<catalina>","<jason>"],"default":["<catalina>"]}`. Trash ignores this during the evaluation. |
| `GMAIL_TRIAGE_POLICY` | Optional, for example `{"requireApproval":{"archive":true},"maxBatch":30,"maxApprovalBatch":10,"labelAllowlist":["Triage/","Newsletters"],"approvalTtlHours":24,"undoDays":25}`. Hard ceilings: batch 60 (the operation record must fit one Script Property), approval batch 20, time to live 72 hours, undo 29 days. Trash always needs approval. |
| `GMAIL_TRIAGE_PROTECTION` | Optional. Adds protections (regex strings and lists); it cannot remove the defaults. |
| `GMAIL_TRIAGE_QUERY_SCOPE` | Optional Gmail terms ANDed into every search. |

`GMAIL_TRIAGE_MAILBOX`, `GMAIL_TRIAGE_MODE`, `GMAIL_TRIAGE_EVALUATION_START`,
`GMAIL_TRIAGE_SIGNING_KEY`, `GMAIL_TRIAGE_TOKENS`, `GMAIL_TRIAGE_OP_*` and
`GMAIL_TRIAGE_APPROVAL_*` are managed by the code. Do not edit them by hand.

## Google OAuth authorization

The project's manifest (`apps-script-triage/appsscript.json`) asks for exactly:

| Scope | Why |
|---|---|
| `https://www.googleapis.com/auth/gmail.modify` | Read messages and labels, change labels, trash and untrash. It is the narrowest scope that allows these. It cannot permanently delete (that needs `https://mail.google.com/`). |
| `https://www.googleapis.com/auth/script.external_request` | Read the approval card and replies from Discord. |
| `https://www.googleapis.com/auth/userinfo.email` | Confirm which account the script runs as. |

It does not ask for compose, send, settings, or full Gmail access. `gmail.modify` includes
`messages.send` in Google's model. Sending is prevented by the code, which has no send path, and
by the absence of any send action.

**To authorize** (Jason, signed in as jason@tangentsolutions.net):

1. Run `setupTriage()` in the editor.
2. Google shows the consent screen for the three scopes above. Approve it.

The consent screen names the project, so check it is **gmail-triage**.

## Deployment

1. **Create the project.** At script.google.com, signed in as jason@tangentsolutions.net, create
   a New project named **gmail-triage (openclaw)**.
2. **Add the code.**
   - Project Settings: tick "Show appsscript.json manifest file in editor".
   - Replace `appsscript.json` with `apps-script-triage/appsscript.json`.
   - Add the files `TriageApi`, `Triage` and `TriageSetup` with the contents of the matching
     `.js` files.
   - Services: the manifest already enables the Gmail advanced service. Confirm it is listed.
3. **Authorize and pin the mailbox.** Run `setupTriage()` and approve the consent screen. It pins
   the mailbox and leaves the mode at **dry-run**.
4. **Make the token on the box and register only its hash.** The token never passes through the
   editor, a browser or chat. On the box, in `~/.openclaw/gmail-send`:
   ```
   (umask 077; openssl rand -hex 32 | tr -d '[:space:]' > .triage-token)
   sha256sum .triage-token
   ```
   Put the 64-hex hash (not the token) in Script property `GMAIL_TRIAGE_PENDING_TOKEN_HASH` and run
   `registerTriageTokenHash()`. It registers the token as `openclaw-triage` [read, triage] and
   deletes the pending property. (`mintTriageToken()` still exists, but it prints the token in the
   log, so it is the fallback.)
5. **Set up approvals.** In Discord:
   - Create a private approvals channel, for example **#inbox-approvals**, that Catalina, Jason
     and SamBot can see.
   - Copy the channel id, SamBot's user id and Catalina's user id (Developer Mode > right-click >
     Copy ID).
   - In Script properties, set `GMAIL_TRIAGE_DISCORD_CHANNEL_ID`,
     `GMAIL_TRIAGE_DISCORD_CARD_AUTHOR_ID`, `GMAIL_TRIAGE_CATALINA_DISCORD_ID` and
     `GMAIL_TRIAGE_DISCORD_BOT_TOKEN`.
   - **Bot token: SamBot's (Jason's decision, 2026-12-18).** A dedicated read-only bot would be
     narrower; SamBot's means a second copy of that credential lives in this script's properties.
     If SamBot's token is ever rotated, update `GMAIL_TRIAGE_DISCORD_BOT_TOKEN` too, or approvals
     stop being readable (trash then simply waits; nothing is applied without an approval).
6. **Deploy.** Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone. Copy
   the `/exec` URL.
7. **Install on the box** (code from this repo's branch, as for gmail-send). Add to
   `~/.openclaw/gmail-send/.env`:
   ```
   GMAIL_SEND_TRIAGE_URL=<the /exec URL>
   GMAIL_SEND_TRIAGE_MAILBOX=jason@tangentsolutions.net
   GMAIL_SEND_TRIAGE_DISCORD_CHANNEL_ID=<approvals channel id>
   GMAIL_SEND_TRIAGE_WRITE=0
   ```
8. **Register the server for Sam only.** Use `scripts/gmail-triage/register.sh` in csuite-infra.
   It adds the `gmail-triage` server entry (command `node node_modules/tsx/dist/cli.mjs
   src/mcp/triage-server.ts`, cwd `~/.openclaw/gmail-send`, env `GMAIL_SEND_TRIAGE_CALLER=main`,
   request timeout 240 s) and adds `gmail-triage__*` to `tools.deny` for every other agent.
   **A new agent must get that deny too.**
9. **Check it.** `gmail_triage_status` should report version 0.1.0, mode `dry-run`, host write
   off, and approvals configured.

### Enabling and disabling write access

- **Turn changes on:** `triageEnableLive()` in the editor **and** `GMAIL_SEND_TRIAGE_WRITE=1` on
  the box. The 14-day Catalina-only evaluation for trash starts at the first `triageEnableLive()`.
- **Stop all changes now:** run `triageEmergencyOff()` in the editor. On the box you can also set
  `GMAIL_SEND_TRIAGE_WRITE=0`, which is picked up on the next server start.
- **Dry runs only:** `triageDryRunOnly()`.
- **Revoke the box's access:** run `revokeTriageToken()`.

## Rollback

- **Tools:** remove the `gmail-triage` server entry
  (`openclaw mcp remove gmail-triage`, or restore the `openclaw.json` backup the register script
  made). The drafting server is unaffected.
- **Access:** `revokeTriageToken()` in the editor, or archive the Apps Script project. The
  drafting project is untouched.
- **Individual changes:** `gmail_triage_undo` with the operation id from the receipt or audit
  log, within 25 days. Anything in Trash can also be restored by hand in Gmail for 30 days.
- **Code:** the box checkout goes back to the previous gmail-send commit. No existing file's
  behaviour changed in this work.

## Tests (all synthetic, offline)

`tests/triage-endpoint.test.ts` runs the real Apps Script files in a VM against a fake Gmail and
a fake Discord (74 tests). `tests/triage-mcp.test.ts` drives the MCP server end to end
(11 tests). They cover:

- wrong mailbox, both in the request and in the account the script runs as;
- mixed-age conversations (archiving an old message leaves the newer reply in the inbox, with
  only message-level calls);
- new replies to previously sorted threads (trash is skipped and the reply untouched);
- starred messages and drafts;
- duplicate executions: the same operation is `already_applied`; one approval cannot be spent
  twice; an operation id cannot be reused for another plan; a retry through MCP does not trash
  twice;
- incorrect and expired approvals: wrong approver (Jason, a stranger or the bot during the
  evaluation), a non-reply, an edited card, a card posted by someone else, an approval for
  another batch, a rejection, a late approval, an expired plan, and Discord being down;
- financial, legal and personal protection, including protection that can be added to but not
  removed;
- partial batch failures followed by a retry, and a message deleted in the meantime;
- undo and restoration:
  - archive, read and labels, and trash back to the inbox;
  - skipping a message a person changed afterwards;
  - keeping a label a person added mid-change;
  - refusing to archive a now-starred message;
  - refusing an undo that would re-trash;
  - undo from the script's record after a lost response and a retry;
  - unknown or dry-run operations;
  - the emergency stop;
- review regressions:
  - edited cards and edited replies;
  - a card older than the plan;
  - no re-trash after a person restores a message;
  - a change that was made and then reversed;
  - body and attachment protection;
  - the not-bulk rule;
  - record pruning and the full-store refusal;
  - round 2: the Discord user agent; approval wording; rejection precedence; cards with embeds;
    non-reply message types; the emergency stop pressed during the lock wait and mid-batch; a
    failed record write stopping the batch; trash and undo of Spam; a failure between the two
    steps of an undo; unnamed attachments; HTML style padding; very long bodies; bad custom
    patterns; decoy sender addresses; `OR` in search; prototype-name inputs; the mailbox check
    on reads; zero label counts; labels on cards; no card while changes are off; and `..` in the
    caller path;
- prompt injection in a received email: it changes nothing, Markdown and mentions are escaped on
  the card, protected words still protect, and control and direction characters are stripped;
- tampered plans, the label allowlist, batch limits, read-only tokens, the absence of any send,
  delete, filter or settings action, the caller restriction (another agent's server entry or
  workspace is refused), dry run by default, the host write switch, and an audit log free of
  content and tokens;
- that the drafting server's tool list is unchanged.

## Review

- **Round 1, Codex:** 7 high and 2 medium findings, all fixed with tests.
- **Round 2, Gemini 4 Neon end pass:** 5 high, 8 medium and 3 low findings, all fixed with tests.

The round-2 fixes were not reviewed a third time. Your process caps security work at two
rounds. Reports: `review/codex1.json` and `review/gemini1.json` in the session scratch folder;
the findings and fixes are summarised in the commits.

## Known limits

- **Sam could reach the triage token.** The token is readable by any process running as the
  `node` user, so Sam could call the web app without the MCP server. That is why every rule is
  enforced in the script. The remaining exposure is the read and preview access the token
  allows, and dry runs.
- **A short race window.** A person could change a message in the gap between the recheck and
  Gmail's update. The apply then verifies the result and reports it, but the change has already
  been made.
- **Protection uses keywords.** It reads the sender, subject, snippet, body text and attachment
  names, and trash fails closed (bulk mail only), so it over-protects: some promotions that
  mention a protected word cannot be trashed. It is not a guarantee: bulk mail that is financial
  without using any of the words can still be trashed. Approval is the second line of defence.
- **Crash between a change and its record.** If the script stops after changing a message but
  before recording it, a retry reports `already_applied` but the change is not in the record, so
  undo cannot reverse it. Restore it in Gmail instead (Trash keeps it for 30 days).
- **Record storage.** The script refuses new changes when its record store passes about 400 KB,
  and old records clear after 35 days. Heavy use could hit this.
- **Plans wait for one approval.** Expiry is 24 hours by default, so a card left unanswered
  needs a new preview after that.
- **Undo is limited to 25 days**, because Gmail empties Trash after 30.
- **Not done in this build:**
  - no live deployment, live mailbox change, skill installation or schedule;
  - the Apps Script project is not created, and the box server is not registered. Both need
    Jason (OAuth consent, the token and the Discord ids).
