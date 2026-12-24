# ADR-0048: What an app leaves unsaid is refused

Status: Accepted.

Amends ADR-0015, ADR-0025, ADR-0028, ADR-0030 and ADR-0032.

## Context

Reads were denied by default (ADR-0015), but several rules beside the auth
filter were not. When the app left one out, or the server could read only part
of the data a rule needed, the caller got more than the app meant:

- A policy built without `collections` let a client filter and sort by any
  column, so a caller could work out a hidden value one comparison at a time.
- A `SyncMiddleware` without `onRead` let a fallthrough read pass a rule written
  in `onPull`.
- `JsonApiBackend` sent any caller's write upstream with the server's
  credentials.
- `routeSync` answered shared pulls, and pushes from anonymous callers, for
  every deployment, whether or not it used them.
- A named set, or an `Exists` resolved to a list, dropped the values it could
  not represent. Under a `not`, a shorter list admits more rows.

## Decision

1. **A missing declaration means the least.** A policy without `collections`
   admits filters on `id` alone. A room fills them in from its `nodes`.
   `Authorization.filtersUnchecked` opens every field, by name. A client may
   never send an `Exists` or a named set, even then: either reaches past the
   collection it reads.
2. **`onPull` covers reads.** Without an `onRead`, a read's subsets go through
   `onPull` as a pull's would. `passthroughMiddleware` has no `onRead`, so a rule
   laid over it covers both.
3. **An upstream write is authorized or handed over in writing.**
   `JsonApiBackend` requires `authorizeWrite`: a rule over the caller, the write
   and the row's current value, or `upstreamAuthorizes`.
4. **A route that skips the caller's identity is opt-in**, at the router and the
   room both: `sharedPulls` (or a `sharedCache`) with the room's `shared`, and
   `anonymousWrites`.
5. **Part of a set is not a set.** A named set with a member it cannot read, a
   paged listing that ends short, or a next page that cannot be followed fails.
   A failed named set binds nothing, so it narrows (ADR-0015 rule 5). An
   `Exists` whose foreign values have no literal form stays a subquery.
6. **A row is served as it was authorized.** `JsonApiBackend` answers a request
   with the values that request evaluated, and a maintained view drops a window
   that missed a change instead of folding the next one into it.

## Consequences

- A server that relied on an unchecked policy now refuses its clients' filters
  with an error naming the missing `collections`.
- A paged upstream costs one request per page, up to 1,000. A collection too
  large for that needs a `limit` on its reads.
- A push over an atomic endpoint asks `authorizeWrite` about its remaining
  writes before each send, because a refused write changes the row a later one
  finds.
- The row is read just before the write, not with it. An upstream that must
  close that gap checks the write itself.
