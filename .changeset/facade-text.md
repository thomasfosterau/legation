---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

The JSON:API façade answers reads with text conditions from the replica. A filterable `text` field may declare the text operators a façade read can apply (`filterable: { name: { operators: ["eq"], text: ["contains", "startsWith", "endsWith"] } }`, `FilterPolicy.TextOperator`); declaring one on a field of another kind throws `FilterDeclarationError`. The engine's `where` grammar is unchanged: `checkWhere` ignores them, and a subscription cannot carry one.

`JsonApiQuery.parseRead` keeps a read's top-level text conjuncts out of its `where`, in the new `ParsedRead.residual` (always set by `parseRead`; optional, so a read built by hand needs no change). The façade answers such a read when an unwindowed subscription covers the rest of it: it matches the conjuncts over the covered rows as effect-jsonapi's SQL does (case-sensitive, by code point, `NULL` excluded), then windows the matches, with `meta.total` counted before the window and links that keep the conjuncts. A text condition under `or` or `not`, or a read only a windowed subscription covers, is forwarded to the server. `urlReads` and the derived REST handlers refuse text conditions with a 400.

`JsonApiQuery.canonical` takes the residual as an optional fourth argument, and `foreignParameter` the node read as an optional second, so a declared text operator is not foreign.
