---
"@thomasfosterau/legation": minor
---

`Attachment.makeQueue` takes `identity`, the user its context works for. A file put before the host has changed over to that user is now set aside for them. Before, it was filed under the last user: the write that named it was held with no end, and the file could be uploaded in the last user's next session. Give `identity` to any queue a page puts files in where users can change.
