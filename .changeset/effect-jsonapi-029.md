---
"@thomasfosterau/legation-jsonapi": minor
---

Peer `@thomasfosterau/effect-jsonapi` raised to `^0.29.1` (was `^0.22.0`). `JsonApiQuery.fromFilterAst` fails with a typed `QueryError` for effect-jsonapi's new `Text` and `Custom` filter nodes, which the engine's grammar cannot express. The façade no longer answers 400, or a wrongly paged 200, for a URL in vocabulary the engine lacks (a text or custom filter operator, a relationship path in `filter` or `sort`): it treats the read as uncovered, so the server rules on it. `JsonApiQuery.foreignParameter` names such a parameter. The codec now knows the Cursor Pagination profile's `page[size]` (mapped to the read's `first`, alongside `page[limit]`; a request names one or the other) and `page[after]`, so a covered read using them is answered from the replica; `page[before]` stays uncovered until the engine has backwards windows. A sparse fieldset now drops relationships it does not name, as effect-jsonapi 0.29 writes documents.
