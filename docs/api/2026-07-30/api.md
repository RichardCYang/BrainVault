# API

Most API routes use the `HttpOnly`, `SameSite=Strict` `brainvault_session` cookie. The cookie is `Secure` for configured HTTPS deployments, and compatibility bearer sessions default to disabled in production. Password, direct-passkey, and MFA completion never return the JWT in JSON, and the built-in browser client never stores it in `localStorage`. Accounts with MFA enabled receive a temporary opaque MFA session during password login and receive the normal authentication cookie only after completing a TOTP or passkey challenge. A discoverable passkey can instead complete the separate username-less primary login ceremony directly from the sign-in screen.

For browser API calls using cookies, keep the `X-BrainVault-Session` response header from sign-in or the initial `GET /api/auth/me` in tab memory. Send it on subsequent authenticated requests and adopt the new value after successful credential rotation. The header alone cannot authenticate a request. On `401 SESSION_CHANGED`, clear the old view and pending actions. Never replay those actions under a different sign-in. Proxies must forward this header in both directions.

## Route overview

| Method | Route | Description |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Submit account creation; always returns the same accepted response for valid new or existing IDs |
| `POST` | `/api/auth/login` | Sign in; returns either a cookie-authenticated user response or a temporary MFA session |
| `POST` | `/api/auth/passkey/options` | Create username-less discoverable-passkey options and a browser-bound one-time challenge token |
| `POST` | `/api/auth/passkey/verify` | Verify the discoverable passkey and create the normal `HttpOnly` session cookie |
| `POST` | `/api/auth/logout` | Revoke the current session and clear its browser cookie |
| `POST` | `/api/auth/logout-all` | Revoke the account authentication generation after a recent sign-in |
| `GET` | `/api/auth/mfa/status` | Read configured TOTP and passkey methods |
| `POST` | `/api/auth/mfa/totp/setup` | Begin current-password-protected TOTP enrollment |
| `POST` | `/api/auth/mfa/totp/verify` | Confirm and enable a pending TOTP enrollment |
| `DELETE` | `/api/auth/mfa/totp` | Disable TOTP after current-password verification |
| `POST` | `/api/auth/mfa/passkeys/options` | Begin current-password-protected passkey registration |
| `POST` | `/api/auth/mfa/passkeys` | Verify and store a passkey credential |
| `PATCH` | `/api/auth/mfa/passkeys/:id` | Rename a registered passkey |
| `DELETE` | `/api/auth/mfa/passkeys/:id` | Remove a passkey after current-password verification |
| `POST` | `/api/auth/mfa/login/totp` | Complete a pending login with a TOTP code |
| `POST` | `/api/auth/mfa/login/passkey/options` | Create a passkey authentication challenge |
| `POST` | `/api/auth/mfa/login/passkey/verify` | Verify a passkey and complete login |
| `GET` | `/api/auth/me` | Read the current user |
| `GET` | `/api/auth/dependency-status` | Returns only `needsAttention` for package and Node.js checks. Any retained warning gives `true`, two successful clean checks give `false`, and other cases give `null`. |
| `GET` | `/api/auth/login-history?months=3` | Read the current user’s successful and failed login attempts, newest first; accepts 1–12 months |
| `PATCH` | `/api/auth/profile` | Update profile or preferences. Display name and profile image changes require a recent sign-in |
| `POST` | `/api/auth/session/extend` | Extend a browser session after a recent sign-in |
| `POST` | `/api/auth/password` | Change the password after verifying the current password |
| `GET` | `/api/pages` | List pages |
| `POST` | `/api/pages` | Create a page; clients can provide `mutationId` and reuse it only for an exact retry after an ambiguous outcome |
| `GET` | `/api/pages/:pageId` | Read a page and its block tree |
| `PATCH` | `/api/pages/:pageId` | Update page metadata |
| `DELETE` | `/api/pages/:pageId` | Archive or permanently delete a page |
| `GET` | `/api/pages/:pageId/shares` | List direct page `EDIT` grants; page owner or effective `ADMIN` only |
| `POST` | `/api/pages/:pageId/shares` | Add an existing user as a direct page editor; page owner only |
| `DELETE` | `/api/pages/:pageId/shares/:userId` | Remove a direct page editor and close sockets for the superseded grant generation; page owner or effective `ADMIN` only |
| `GET` | `/api/collections/:collectionId/shares` | List `READ`/`WRITE`/`ADMIN` grants for a custom collection; owner or collection `ADMIN` only |
| `POST` | `/api/collections/:collectionId/shares` | Add an existing account to a custom collection with `READ`, `WRITE`, or `ADMIN` |
| `PATCH` | `/api/collections/:collectionId/shares/:userId` | Change a collection grant using its current generation token |
| `DELETE` | `/api/collections/:collectionId/shares/:userId` | Remove a collection grant using its current generation token |
| `POST` | `/api/pages/:pageId/collaboration/session` | Issue a short-lived page-scoped WebSocket ticket and canonical snapshot; requires `{ "documentEpochProtocol": 2 }` |
| `PUT` | `/api/pages/:pageId/collaboration/snapshot` | Materialize the locked durable Yjs log into page/block tables; request content is not trusted |
| `WS` | `/api/collaboration/:pageId` | Authenticated binary Yjs updates plus JSON presence/control messages |
| `POST` | `/api/pages/:pageId/blocks` | Add a non-attachment block; exact ambiguous retries reuse `mutationId` |
| `POST` | `/api/bookmarks/preview` | Fetch bookmark OpenGraph metadata, or database-URL document `<title>`/favicon metadata when `mode: "database-url"` is requested, under a dedicated authenticated-user rate limit |
| `POST` | `/api/pages/:pageId/attachments` | Upload a screened file and create an attachment block; access, page state, request size, rate, and concurrency admission are checked before multipart bytes reach temporary storage; exact ambiguous retries reuse `mutationId` |
| `PATCH` | `/api/blocks/:blockId` | Update a block |
| `DELETE` | `/api/blocks/:blockId` | Delete a block and its descendants using an exact version snapshot and required mutation ID |
| `GET` | `/api/blocks/:blockId/attachment` | Download an attachment after current page-access verification, forced disposition, and active-content response hardening |
| `GET` | `/api/data/export` | Stream a complete ZIP backup under a per-user rate limit, including page and collection sharing grants bound to collaborator account ID and username |
| `POST` | `/api/data/import` | Validate a backup ZIP and restore content and still-valid grants |
| `POST` | `/api/pages/:pageId/blocks/reorder` | Move or reorder blocks |
| `GET` | `/api/pages/:pageId/render` | Render sanitized page HTML |
| `GET` | `/api/pages/:pageId/versions` | List owner-only page version history after a recent sign-in |
| `GET` | `/api/pages/:pageId/versions/:versionId` | Read one owner-only page version entry after a recent sign-in |
| `DELETE` | `/api/pages/:pageId/versions` | Reset owner-only page version history once using an idempotency key plus the exact viewed page/content/history versions |
| `GET` | `/api/search?q=...` | Search titles and block Markdown |

`GET /api/pages` uses stable keyset pagination and accepts up to 500 rows per request. The optional `compact=true` mode is intended for workspace-navigation scans: it preserves hierarchy, access, collaboration, tags, and cursor behavior while omitting repeated owner-profile data and per-page block/child counts. The default remains the full response for backward compatibility. The UI additionally sends `navigation=true`; this explicit opt-in skips tag enrichment because navigation never renders page tags, while tag filtering continues to apply. Omitting `navigation=true` preserves the existing compact response exactly.


## Interpreting responses

The global request limit returns HTTP 429 with a JSON error code of `GLOBAL_RATE_LIMITED` in `error.code`. Use the `Retry-After` header to schedule retries.

In default bookmark mode, count a 200 response as a successful fetch only when `warning` is absent, `preview.verified` is true and `preview.previewToken` is nonempty. Blocked destinations and other fetch failures can both return an unsigned fallback with the same `BOOKMARK_FETCH_FAILED` warning. The warning alone cannot distinguish the cause. The `database-url` mode returns only the title and favicon.

## Collection-sharing API

Collection sharing applies only to persisted custom collections; the virtual Default Collection has no shareable collection record. `GET`, `POST`, `PATCH`, and `DELETE` under `/api/collections/:collectionId/shares` all require an authenticated caller who can administer the collection (owner or effective `ADMIN`).

`POST /api/collections/:collectionId/shares` accepts an existing `username` and a `permission` of `READ`, `WRITE`, or `ADMIN`. The grant applies through `page_collection_memberships` to every current member page. If a document becomes effectively shared for the first time, BrainVault initializes a fresh Yjs collaboration lineage from its canonical SQL snapshot. A collection grant is authoritative over a direct page `EDIT` grant for the same user; a new `READ` collection grant therefore downgrades that user's effective member-page access to read-only while the collection grant exists.

`PATCH /api/collections/:collectionId/shares/:userId` and `DELETE /api/collections/:collectionId/shares/:userId` require `expectedGeneration`, the `generation` returned with the current grant. The server rotates the generation on permission changes and rejects stale actions with `409 COLLECTION_SHARE_GENERATION_CHANGED`. A `WRITE`/`ADMIN` to `READ` downgrade and a removal preserve recovery state and fence active collaboration writes before revoking write authority.

Removing collection access first deletes member-page direct grants created by the revoked administrator, then recalculates every member document's effective share set. An independent owner-created direct page grant can still become effective again. Collaboration history is torn down only for documents whose final effective share is gone, and only after the latest accepted Yjs updates are safely materialized.

See [Collection sharing](../../collaboration/2026-09-02/collection-sharing.md) for the UI entry point and detailed role/inheritance behavior.

## Page-creation retry integrity

`POST /api/pages` accepts an optional `mutationId` (1–64 ASCII letters, digits, `_`, or `-`). The server reserves the owner-scoped mutation receipt in the same transaction as the page, its initial block, tags, and creation-history entry. Retrying the exact same body with the same ID returns the original page. Reusing the ID with different content is rejected with `409 MUTATION_ID_REUSED`. If the original page was later permanently deleted, a replay is rejected rather than silently creating a replacement.

`DELETE /api/pages/:pageId?permanent=true` requires both the latest `expectedSnapshot` and a `mutationId` (1–64 ASCII letters, digits, `_`, or `-`). The deletion receipt is committed in the same transaction as the subtree deletion and intentionally survives the deleted page rows. If the database commit succeeds but the HTTP result is lost, retrying the same request with the same mutation ID returns success without repeating the deletion; reusing the mutation ID for a different request is rejected with `409 MUTATION_ID_REUSED`.

## Block and attachment creation retry integrity

`POST /api/pages/:pageId/blocks` and multipart `POST /api/pages/:pageId/attachments` accept an optional `mutationId` (1–64 ASCII letters, digits, `_`, or `-`). The server reserves `(actor_id, mutation_id)` in the same transaction before inserting a block; attachment requests reserve the receipt before moving the uploaded file to its durable path. An exact retry returns the original block without adding another history entry, advancing the page content version again, or storing another attachment file.

Archived pages are server-side read-only for direct page metadata/tag and block create/update/delete/reorder mutations. Restore the page first; the only page update accepted while archived is a restore-only `PATCH /api/pages/:pageId` with `isArchived: false`. Exact idempotent replays that do not perform a new write remain safe to acknowledge.

Attachment uploads resolve page access, collaboration mode, archive state, declared request size, per-account rate, and process-local concurrency before Multer opens a temporary file. The transaction repeats the authorization and page-state checks after intake so a concurrent ownership, sharing, or archive change fails closed before durable storage or block creation.

The request hash includes the page, block payload, and operation kind. For attachments it also includes the normalized filename, media type, byte size, placement, and SHA-256 digest of the uploaded bytes. Reusing a key with different data is rejected with `409 MUTATION_ID_REUSED`. If the original block was later deleted, replay fails closed with `409 BLOCK_CREATE_REPLAY_UNAVAILABLE` rather than creating a replacement. The browser retries an ambiguous response once and retains the same task key for a later manual retry; authentication changes clear the pending task.

Creation is also sibling-order safe. A requested `sortOrder` is kept when that coordinate is free; if another sibling already occupies it, the new block is appended without changing any existing sibling edit versions. The caller can then submit the complete sibling list to the reorder endpoint. This prevents concurrent creates from persisting duplicate positions when one or both follow-up reorders correctly fail as stale.

Partial block create/update/attachment requests may also send `basePageContentVersion`, the global page generation of the complete snapshot the browser actually rendered before starting the mutation. The server compares that base while holding the page row lock. It returns `pageContentVersionAuthoritative: true` and the new `pageContentVersion` only when the base was current (or an exact retry proves the committed mutation is the sole intervening generation). Otherwise it returns `pageContentVersionAuthoritative: false` and omits `pageContentVersion`. This prevents a one-block response from falsely certifying unseen changes to other blocks; legacy clients that do not send the base therefore fail conservatively instead of advancing a stale full-page freshness token. For `PATCH /api/blocks/:blockId`, changing `parentBlockId` or `sortOrder` requires a current `basePageContentVersion` and an unoccupied destination sibling coordinate; stale or colliding sparse hierarchy writes fail instead of overwriting newer layout state. Use the reorder endpoint when changing a complete sibling order. Creating a metadata-backed structured block, changing an existing block to one of those types (`TABLE`, `KANBAN`, `DATABASE`, `TREEVIEW`, `ACCORDION`, `TIMETABLE`, `GANTT`, `BOOKMARK`, or `AI_CHAT`), or explicitly replacing structured metadata requires an explicit `metadata` object containing the target type's complete canonical field (for example, `metadata.bookmark` for `BOOKMARK`). The submitted model must round-trip exactly through the server normalizer; nested empty or partial models such as `metadata: { bookmark: {} }` or `metadata: { bookmark: { items: [] } }` are rejected because normalization would silently synthesize omitted fields. On same-type updates, omit `metadata` to preserve the stored canonical payload, or send a complete canonical field to replace it. Under-specified creates, type-only conversions, and null, empty, or partial metadata replacements fail with `400 BLOCK_TYPE_METADATA_REQUIRED` before content preparation or any write, preventing submitted note text or existing structured content from being reinterpreted through an implicit default model. Exact create retries that already committed are resolved from their idempotency receipt before this validation.

## Block-deletion response-loss integrity

`DELETE /api/blocks/:blockId` requires a `mutationId` (1–64 ASCII letters, digits, `_`, or `-`) alongside the required exact version snapshot. The server stores `(actor_id, mutation_id)`, the normalized request hash, committed page content version, and deleted attachment IDs in the same transaction as the block deletion and version-history entry. The receipt deliberately has no foreign key to the deleted block, so it survives the operation it proves.

If the transaction commits but the HTTP response is lost, an exact retry is acknowledged with `204` without looking up or deleting the already-removed block again. Reusing the ID with a different block or request body is rejected with `409 MUTATION_ID_REUSED`, and malformed or incomplete receipts fail closed rather than repeating a destructive operation. Attachment-file cleanup is replay-safe and runs again after an acknowledged retry, which heals a process interruption between the database commit and filesystem cleanup. The browser keeps the original version snapshot and mutation ID, retries an ambiguous result once, and scopes pending work to the current authentication generation, account, page, block, and preserve/cascade mode.

## Page-version reset retry integrity

`DELETE /api/pages/:pageId/versions` requires `mutationId` (1–64 ASCII letters, digits, `_`, or `-`) plus `expectedVersion`, `expectedContentVersion`, and `expectedRevision` from the version-history list the owner reviewed. The server locks the owner and owned page, reserves `(owner_id, mutation_id)`, and first replays any completed matching receipt. For a newly reserved mutation it compares all three expected generations with the locked current state; a mismatch returns `409 PAGE_VERSION_RESET_CONFLICT` before any history row is deleted.

Only a matching fresh snapshot proceeds to delete the prior history, write the revision-1 baseline, and complete the receipt with `revision` and `deletedCount` in the same transaction. Exact retries return the stored result with `replayed: true` before the stale-state comparison, so a reset that committed but lost its HTTP response remains acknowledgeable and cannot delete history created afterward. Reusing the ID for another request is rejected with `409 MUTATION_ID_REUSED`. The browser keeps the viewed snapshot with the mutation task, retries ambiguous outcomes with the same body, and refreshes the history list after a stale-snapshot conflict before the owner can confirm another reset.

## Backup sharing integrity

Creating, comparing, deleting or restoring a snapshot requires a sign-in within the previous 15 minutes. The snapshot list returns metadata and workspace capacity to the active session.

Both `POST /api/data/import` and `POST /api/snapshots/:snapshotId/restore` require `X-Restore-Operation-Id`: 1–64 ASCII letters, digits, underscores, or hyphens. Generate an ID for each intentional restore and reuse it after any timeout, network failure, or unknown commit outcome. Completed receipts survive later workspace restores and are retained until account deletion. The same ID with a different source or uploaded archive SHA-256 returns `409 RESTORE_OPERATION_ID_REUSED`; a missing/invalid ID returns `400 RESTORE_OPERATION_ID_REQUIRED`. Successful replay returns original counts with the current account profile and does not modify workspace data. Login/session revocation still rejects a replay.

The server snapshots the workspace before multipart parsing or snapshot archive verification, then compares that fingerprint under the owner/page locks at replacement. A concurrent committed edit causes `409 DATA_RESTORE_CONFLICT`. Preserve the operation ID until the outcome is known. Normal writes still require the originating workspace generation; only a verified completed receipt can replay across a generation change.

ZIP imports and all snapshot restores require a matching live grant on the same page or collection for the same approved account ID, username and permission. Content can be restored after a collaborator leaves or loses access. Current grants missing from an explicit backup list are removed. Review sharing settings after restore to grant access again.

Exports with grants use v9. The `pageShares` and `collectionShares` shards include `shared_by_user_id` and `shared_by_username` for comparison. Restore keeps the issuer from the locked database row and assigns a fresh generation. Delegations require an unbroken chain of restored administrators to the owner in the same collection. Direct `EDIT` grants masked by collection `READ` before or after restore are excluded. Archived pages can retain valid existing grants.

Versions 1–8 remain readable. If a legacy section is absent, current grants on surviving targets undergo the same checks. An empty list removes all grants of that type. A username-only direct grant must match an existing locked grant or restoration stops.

The response reports restored page and collection totals in `counts.shares` and `counts.collectionShares`. The `counts.skippedShares` field counts excluded candidates. It excludes current grants that were absent from an explicit backup list.

## Collaboration materialization integrity

`PUT /api/pages/:pageId/collaboration/snapshot` accepts only the current `documentEpoch` and exact latest `updateId` as meaningful inputs. The update ID is a synchronization checkpoint, not a binding between the request body and the document contents. While holding the same page lock used by WebSocket writers, the server reads `page_yjs_updates` in update order, reconstructs the Yjs document, validates its title, blocks, hierarchy, JSON-safe metadata, and attachment tombstones, and writes only that server-derived state to `pages` and `blocks`.

For rollout compatibility, older tabs may still send `title`, `blocks`, or `deletedAttachmentIds`; those unknown fields are stripped and ignored. Migration `022_server_authoritative_collaboration_materialization.sql` marks pre-fix materialization checkpoints as provenance version `0`. A non-empty collaboration history must be rematerialized by the updated server before final-share removal, archive, permanent deletion, export, or workspace restore can proceed.

## OpenAPI

The complete OpenAPI 3.1 document is stored at [`docs/api/2026-07-30/openapi.yaml`](openapi.yaml). Runtime serving of the repository documentation is disabled by default. Setting `SERVE_INTERNAL_DOCS=true` enables `/docs`, but those routes still require an authenticated session.

## Health check

The health endpoint is available without authentication and returns only `{ "ok": true }`:

```bash
curl http://localhost:4000/health
```

## WebSocket details

The collaboration session response supplies the socket path and two required subprotocol values: `brainvault-yjs-v2` and a short-lived `brainvault-ticket.<token>` credential. Binary messages carry ordered Yjs updates; JSON messages carry readiness acknowledgements, presence, access changes, and canonical attachment notifications. See [Collaboration](../../collaboration/2026-07-29/collaboration.md) for the protocol and deployment requirements.
