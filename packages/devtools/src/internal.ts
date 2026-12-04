/**
 * @thomasfosterau/legation-devtools/internal
 *
 * The seams `@thomasfosterau/legation-devtools-node` builds its server from:
 * the agent toolkit over a backend, and the `/control` frames between the
 * server and a page. Not the app-facing API.
 */
export * as AgentControl from "./internal/control.js";
export * as AgentTools from "./internal/tools.js";
