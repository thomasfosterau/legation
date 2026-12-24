---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

Keep one user's rows from stopping another user's sync.

- `Sql.d1` binds an `In` / `NotIn` list of more than 10 values as one JSON array, so a pull whose rows other users add to never passes D1's limit of 100 parameters. A dialect of your own opts in with `Dialect.jsonList`. `SqlBackend.getRows` splits its ids to stay within the dialect's limit.
- `SqlBackend` on PostgreSQL reads a row holding a text value of many megabytes, which used to fail every pull it was in.
- **Changed:** `JsonApiBackend` rejects an update or delete whose row the upstream refuses for good to show (a 404 or another permanent 4xx, or a document with no resource) and goes on with the push. It used to fail the push, which held back everything the client wrote afterwards. The mutation is reported on `rejected`.
- The derived JSON:API handlers serve a row whose id is the name of an object's own member, such as `constructor`.
