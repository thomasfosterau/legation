# ADR-0046: What one caller can make the server do is bounded

Date: 2026-12-24
Status: Accepted. Amends [ADR-0011](0011-distributed-deployment-bus-cvr-heartbeat.md) ("CVR stores need no TTL or eviction").

## Context

A sync request is a program the caller writes: a pull names any number of subsets, each with a filter of any size, and a push any number of mutations. The caller also chooses its client group id, and the server kept state for every id it was shown: groups, poke hubs, CVRs. Rate limits and body limits sit in front of the server in some deployments and not in others, and neither knows that a 2 KB body can name a thousand full scans.

## Decision

1. **The sync server refuses a request over a limit** (`RequestLimits`), as `Invalid`, before it resolves an identity or calls the backend. The limits count mutations, subsets, filter nodes, list values, sort terms, id lengths and the rows of one read. They are set far above what the engine's own clients send, and each can be changed.
2. **The limits are sums, not only maxima**, so many requests' worth of work cannot be packed into one: equal subsets are evaluated once, and filter nodes are counted per filter and per request.
3. **State keyed by an id the caller chose is bounded by count as well as by age**, dropping what was used longest ago: groups without a listener (`maxIdleGroups`), the memory CVR store, the JSON:API backend's cached ledgers, a room's stored CVRs. Losing any of it is a case the protocol already has: the next pull is a reset, and a ledger is read from its store again.
4. **A body limit belongs to the carrier.** The Cloudflare adapter sets one (`maxBodySize`); over `effect/rpc` the app sets it on its server.
5. **The client stays inside the defaults**: a push carries at most 512 mutations and the rest follow in the next.

## Consequences

- An app whose client subscribes to more than 500 subsets, or filters on more than 100,000 values, must raise a limit.
- A flood of new groups can make the server forget a quiet one, which then pays for one reset pull. It cannot make it forget a group that is listening.
- The mutation ledger is not bounded by count. Forgetting a client's row would let its old mutations apply again, so what limits it is who may push: refuse anonymous pushes in the server's middleware if they are not wanted.

## Alternatives

- **Leave it to a rate limiter in front.** Still worth having, but it counts requests, and the cost here is inside one.
- **A cost budget per request.** More exact, and much harder to explain to the developer whose request was refused than "at most 500 subscriptions".
