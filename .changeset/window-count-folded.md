---
"@thomasfosterau/legation": patch
---

`SqlBackend` folds a windowed subset's total into its page statement as `COUNT(*) OVER ()` when there is no cursor, halving the round trips from two to one; a limit below 1 still counts separately, its page returning no row to carry the total on. With a cursor, the page and the count run concurrently on a non-transactional executor (D1). The cursor-row read is unchanged; #967's keyset cursor removes it.
