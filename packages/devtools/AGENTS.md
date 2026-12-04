# packages/devtools — `@thomasfosterau/legation-devtools`

A devtools core over the engine's introspection substrate, with an Effect UI overlay. Read the root [AGENTS.md](../../AGENTS.md) first.

## Boundary

- **The headless core (`Devtools.ts`) owns all data acquisition**, built only over public substrate (`@thomasfosterau/legation/internal`'s `Introspection`, `ClientEngine` streams, `ClientStore`).
- **The overlay is an Effect UI component** (`OverlayView.ts`: model, `update`, view, Commands over the core) mounted by `Overlay.ts` in an iframe with its own stylesheet (`OverlayStyles.ts`), as `@effect/ui-devtools` is. `OverlayView` stays DOM-free, so HtmlScene tests run it in Node; only `Overlay.ts` touches `document`.
- Imports from the workspace: `@thomasfosterau/legation` only. No framework peer: the overlay needs only `effect`.

## Tests

`src/__tests__/` (Vitest project `node`): `Overlay.test.ts` drives the overlay with `HtmlScene`, which runs `update` and the view but no Subscription or Command. `examples/northwind` mounts the overlay.
