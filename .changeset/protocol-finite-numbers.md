---
"@thomasfosterau/legation": patch
---

The sync protocol now rejects numeric values JSON can't carry: `mutationId` and `lastMutationIds` values must be non-negative integers, and `createdAt` and numeric row versions must be finite. No stored data changes, since JSON never carried these values.
