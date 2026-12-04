/**
 * @thomasfosterau/legation-devtools
 *
 * The headless devtools core — see {@link "./Devtools.js"} for the
 * full design note. Framework panels are separate, lazily-loadable entry
 * points; today that is `@thomasfosterau/legation-devtools/svelte`.
 */
export * from "./Devtools.js";
export * as Agent from "./Agent.js";
export * as Sessions from "./Sessions.js";
