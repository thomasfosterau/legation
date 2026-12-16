---
"@thomasfosterau/legation-jsonapi": minor
---

Derived REST lists are paged by default, and `JsonApiBackend` refuses row ids that are not one URL path segment.

- **`RestHandlers` `list` pages every request** (`JsonApiQuery.defaultPageSize`: 50 rows when the request names no `page[limit]`, a 400 on `page[limit]` past 500), with `links.next` on a full page. `links.self` stays the request as asked. Set `pageSize` on `RestHandlers.make` or per endpoint (`rest.list(Product, { pageSize })`) to change it; `pageSize: "unbounded"` restores the old behaviour. **Migration:** a client that relied on one request returning a whole collection follows `links.next`, or the server opts out. `JsonApiFacade.fetchHandler` takes the same `pageSize` (same default), so a replica-served list pages as the server's does: give it the server's setting.
- **`JsonApiBackend` builds upstream URLs from one encoded path segment per id**: an empty id or a dot segment (`.`, `..`), which URL resolution would turn into another path, is never sent. `getRows` treats such an id as absent; a write to one fails the push with a `BackendError`. A route's `:id` (or its only parameter) takes the id; a route with any other parameter fails rather than being filled with it.
