---
"@thomasfosterau/legation": minor
---

Keep a signed-in user's offline copy when their session expires before the app knows. Such a pull was answered as a signed-out reader's, which deleted every row but the public ones.

**Wire change, additive.** `PushRequest`, `PullRequest` and `ReadRequest` gain an optional boolean, `signedIn`. A client sends `true` while its replica is stamped for a user (`identity`), and leaves the field out otherwise; the fingerprint is not sent. An older server ignores the field and an older client never sends it, so either can be updated first. Native clients have to send it to benefit.

A server refuses a request with `signedIn: true` as `Unauthorized` when its `IdentityResolver` names nobody: `undefined`, `null`, an empty string, `shared.anonymousIdentity`, or an identity whose `principal` is `None`. The client keeps its rows, cookie and unsent writes, and reports the failure on `syncFailures`. A server with no `IdentityResolver` refuses nothing.

- If your resolver has a `principal` that returns `None` for signed-in users, return their id instead, or their requests are refused.
- If your anonymous identity is an object, give the resolver a `principal`, or the server takes it for a user.
- A replica stamped for a user no longer makes shared pulls (`sharedPulls`), which are for signed-out readers.
