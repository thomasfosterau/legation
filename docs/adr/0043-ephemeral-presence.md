# ADR-0043: Ephemeral presence over fan-out topics

Date: 2026-12-22
Status: Accepted (2026-12-22, issue #952). Amends [ADR-0023](0023-topic-derived-fanout.md) (a second, payload-carrying publish on presence topics) and the room protocol's invariant ([ADR-0034](0034-alchemy-cloudflare-adapter.md), `RoomProtocol.ts`: the socket carries pokes and presence frames).

## Context

Presence means who is looking at a row, where their cursor or selection is, and whether they are typing. It is per user, high-frequency and disposable. As a mutation it would be journaled, rebased, stored and pulled, which is wrong on every count. Outside legation it would need a second socket, a second auth check and a second topic scheme that duplicates ADR-0015 and ADR-0023.

Fan-out already has the parts. Rooms lease topics (ADR-0023). `FanoutBroker.publish(topics, hints)` routes to every room whose lease intersects the topics. Each room holds a socket per client group. Read authorisation already decides whether a session may see a row (ADR-0015). Today a publish carries only pokes, and the socket carries only poke frames, chosen so that evicting a room loses nothing because a poke is only a hint (ADR-0019).

Yjs awareness is the model for the semantics: per-client JSON state with an increasing clock, a 30-second timeout, full state on connect and incremental updates after, kept apart from the document.

## Decision

1. **Presence is not sync data.** It is never journaled, stored, pulled, cached or replicated. Nothing durable changes when it is lost. Pull remains the only correctness path, and presence is outside it.
2. **A channel is declared and keyed by a row.** `Presence.make(name, { on: node, state: schema, ttl })` declares one. A channel instance is `(name, collection, row id)`: the cursors on article `a1`. `state` is a schema whose encoded form is JSON. `ttl` (default 30 seconds) bounds how long a silent peer stays listed.
3. **Presence topics are their own namespace.** An instance's topic is `presence:{name}/{collection}/{id}`. It is not a data topic, so:
   - a data write never derives it;
   - a presence publish never pokes a pull;
   - a room leases it only while one of its clients has joined the instance, as a lease beside its window topics, with the same heartbeat.

   A row's fine topic cannot serve, because fine topics exist only for derivable fields (ADR-0023), and a row's id is not one. Widening the derivable set to ids would make every write publish a topic per row.

4. **Joining is authorised like a read.** A client joins when it first calls `set` or `observe`. The server admits the join only if the session's read auth (ADR-0015's resolved filter for the row's collection) admits the row, checked by reading that row under the filter. A row the filter hides is refused with `PresenceRejected`, exactly as a read of it would return nothing. The check is repeated on each lease renewal, so a revoked grant ends the membership within one heartbeat. Nothing a peer sends reaches a socket whose client has not passed the check.
5. **Peers are tabs.** A peer is a client group plus a slot that the engine host assigns to each mirror tab that joins (ADR-0010). Its id, which every co-viewer sees, is random or a digest of the two, so it never tells one user another's client group; and only whoever created a peer can change it. So two tabs of one profile show two cursors, but they share one socket and one auth check. Each peer's state carries a clock that the peer raises on every `set`. The latest clock wins, as in Yjs awareness, so a reordered or duplicated frame cannot roll a peer back.
6. **Two message kinds.**
   - Client to server: a stateless presence request beside push and pull (HTTP POST on the room wire): `{ channel, collection, id, peer, clock, state }`, or `{ …, leave: true }`.
   - Server to client: a presence frame on the poke socket, carrying one instance's changed peers: their states, or leaves.

   `ClientTransport` gains two optional members: `presence` (send) and `presenceFrames` (receive). A carrier without them has no presence; on such a carrier `observe` fails with `PresenceUnavailable` rather than showing an empty room as if nobody were there.

7. **Delivery is lossy and bounded.**
   - The publish beside `publish(topics)` carries the frame's payload. The broker forwards it once to each room whose lease matches. The rooms send it to the sockets that joined the instance, never back to the sender's own peer.
   - The client throttles `set` to the latest state per instance, at most once every 50 ms by default, and re-sends it every `ttl / 2` as a heartbeat.
   - A peer silent for `ttl` expires. A room whose socket closes publishes a leave for that socket's peers.
   - A late joiner gets the current state: the broker (or the shard, on Cloudflare) keeps each instance's latest state per peer, in memory only. It answers a new lease with that state, as Yjs answers a connect. After an eviction that memory is gone, and peers reappear as they next heartbeat, within `ttl / 2`.
8. **The client API.** `client.presence(channel, id)` returns three things:
   - `set(state)`;
   - `leave`;
   - `observe`, a `Stream` of `HashMap<PeerId, State>` holding the peers other than this tab. Joining is scoped: when the scope closes, the tab leaves.

   Mirrors reach the host over the existing mirror channel, so the host's single socket carries every tab's presence (ADR-0010).

9. **Order of work.**
   1. The in-process broker and loopback transport, as the reference semantics, with expiry tested under `TestClock`, re-announce on reconnect, and the refused join.
   2. The Durable Object shard and room.
   3. Devtools: channels and peers.

   Step 1 is built: `Presence` (root entry), `Client.presence`, `SyncServerOptions.presence` with an in-memory hub, and the loopback's presence members. A client joins when it calls `client.presence`, not on its first `set` or `observe`, so a refusal fails the join itself. A join's reply carries the instance's live peers, which is how a late joiner gets the current state in process.

### Amendment (2026-12-25): members are identities, not groups

A client group is a name its client chooses, so it proves nothing.

- **A member is a client group as one identity.** Every presence request, and the listener of `presenceFrames`, resolves its credentials. Only the row read is skipped between checks, and only for the identity that passed the last one. A refused request removes that identity's own membership and peers, no one else's.
- **The server names peers.** The id the others see is a digest of the member and the id the tab sent, so nobody can send under an id they have seen, even after its peer left. The answer gives the tab its own (`PresenceResponse.self`).
- **What is kept is bounded.** A member has at most 64 peers in an instance and an instance 1,024; a state is stored as the channel's schema encodes it, at most 16,384 characters of JSON; an instance with nobody in it is forgotten.

## Consequences

- The room protocol's invariant changes from "the socket carries exactly one thing, pokes" to "the socket carries only disposable frames: pokes and presence". Eviction still loses nothing durable. It loses presence for up to `ttl / 2`, which the semantics already tolerate.
- Fan-out gains a second publish with a payload. Data topics keep their soundness rule unchanged (ADR-0023): presence topics are leased only by explicit join, and they never take part in write derivation.
- The auth check costs one row read per join and per lease renewal, not per `set`. A `set` from a peer whose lease has lapsed is dropped.
- Out of scope, as the issue says: collaborative text or CRDT-valued fields, and presence history. A channel keyed by something other than a row (a whole collection, a page) would need its own authorisation rule, so it waits until it is needed.
