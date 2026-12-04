---
"@thomasfosterau/legation-devtools": minor
---

Add `Overlay`, an in-page devtools overlay built with Effect UI (`effect/ui`), like `@effect/ui-devtools`, and retire the Svelte panel.

- `Overlay.mount(core, options)` adds a launcher to a corner of the page, in an iframe of its own so the page's styles never reach it, for the scope's lifetime. `Overlay.layer(options)` builds the core over the `ClientEngine` and `ClientStore` in context, reading the `ActivityLog.MemoryLog` when one is provided. Both are also on the `./Overlay` subpath.
- The panel has four tabs: the activity timeline (filter by kind or collection, follow the latest entry, and open an entry to follow its cause and what it led to), the journal, subscriptions and collections, and the actions. Clearing the store asks for a confirm.
- The launcher counts failures recorded while the panel is closed. The panel remembers whether it was open and which corner it was in. `exclude` hides entries by tag or collection, and `size` bounds the timeline.
- **Breaking:** the `./svelte` entry (`DevtoolsPanel`) and the optional `svelte` peer are removed. Mount the overlay instead: it works in any framework.
