/**
 * The SvelteKit process's client for the sync server's JSON:API.
 *
 * Reads go by URL: a load names the declarative read the page will keep
 * live (`productPage`, `productDetail`, `myCartItems`, … from
 * `src/lib/domain.ts`), {@link readUrl} spells it as the read's **canonical**
 * string (`JsonApiQuery.canonical` — one string per plan, ADR-0029 §2), and
 * {@link readCollection} fetches that URL and decodes the collection
 * document with the resource's own schema. The SSR load's URL and the
 * identity the tab later subscribes under are therefore the same string:
 * `GET /jsonapi/products?filter[categoryId]=c-audio&page[limit]=4&sort=id`
 * is the catalog load, the derived handler's read, and the live hook's
 * window (`Client.subscribe(url)`), and a façade serving it from the
 * replica answers the same document (ADR-0029 §6).
 *
 * Writes go through the typed client derived from the same `HttpApi`
 * definition the server implements ({@link apiFor}): form actions post
 * through it, so every write lands where the invalidation bus lives. The
 * Kit process forwards the browser's session cookie on both paths
 * (`locals.session`), and the sync server looks the session up itself
 * (`server/session.ts`).
 */
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { MEDIA_TYPE } from "@thomasfosterau/effect-jsonapi";
import type { Query } from "@thomasfosterau/legation";
import { readPath } from "../src/lib/reads.js";
import { api } from "./jsonapi.js";

export const SYNC_ORIGIN =
  process.env.SYNC_ORIGIN ?? `http://localhost:${process.env.SYNC_PORT ?? 3100}`;

/** The browser's session cookie, when it has one, as the request's own. */
export const withSession = (session: string | undefined) =>
  session === undefined
    ? <E, R>(client: HttpClient.HttpClient.With<E, R>) => client
    : HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", session));

// ─── Reads: canonical URLs ───────────────────────────────────────────────────

/**
 * The JSON:API URL of a read on the sync server: its canonical string under
 * the api's mount path (`readPath`, `src/lib/reads.ts` — the one spelling
 * the loads, the proxy and the browser share). Throws a `QueryError` for a
 * read the grammar cannot spell (an unknown collection, a field outside the
 * filterable set) — a definition bug in the app's reads, never request
 * state.
 */
export const readUrl = (read: Query.Read): string => `${SYNC_ORIGIN}${readPath(read)}`;

/**
 * `GET` a read's canonical URL under `session` (or anonymously) and decode the
 * body with the resource's collection document schema (`Product.collection()`)
 * — the shape the pages' `initial` seeds are built from.
 */
export const readCollection = <S extends Schema.Top & { readonly DecodingServices: never }>(
  session: string | undefined,
  document: S,
  read: Query.Read
): Effect.Effect<S["Type"]> =>
  HttpClient.HttpClient.pipe(
    Effect.flatMap((client) =>
      client
        .pipe(HttpClient.filterStatusOk, withSession(session))
        .get(readUrl(read), { headers: { accept: MEDIA_TYPE } })
    ),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(document)),
    Effect.provide(FetchHttpClient.layer),
    // A failing read is a broken deployment (the sync server is down, or the
    // contract drifted), not a state the page can render — surface it.
    Effect.orDie
  );

// ─── Writes: the typed client ────────────────────────────────────────────────

/** A JSON:API client acting under a browser's session (or anonymously). */
export const apiFor = (session?: string) =>
  HttpApiClient.make(api, {
    baseUrl: SYNC_ORIGIN,
    transformClient: withSession(session),
  }).pipe(Effect.provide(FetchHttpClient.layer));

export type CommerceApi = Effect.Success<ReturnType<typeof apiFor>>;

/** `Effect.runPromise` for typed client calls, which need no services. */
export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
