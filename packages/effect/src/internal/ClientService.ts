/**
 * The Client's service key, apart from `Client.ts` so that `Query.ts`, which
 * `Client.ts` imports, can read the Client from context without a cycle.
 */
import * as Context from "effect/Context";
import type { Client } from "../Client.js";

/** The {@link Client} as a service (`Client.Client`). */
export const ClientService = Context.Service<Client>("@thomasfosterau/legation/Client");
