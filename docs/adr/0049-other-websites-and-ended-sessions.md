# ADR-0049: Other websites are refused, and a stream's session is checked again

Status: Accepted.

Amends ADR-0022 and ADR-0035.

## Context

An `IdentityResolver` usually reads a session cookie (ADR-0035). Two things
about cookies were left to the app, and nothing said so:

- A browser sends the cookie with a request another website makes, subject to
  its `SameSite`, and CORS stops neither a `POST` that needs no preflight nor a
  WebSocket. Another site, or a hostile subdomain, could push as its visitor,
  and open a poke stream and read the rows on it.
- A poke stream resolved its credentials once, when it opened. After a sign-out
  or a revocation it went on carrying the user's changes for as long as it
  stayed open.

## Decision

1. **The transport request's `Origin` decides.** `RequestOrigin.isAllowed`
   admits a request made from the host it is sent to, from an origin in
   `allowedOrigins`, or with no `Origin`. Browsers put one on every `POST` and
   WebSocket upgrade, so a request without it is a native client or a server,
   which no website can direct. `null` is refused. The host is compared, not
   the scheme, because a server behind a proxy that ends TLS doesn't know it.
2. **The check runs before the call is read.** `RpcTransport.sameOrigin` wraps
   an RPC protocol, and `Worker.routeSync` checks before it resolves the caller.
   An RPC call's own headers win over the request's and are the sender's choice,
   so they are never used for this. Shared pulls (ADR-0032) are exempt: they
   read no credential and answer everyone alike.
3. **Leaving it out is an explicit choice.** `RpcTransport.layerHandlers`
   requires an `OriginGuard`, which `sameOrigin` provides. A carrier with no
   need of the check provides `originUnchecked`.
4. **A stream resolves its credentials again.** The sync server does so before a
   streamed patch once `pokeIdentityTtl` has passed (default 30 seconds). A
   stream that no longer resolves to the reader gets contentless pokes.
5. **A room closes its sockets instead.** A hibernated room keeps no
   credentials, by design, so it cannot resolve them again. It closes a socket
   after `maxSocketAge` (default 15 minutes); the client dials again and is
   asked who it is. `disconnect()` on the room closes them all at once, for an
   app that revokes sessions.
6. **A room holds a bounded number of sockets** (`maxSockets`), as ADR-0046
   bounds everything else a caller can open.

## Consequences

- Breaking: an app that serves `SyncRpcs` wraps its protocols, and an app whose
  pages are on another host than its sync server names their origin.
- Without `disconnect()`, a revoked session's socket on Cloudflare sees changes
  for up to `maxSocketAge`. Its pulls and pushes are refused at once.
- A proxy that rewrites `Host` makes the server's own pages look foreign until
  `allowedOrigins` names them. They fail closed, with a 403.
