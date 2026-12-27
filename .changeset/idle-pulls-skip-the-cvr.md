---
"@thomasfosterau/legation": patch
---

An idle pull no longer loads the group's stored view. When the backend keeps a change log and nothing the group reads was written, the server answers from the view it already holds in memory. It still reads the stored view at least every five minutes while a client pulls, so a store that expires unused entries keeps it. The stored format is unchanged.
