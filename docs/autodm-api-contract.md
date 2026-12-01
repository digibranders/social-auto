# Auto-DM product API: contract

For Brandbasket's Auto-DM screen. A customer's Instagram comments that match a keyword get a private DM (and, if wanted, a public reply). The customer manages **their own** rules only.
This file is the contract; `docs/product-api.md` links to it.

All calls are made by the product's **server** with its key, like every `/api/v1` route:

```
Authorization: Bearer <product key>
```

Every call names the customer's workspace by `externalId`. A customer can only ever see or change rules of that workspace: another product's workspace, or a rule id from another workspace, answers `404` (`WORKSPACE_NOT_FOUND` / `NOT_FOUND`), never the rule. Errors are `{error, code}` with the usual codes (`docs/product-api.md`).

## The rule

```json
{
  "id": "5b0c…uuid",
  "keyword": "LINK, PRICE",
  "message": "Thanks! Here is the link: https://…",
  "enabled": true,
  "requireFollow": false,
  "mediaId": "17900000000000001",
  "commentReply": "Sent you a DM!",
  "file": { "name": "Brochure.pdf", "bytes": 482113, "kind": "pdf" },
  "createdAt": "2026-12-01T10:00:00.000Z",
  "updatedAt": "2026-12-01T10:00:00.000Z"
}
```

`mediaId`, `commentReply` and `file` are left out when not set. Meaning:

- `keyword`: one or more comma-separated words or phrases (1–120 characters in all), matched case-insensitively as whole words in a comment.
- `message`: the DM text, 1–1000 characters. With a file, the file's name and address are added to the DM, so the words plus that line must still fit in 1000 characters (else `400 INVALID_REQUEST` with the number of characters to cut).
- `mediaId`: restricts the rule to one Instagram post (a value from `GET /api/v1/autodm/posts`); left out means every post. A post-specific rule wins over an every-post rule.
- `commentReply`: optional public reply under the comment, up to 300 characters.
- `requireFollow`: the commenter is first sent a button and gets `message` only if they follow the account.
- `file`: a PDF, JPG or PNG (up to 8 MB) whose public address goes in the DM. The address itself is never returned.

## Read

`GET /api/v1/autodm?externalId=…`

```json
{ "connected": true, "canSend": true, "rules": [ <rule>, … ] }
```

- `connected`: the workspace has an Instagram account connected.
- `canSend`: `true` only when connected **and** the account's token is allowed to message (Instagram messaging permission). When `connected` is true and `canSend` is false, show "reconnect Instagram to allow messages"; creating rules still works, they just will not send until it is true.
- Rules are newest last.

## Posts for the picker

`GET /api/v1/autodm/posts?externalId=…`

```json
{ "connected": true, "posts": [ { "id": "17900000000000001", "caption": "…", "timestamp": "2026-11-30T09:00:00+0000" } ] }
```

The 25 most recent posts. If Instagram is not connected: `{connected: false, posts: []}`. If the list cannot be loaded (expired token, Instagram down): still `200` with `{connected: true, posts: [], postsError: "<a plain sentence>"}`, so the screen can show the sentence and still let the customer pick "all posts".

## Create

`POST /api/v1/autodm` `{externalId, keyword, message, mediaId?, commentReply?, requireFollow?, enabled?}` → `{rule}`

Subscribes the Instagram account to comment/message webhooks (best effort). Needs a connected Instagram account: otherwise `409 CHANNEL_NOT_CONNECTED`. At most 25 rules per workspace (`409 OVER_LIMIT`). An archived workspace or ended plan answers `409 WORKSPACE_ARCHIVED` / `PLAN_ENDED`.

## Change

`PATCH /api/v1/autodm` `{externalId, id, keyword?, message?, mediaId?, commentReply?, requireFollow?, enabled?}` → `{rule}`

Anything left out stays. To clear the post restriction or the comment reply send `""` (or `null`). Same validation as create. Unknown or someone else's `id`: `404 NOT_FOUND`.

## Delete

`DELETE /api/v1/autodm?externalId=…&id=…` → `{ok: true}`. The rule's file goes with it. Unknown id: `404 NOT_FOUND`.

## File

`PUT /api/v1/autodm/file?externalId=…&id=<rule id>&name=Brochure.pdf` with the file's **raw bytes** as the body (no multipart) → `{rule}` (with `file`). Replaces the rule's earlier file. The kind is judged from the bytes, not from the name or content type: PDF, JPG or PNG only, up to 8 MB.
Errors: `400 INVALID_REQUEST` (not a PDF/JPG/PNG, empty body, DM would be too long), `413 REQUEST_TOO_LARGE`, `404 NOT_FOUND` (rule).

`DELETE /api/v1/autodm/file?externalId=…&id=<rule id>` → `{rule}` (without `file`).

## Validation errors

All input errors are `400 INVALID_REQUEST` with a plain sentence in `error` that can be shown to the customer ("Keyword is required", "DM message must be 1000 characters or less", …), except a bad or missing `externalId` (`400 INVALID_EXTERNAL_ID`). JSON bodies over 8 KB: `413 REQUEST_TOO_LARGE`.

## Not changed

The staff route `/api/autodm` (dashboard password) works exactly as before and sees the same rules.
