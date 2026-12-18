# Apps Script API (wire protocol)

The lightweight Apps Script deployment (`apps-script/`) exposes one endpoint. Both the Node `AppsScriptProvider` and any plain HTTP client use it.

```
POST <web app /exec URL>
Content-Type: text/plain;charset=utf-8
{"token": "<shared token>", "action": "<name>", ...params}
```

Response body is always JSON: `{"ok": true, "result": ...}` or `{"ok": false, "error": "..."}`. Follow the 302 redirect Apps Script issues.

`GET` on the same URL needs no token and deliberately returns only `{"ok":true,"result":{"name":"gmail-send"}}`. It used to report the mailbox address and whether sending was armed, which handed anyone who found the URL both a target and a reason to attack it.

## Tokens and capabilities

Every token is minted with a fixed set of capabilities. A request must satisfy **both** the token's own capabilities and the deployment's global switches, so a token issued for drafting cannot send even if sending is later enabled for everyone.

| Capability | Actions it permits |
|---|---|
| `read` | profile, listThreads, getThread, getMessage, listSignatures, listDrafts, getDraft, getDraftRaw, diagnoseDraft |
| `draft` | createDraft, updateDraft, deleteDraft, draftReply, draftNew, draftForward, redraft |
| `send` | sendDraft (also needs the global send switch) |
| `settings` | saveSignature (also needs the global settings switch) |

Mint and revoke from the Apps Script editor; there is no action that changes them over the wire.

| Function | What it does |
|---|---|
| `mintDraftOnlyToken()` | `read` + `draft`. The one to give a remote or unattended agent. |
| `mintReadOnlyToken()` | `read` only. |
| `listTokens()` | Labels, capabilities, creation dates, live or revoked. |
| `revokeTokenByLabel()` | Revokes one label; takes effect on the next request, no redeploy. |
| `rotateToken()` | New primary token. Other tokens are unaffected. |
| `purgeRevokedTokens()` | Forget revoked entries once the audit trail is no longer wanted. |

Tokens are stored as SHA-256 hashes, so the script properties contain nothing usable. Every token is shown once, at mint time, and that includes the primary one: `setup()` prints it when it creates it and never again. Use `rotateToken()` if it is lost, and note that re-running `setup()` will not resurrect a revoked token.

A refused capability names the capability required for the action without listing the token's other capabilities:

```
This token cannot sendDraft. That action needs the "send" capability.
```

`profile` reports the calling token's own view: `tokenLabel`, `capabilities`, `canSend`, `canWriteSettings` and `canEditHumanDrafts`, the last three already combining the capability with the global switch. It also returns `deploymentVersion`, which identifies the `Api` revision serving the configured `/exec` URL. The MCP server uses `canSend` to decide whether to advertise a send tool at all.

## Capability switches

Three things a stolen token should not be able to do are off by default and can only be turned on from the Apps Script editor, never over the wire. There is no action that changes them.

| Switch | Editor function | Default | Controls |
|---|---|---|---|
| `GMAIL_SEND_ALLOW_SEND` | `setAllowSend(true)` | off | the `sendDraft` action |
| `GMAIL_SEND_ALLOW_SETTINGS_WRITE` | `setAllowSettingsWrite(true)` | off | the `saveSignature` action, which changes every message the owner types by hand |
| `GMAIL_SEND_ALLOW_HUMAN_DRAFT_EDIT` | `enableHumanDraftEdit()` (Run button) or `setAllowHumanDraftEdit(true)` | off | `updateDraft` with `humanDraft: true`: editing a draft the owner wrote, or one gmail-send wrote that the owner has since edited in Gmail. Even when on, each edit needs `expectedSha256` equal to the digest of the draft's current source, and may not add any header (Bcc included) the draft does not already carry |
| `GMAIL_SEND_QUERY_SCOPE` | `setSearchScope('-in:spam -in:trash newer_than:180d')` | empty | Gmail search terms combined into every search, and also checked on reads by thread or message id. `-in:spam`, `-in:trash` and `newer_than:` are enforced on an id read; other operators narrow searching only |

Two further limits apply regardless of any switch. `deleteDraft` refuses any draft this API did not create, because Gmail's deletion bypasses Trash and cannot be undone. And `createDraft` / `updateDraft` refuse a raw message containing any header outside the set the renderer produces, so holding the token does not confer arbitrary control over a draft's headers. `restoreSignature()` in the editor puts back the signature that the last `saveSignature` replaced.

Dates travel as ISO 8601 strings. Addresses are `{name?, email}`. A `Message` is `{id, threadId, from, to[], cc[], bcc[], replyTo?, subject, date, messageId?, inReplyTo?, references?, html?, text?, snippet?, labelIds?, attachments?}`.

## High-level actions (render inside the script)

| action | params | result |
|---|---|---|
| `draftReply` | `threadId` or `messageId`, `body` or `bodyBlocks`, `replyAll?`, `to?`, `cc?`, `addCc?`, `signatureId?` | `{draftId, threadId, mode, subject, from, to, cc, bcc, inReplyTo, text, htmlLength}` |
| `draftNew` | `to`, `subject`, `body` or `bodyBlocks`, `cc?`, `signatureId?` | same |
| `draftForward` | `messageId`, `to`, `body?` or `bodyBlocks?`, `cc?`, `includeAttachments?`, `signatureId?` | same |
| `redraft` | `draftId`, `body?` or `bodyBlocks?`, `subject?`, `to?`, `cc?`, `replyAll?`, `signatureId?` | same (re-renders a draft this API created) |

No action accepts `bcc` or `addBcc`, and `Bcc` is refused in a raw message. See the security notes in `apps-script/README.md`.

`body` is typed plain text (greeting, paragraphs separated by blank lines, closing; no signature, no name). `bodyBlocks` is an array of paragraphs with text runs or bulleted/numbered lists, as shown in the [README example](../README.md). Use one body field. The script escapes text, checks structure and size, and restricts links to safe http, https, and bare mailto addresses. `signatureId` is a sendAs email, display name, or `"none"`; omitted means the default Gmail signature. Recipient params accept a string (`"Name <a@b.com>, c@d.com"`) or an array of strings.

## Low-level actions (mirror the Node `MailProvider`)

| action | params | result |
|---|---|---|
| `profile` | | `{email, name?, sendAs:[{email,name?,isDefault,replyTo?}], timeZone, tokenLabel, capabilities, canSend, canWriteSettings, deploymentVersion}` |
| `listThreads` | `query?` (Gmail search), `max?` | `[{id, subject, snippet, lastDate, messageCount, participants[], labelIds}]` |
| `getThread` | `threadId` | `{id, messages: Message[]}` |
| `getMessage` | `messageId` | `Message` |
| `listSignatures` | | `[{id, name, html, sendAsEmail, displayName?, isDefault, source:"gmail"}]` |
| `saveSignature` | `sendAsEmail?`, `html` | the saved signature. Gated; refuses an empty value; stashes the previous one |
| `listDrafts` | `threadId?`, `includeUnowned?` | `[{id, threadId?, messageId, message, updatedAt, origin, humanEdited, meta?}]`. All pages of the mailbox's drafts are searched. Without `includeUnowned` only drafts gmail-send created and nobody has edited since. `includeUnowned` adds the owner's drafts, and only together with `threadId` |
| `getDraft` | `draftId` (draft id or the draft's message id), `includeUnowned?` | one draft. The owner's draft without `includeUnowned` is `[restricted]` |
| `getDraftRaw` | `draftId`, `includeUnowned?` | `{id, messageId, threadId, rawB64, sha256, size, origin, humanEdited}`: the exact source Gmail holds, base64url, and its SHA-256 |
| `diagnoseDraft` | `draftId` | `{gmail:{found, kind?, error?, id?, messageId?, threadId?}, ownershipRecord, propertyStore:{draftRecords, approxBytes, limitBytes}}` |
| `createDraft` | `raw` (RFC 822 source), `threadId?` | the created draft. Headers outside the renderer's own set are refused |
| `updateDraft` | `draftId`, `raw` or `rawB64`, `threadId?`, `expectedMessageId?`, `humanDraft?`, `expectedSha256?` | the updated draft, same header restriction. Ordinary updates only for drafts gmail-send created and nobody edited since; `expectedMessageId` turns a concurrent save into `[conflict]`. `humanDraft: true` edits the owner's draft: needs the switch above and `expectedSha256` from `getDraftRaw`; `rawB64` carries bytes that are not UTF-8 text (kept attachments) |
| `deleteDraft` | `draftId` | `{deleted}`. Only drafts this API created and nobody has edited since; never an owner's draft, even after an edit through this API |
| `sendDraft` | `draftId` | the sent `Message`. Gated |

## Errors

Draft errors start with a code so a caller can act on it without parsing prose:

- `[not_found]`: Gmail does not know this draft id or message id. It was sent or deleted, or Gmail gave it a new id after an edit; `listDrafts` by thread finds the current one.
- `[restricted]`: the draft exists but is the owner's (written in Gmail, or edited there after gmail-send created it). Read it with `includeUnowned`; edit it only through `humanDraft`.
- `[conflict]`: the draft changed after the caller read it. Nothing was overwritten.
- `[disabled]`: editing the owner's drafts is switched off on this deployment.
- `[permission]`: Gmail refused the call (scope or account).
- `[gmail_error]`: anything else from Gmail, passed through.

Other errors:


- `Unauthorized`: `doPost` received the request, but the token is missing, wrong, revoked, not a string, or absent from this Apps Script project's registry. The JSON response confirms application-level authentication ran. Token registration and revocation take effect through Script Properties without a deployment.
- `Unknown action`: the name is not one of the actions above. Inherited property names such as `constructor` land here too.
- `Bad request`: the body was not a JSON object.
- `Sending is disabled on this deployment...`: run `setAllowSend(true)` in the editor.
- `Writing Gmail settings is disabled on this deployment...`: run `setAllowSettingsWrite(true)` in the editor.
- `[restricted] Refusing to delete draft X: gmail-send did not create it...`
- `Header not permitted in a raw draft: x-whatever`
- `<name> is not defined`, including `CAPABILITIES is not defined`: the Apps Script project probably contains files from different revisions, or the `/exec` deployment still serves an older revision. Replace all five code files from one checkout and deploy a new version.
- Any Gmail error text from Apps Script is passed through in `error` and also written to the script's logs.
