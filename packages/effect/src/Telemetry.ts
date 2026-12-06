/**
 * Telemetry
 *
 * Effect-native observability for the sync engine: a small set of metrics and
 * span names wired into the hot paths (client push/pull, server push/pull,
 * fan-out). Effect carries a `MetricRegistry` and `Tracer` in context, so
 * instrumentation here surfaces through whatever exporter the host installs
 * (OpenTelemetry, Prometheus, a test registry) with no extra dependency.
 *
 * Metric names follow the `legation_*` convention; spans the
 * `legation.*` convention.
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import type { Poke } from "./Protocol.js";

/** Pulls completed by a client (a patch applied + rebase). */
export const pullsTotal = Metric.counter("legation_client_pulls_total", { incremental: true });

/** Pushes completed by a client. */
export const pushesTotal = Metric.counter("legation_client_pushes_total", { incremental: true });

/** Mutations delivered upstream across all pushes. */
export const mutationsPushedTotal = Metric.counter("legation_mutations_pushed_total", {
  incremental: true,
});

/** Pull requests served by the sync server. */
export const serverPullsTotal = Metric.counter("legation_server_pulls_total", {
  incremental: true,
});

/** Pokes published by server fan-out. */
export const pokesTotal = Metric.counter("legation_pokes_total", { incremental: true });

/**
 * Pokes published carrying a streamed patch (`SyncServer`'s `streamPatches`):
 * a subset of {@link pokesTotal}, each saving its client a pull round trip.
 */
export const streamedPatchesTotal = Metric.counter("legation_streamed_patches_total", {
  incremental: true,
});

/**
 * Streamed patches a client applied, by outcome: `applied` as the answer to a
 * pull, or `dropped` because its base cookie or the client's subscriptions had
 * moved, in which case the client pulled instead.
 */
export const streamedPatchesReceivedTotal = Metric.counter(
  "legation_client_streamed_patches_total",
  { incremental: true }
);

/** {@link streamedPatchesReceivedTotal}'s series for one outcome. */
export const streamedPatchesReceived = (
  outcome: "applied" | "dropped"
): Metric.Metric<number, Metric.CounterState<number>> =>
  Metric.withAttributes(streamedPatchesReceivedTotal, { outcome });

/**
 * Pokes suppressed by predicate-level fan-out matching: a group that a
 * collection-only match would have poked, but whose subscriptions no hinted
 * change plausibly affects. Over-matching is safe (a redundant poke costs an
 * empty pull), so this counts avoided-but-safe work, not correctness.
 */
export const pokesSuppressedTotal = Metric.counter("legation_pokes_suppressed_total", {
  incremental: true,
});

/** Patch sizes (ops per pull) computed by the server. */
export const patchOps = Metric.histogram("legation_patch_ops", {
  boundaries: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500],
});

/**
 * Sync operations (push/pull/poke stream) that failed terminally after the
 * client's retry policy was exhausted. A rising count means the transport is
 * degraded — bindings can surface a "sync degraded" state from it.
 */
export const syncFailuresTotal = Metric.counter("legation_client_sync_failures_total", {
  incremental: true,
});

/**
 * Retries the client's sync loop scheduled after a transient failure: one per
 * re-attempt its retry policy allows, so the attempt that exhausts the policy
 * is counted by {@link syncFailuresTotal} instead. Carries an `operation`
 * attribute (`push`, `pull` or `pokes`, the last a poke-stream
 * re-establishment). Use {@link syncRetries} for one operation's series.
 */
export const syncRetriesTotal = Metric.counter("legation_client_sync_retries_total", {
  incremental: true,
});

/** {@link syncRetriesTotal}'s series for one sync operation. */
export const syncRetries = (
  operation: "push" | "pull" | "pokes"
): Metric.Metric<number, Metric.CounterState<number>> =>
  Metric.withAttributes(syncRetriesTotal, { operation });

/** Pokes the client's sync loop received from its transport. */
export const pokesReceivedTotal = Metric.counter("legation_client_pokes_received_total", {
  incremental: true,
});

/**
 * Time (ms) from a poke reaching the client's sync loop to the pull it started
 * settling, retries included. A poke that arrives while a pull is in flight
 * waits for it (the loop keeps only the newest), so the time spent waiting is
 * included. A pull that fails terminally is recorded too, when it surfaces.
 */
export const pokeLatencyMs = Metric.histogram("legation_client_poke_latency_ms", {
  boundaries: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
});

/**
 * Invalidation-bus hints dropped because a bounded bus (in-process PubSub or
 * memory broker) overflowed while a consumer was behind. A dropped hint only
 * delays convergence — the next pull repairs it — so this counts safely-shed
 * work under backpressure, never lost correctness (ADR-0009).
 */
export const hintsDroppedTotal = Metric.counter("legation_hints_dropped_total", {
  incremental: true,
});

/**
 * Topic batches the in-process fan-out broker dropped because a room's bounded
 * poke hub was full while the room was behind. The room still holds the
 * batches it took, and its clients' next pull converges, so this counts
 * delayed pokes, not lost data.
 */
export const fanoutPokesDroppedTotal = Metric.counter("legation_fanout_pokes_dropped_total", {
  incremental: true,
});

/**
 * Times a stalled engine observer's bounded change hub dropped a view-change,
 * forcing the consumer to collapse the gap into a full `Rebuild`. A Rebuild
 * subsumes any dropped `Patch`es (ADR-0008), so the view stays correct; this
 * counts backpressure-induced recomputes, not lost updates.
 */
export const changeCollapsesTotal = Metric.counter("legation_change_collapses_total", {
  incremental: true,
});

/**
 * Times a stalled mirror observer's bounded change hub dropped a subset
 * key, forcing a full re-read of the observed subset. The newest rows live in
 * the mirror's `Ref`, so the re-read is lossless; this counts refreshes forced
 * by backpressure.
 */
export const mirrorRefreshesTotal = Metric.counter("legation_mirror_refreshes_total", {
  incremental: true,
});

/**
 * Depth of the client's journal — the number of pending (unacknowledged)
 * mutations. Sampled as an absolute gauge on every append (a new pending
 * mutation) and every acknowledgement (a trim), so it tracks the outbox
 * backlog: a persistently high value means pushes are not draining.
 */
export const journalDepth = Metric.gauge("legation_journal_depth");

/**
 * Time (ms) to rebuild the optimistic overlay — the rebase (ADR-0008): replay
 * every pending mutation over confirmed rows. Sampled around the actual
 * materialisation (cache misses only), so it measures replay cost, not cache
 * hits.
 */
export const rebaseDurationMs = Metric.histogram("legation_rebase_duration_ms", {
  boundaries: [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000],
});

/**
 * Time (ms) the server fan-out loop spends processing one hint batch — from
 * taking the batch off the invalidation bus to poking every matching group.
 * A proxy for hint-published → poke-sent latency (the hints carry no publish
 * timestamp), so it measures the fan-out leg the server controls.
 */
export const fanoutLatencyMs = Metric.histogram("legation_fanout_latency_ms", {
  boundaries: [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500],
});

/** Patch size (ops) a client applies per pull — the downstream volume per rebase. */
export const pullPatchOps = Metric.histogram("legation_pull_patch_ops", {
  boundaries: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500],
});

/** Mutations delivered per push — the upstream batch size the journal coalesced. */
export const pushMutations = Metric.histogram("legation_push_mutations", {
  boundaries: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500],
});

/**
 * Times a cached response's row count exceeded the HTTP cache's fine-tag
 * budget (`HttpCacheInvalidation.FINE_TAG_ROW_BUDGET` in `@thomasfosterau/legation-browser`)
 * and fell back to tagging that response with its coarse
 * `collection:{name}` tag alone, skipping the per-row `collection:{name}:{id}`
 * tags. Correctness is unaffected (the coarse tag still evicts it on any row
 * change in the collection) — this counts responses that lost fine-grained
 * eviction to the budget, so the fallback is observable rather than silent.
 */
export const cacheTagBudgetExceededTotal = Metric.counter(
  "legation_cache_tag_budget_exceeded_total",
  {
    incremental: true,
  }
);

/** Record an integer count against a counter (no-op-safe in any context). */
export const count = <Input extends number>(
  metric: Metric.Metric<Input, unknown>,
  amount: Input
): Effect.Effect<void> => Metric.update(metric, amount);

/** Names used for `Effect.withSpan` on the engine's hot paths. */
export const span = {
  clientPull: "legation.client.pull",
  clientPush: "legation.client.push",
  serverPull: "legation.server.pull",
  serverPush: "legation.server.push",
  serverRead: "legation.server.read",
} as const;

/**
 * What started a client pull or push, set as the `trigger` attribute on its
 * span ({@link span}`.clientPull`, `.clientPush`), so a trace answers "why did
 * this run?". Names Effect UI shares mean the same thing there:
 *
 * - `poke`: the server poked the client (a poke with no more specific reason).
 * - `visibility`: the page became visible (a `visibilitychange` poke).
 * - `connectivity`: the network came back (an `online` or `connectivity` poke).
 * - `reconnect`: the transport reported `connected`, so the loop pushes and pulls.
 * - `interval`: the sync loop's `pullInterval`.
 * - `mutation`: the auto-push after a mutation (per tick, or `pushDebounce`).
 * - `push`: a pull a push needed (between chunks, ahead of the tail's bound),
 *   or the pull an enhanced form submit signals once it settles.
 * - `subscribe`: the first pull for a newly registered window (`ensureSubset`).
 * - `manual`: anything else, such as an app or devtools calling `pull` or `push`.
 *
 * Pulls coalesce (a caller waiting on a pull already in flight runs none of
 * its own), and the pull that runs keeps the trigger of whoever started it.
 */
export type Trigger =
  | "poke"
  | "visibility"
  | "connectivity"
  | "reconnect"
  | "interval"
  | "mutation"
  | "push"
  | "subscribe"
  | "manual";

/**
 * The {@link Trigger} the current client pull or push runs under: `manual`
 * unless the sync loop, or a caller with {@link withTrigger}, set one.
 */
export const CurrentTrigger: Context.Reference<Trigger> = Context.Reference<Trigger>(
  "@thomasfosterau/legation/Telemetry/CurrentTrigger",
  { defaultValue: () => "manual" }
);

/** Run `effect` with the client pulls and pushes it starts recorded as started by `trigger`. */
export const withTrigger =
  (trigger: Trigger) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentTrigger, trigger);

/** The trigger a poke stands for: its `reason` when it names one, `poke` otherwise. */
export const triggerOfPoke = (poke: Poke): Trigger =>
  Match.value(poke.reason).pipe(
    Match.withReturnType<Trigger>(),
    Match.when("visibilitychange", () => "visibility"),
    Match.whenOr("online", "connectivity", () => "connectivity"),
    Match.orElse(() => "poke")
  );

/**
 * Wrap `effect` in the span `name` with a `trigger` attribute read from
 * {@link CurrentTrigger} when it runs.
 */
export const withTriggerSpan =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Effect.service(CurrentTrigger), (trigger) =>
      Effect.withSpan(effect, name, { attributes: { trigger } })
    );
