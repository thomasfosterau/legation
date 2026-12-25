# ADR-0045: A client id belongs to the first user who pushes with it

Date: 2026-12-23
Status: Accepted. Extends the mutation-id ledger of [ADR-0008](0008-mutation-log-rebase-with-cvr-patches.md) and the identity boundary (CONTEXT.md, "Identity boundary").

## Context

The ledger that makes a push idempotent is keyed by (client group, client id). The client chooses both and neither is secret. Anyone who learned them could push under them as themselves: the ledger moved on, and the owner's next writes, whose ids it now covered, were skipped as replays and lost without an error.

One client group holds several users in turn. `client.reset` switches the signed-in user inside a group, and the engine then derives a client id per identity (`<clientId>#<fingerprint>`). So a group cannot belong to one user, but a client id can.

## Decision

1. **The ledger row has an `owner`**: the principal of the first signed-in push that commits a mutation under that client id. A replay, a gap or a failed push claims nothing. A push that names a client id owned by someone else, or by someone when the request is anonymous, is refused whole as `Forbidden` before anything of it is stored.
2. **The principal comes from the server.** `IdentityResolver.principal(identity)` gives the user's id, and `SyncContext.principal` carries it to the backend. A string or number identity is its own principal. An identity object without `principal` is not bound, and the server warns once: comparing whole objects would lock a user out when their role changes.
3. **An anonymous push claims nothing**, and a client id the engine derived for `Identity.anonymous` is never bound. A sign-in pushes the writes left from before it under that id, and it is in use again after the sign-out.
4. **Existing rows have no owner** and go to the first signed-in user who pushes under them.
5. **It is a backend rule** (`BackendContract` rule 19), checked by the `Backend.transaction` combinator through a store's `bind` step, which records and returns the owner in one atomic step. The combinator asks for the owner before the push and records it with the first commit.
6. **The ledger is reported by owner.** `lastMutationIds`, `rejections` and `ledger` give a request the clients its principal owns and those no one does, in a pull and a push alike. Another user who names the group learns none of its client ids, watermarks or refusal reasons.

## Consequences

- A client that several people use must be given an `identity`. One that isn't pushes under one client id, and the second person's pushes are refused.
- `SqlBackend`'s ledger table gains a nullable `owner` column, added by `ledgerMigrations` step 4.
- Client ids derived for `Identity.anonymous`, and those only ever pushed anonymously, stay open to anyone who knows them, as an anonymous user cannot be told from another.
- A client id no one owns stays open: anyone who knows the group sees its ledger, and a signed-in user who pushes the next mutation under it takes it. Group ids are random by default, and an app that names its own must keep them unguessable. Only a secret per client would close this, at the cost of a protocol change.

## Alternatives

- **Bind the client group.** Simpler, but `client.reset` could no longer switch users, and a returning user could not send the writes they left unsent.
- **Key the ledger by principal.** A sign-in would start a new sequence for writes made before it, so a write pushed just before the sign-in could apply twice.
- **Signed client ids.** Needs a round trip before the first offline write.
