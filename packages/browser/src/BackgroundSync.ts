/**
 * BackgroundSync
 *
 * Flush the journal after the tab is gone. `BrowserConnectivity`
 * covers every case where a page is open — `online`/`offline`, and a
 * return-to-visible as a poke — but by construction none of those fire when
 * there is no page. A write journaled offline and then left behind by a
 * closed tab would wait until the user came back. Background Sync is the
 * browser's answer: the page (or the worker, while a page is open) registers
 * a tag, and when the browser judges connectivity to be back it wakes the
 * service worker with a `sync` event for that tag — tab or no tab.
 *
 * The flush **is `ClientEngine.push`**, not a replay loop. The journal is
 * already ordered, and every entry carries a per-client mutation id the
 * backend's ledger applies exactly once, so:
 *
 * - a push that landed but whose response was lost is re-sent and **skipped**
 *   by the ledger, never applied twice — no client-generated-id-plus-re-fetch
 *   scheme is needed to prove a retry was one's own;
 * - a write the backend refuses is a **permanent rejection**: acknowledged
 *   and skipped so it cannot wedge the entries behind it, its optimistic
 *   effect dropped, and the refusal kept in `mutationStates` with its reason
 *   — surfaced, not discarded. The user's write never silently vanishes.
 *
 * A hand-rolled outbox that replays raw HTTP requests can have neither
 * property; that is the reason to delete one in favour of this.
 *
 * There is no retry ladder here either. A flush that fails on the transport
 * rejects the event's `waitUntil` promise, which is the browser's own cue to
 * reschedule the sync with its own backoff; the journal is untouched, and the
 * next connectivity signal flushes it regardless.
 *
 * ## The three pieces
 *
 * - {@link listen} — the worker's `sync` listener. Call it **synchronously at
 *   the top level of the worker script**: a worker woken for a `sync` event
 *   evaluates its script and dispatches the event straight after, so a
 *   listener added once an Effect program has opened IndexedDB and built the
 *   engine would miss exactly the wake this module exists for. The listener
 *   holds the event open until a host attaches, then flushes.
 * - `ServiceWorkerHost.start({ backgroundSync: listener })` — attaches the
 *   host's engine to the listener for the host's lifetime, and registers the
 *   tag when the journal cannot drain now (see below).
 * - {@link register} — the page-side registration, for an app that wants to
 *   ask from the page when a write could not be sent. Best-effort by design.
 *
 * ## Register only when the journal cannot drain
 *
 * Online, Chromium fires a fresh registration's `sync` event almost at once,
 * and the flush is a direct `push`. Registering after every mutation would
 * therefore give every online write its own push — bypassing the sync loop's
 * the sync loop's batching (`pushDebounce`), and defeating paced compaction, since
 * `dropIfPending` never touches an entry a push has claimed. So the
 * host registers only in the two cases the sync loop cannot cover by itself:
 * a mutation journaled while the worker is **offline**, and a push that
 * **failed terminally** (the engine's retry policy exhausted). Online, the
 * sync loop drains the journal as it always has.
 *
 * ## Attachments
 *
 * With offline attachments (ADR-0039) the journal may hold mutations behind a
 * file that has not uploaded. Pass the host the queue
 * (`ServiceWorkerHost.start({ attachments })`) and a flush also runs
 * `Attachment.round`, then pushes what the uploads let through. Unlike a
 * mutation, an upload registers the tag even online ({@link registerOnPut}): a
 * file may take longer than the page has left, and a file is one request
 * whoever sends it, so there is no batching to defeat.
 *
 * ## Only the library's tag
 *
 * A service worker delivers every Background Sync registration on the origin
 * to the same `sync` handler. The listener answers {@link defaultTag} (or the
 * tag it was given) and nothing else: flushing in response to an unrelated
 * tag would push writes at a moment chosen by someone else's code. A foreign
 * tag's event is left untouched — no `waitUntil`, so whoever registered it
 * still owns its outcome.
 *
 * ## Absence is a working state
 *
 * Background Sync is Chromium-only: on Safari and Firefox there is no
 * `SyncManager`, and that is the common case, not a fault. {@link register}
 * reports `"Unsupported"` at debug level and nothing more; the journal still
 * flushes on the next `BrowserConnectivity` signal (reconnect or
 * return-to-visible) the next time a page is open.
 *
 * ## The identity boundary
 *
 * A background flush runs with no page and no user present, so it must not
 * push a journal that belongs to a superseded identity. Two layers
 * guarantee that:
 *
 * - **Quarantine is structural.** A reset moves the superseded identity's
 *   unpushed entries into a keyspace `push` cannot read, so a sync event never
 *   pushes them, whoever is signed in.
 * - **The worker may not know a reset happened.** A tab that closed before the
 *   app called `Client.reset` leaves the store stamped for the old identity,
 *   and quarantine cannot help: nothing moved. So {@link ListenOptions.identity}
 *   is **required** — an Effect that resolves the fingerprint of whoever is
 *   signed in now, which the flush compares with the stamp first: anything but
 *   an exact match skips the flush (`"IdentityChanged"`) and leaves the
 *   journal for the next page boot to reset or upgrade. Skipping is the only
 *   safe move from a context with no UI. An app with no signed-in identity at
 *   all passes {@link identityUnchecked} to say so explicitly.
 *
 * ## Periodic Background Sync
 *
 * Deliberately not here. A periodic pull has a different permission story
 * (an installed-app engagement heuristic the browser can withdraw) and is an
 * easy way to spend a user's battery; it is a separate decision. A worker
 * that wants one can call `ClientEngine.pull` from its own `periodicsync`
 * listener.
 */

import { Defined } from "@thomasfosterau/legation/internal";
import {
  Attachment,
  type Identity,
  type StoreError,
  type SyncRejectedError,
  type TransportError,
} from "@thomasfosterau/legation";
import type { ClientEngine } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Context from "effect/Context";
import * as HostSlot from "./internal/HostSlot.js";
import * as IdentityCheck from "./internal/IdentityCheck.js";

/**
 * The tag the library registers and answers. Short on purpose: Chromium
 * refuses over-long tags.
 */
export const defaultTag = "legation-flush";

/** How long a `sync` event waits for a host to attach before giving up. */
export const defaultReadyTimeout: Duration.Input = "30 seconds";

// ─── Platform shapes ─────────────────────────────────────────────────────────
//
// Background Sync is not a cross-browser standard, so the DOM lib declares
// neither `SyncManager` nor `ServiceWorkerRegistration.sync`, nor the
// worker's `SyncEvent`. These are the structural slices this module touches,
// which also lets a test pass a fake `self`.

/** `SyncManager`: absent where the browser has no Background Sync. */
export interface SyncManager {
  readonly register: (tag: string) => Promise<void>;
}

/**
 * A `ServiceWorkerRegistration`, or any stand-in for one. Typed as `object`
 * rather than a slice with an optional `sync`, because TypeScript's weak-type
 * check would then refuse a real registration (whose declared type has no
 * `sync`); the member is probed at runtime instead (see `syncManagerOf`).
 */
export type SyncRegistration = object;

/**
 * The view of a {@link SyncRegistration} that {@link syncManagerOf} probes:
 * any object may stand in, and `sync` is read without trusting its shape.
 */
interface ProbedRegistration {
  readonly sync?: unknown;
}

/** Whether a probed `sync` member is a `SyncManager`: an object with a `register` method. */
const isSyncManager = (sync: unknown): sync is SyncManager =>
  Predicate.isObjectOrArray(sync) && "register" in sync && Predicate.isFunction(sync.register);

/** The registration's `SyncManager`, if the browser gives it one. */
const syncManagerOf = (registration?: ProbedRegistration): Option.Option<SyncManager> => {
  const sync = registration?.sync;
  return isSyncManager(sync) ? Option.some(sync) : Option.none();
};

/** The slice of the worker's `SyncEvent` the listener reads. */
export interface SyncEvent {
  readonly tag: string;
  /** Chromium: `true` when the browser will not retry this registration again. */
  readonly lastChance?: boolean;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

/**
 * The slice of `ServiceWorkerGlobalScope` the listener needs — `self` in a
 * worker. `registration` is where the host registers the tag from.
 */
export interface SyncScope {
  readonly addEventListener: (type: "sync", listener: (event: SyncEvent) => void) => void;
  readonly registration?: SyncRegistration | undefined;
}

// ─── Registration ────────────────────────────────────────────────────────────

/**
 * What asking for a sync did. None of these is a failure: registration is
 * advisory, and the journal flushes on the connectivity path whatever
 * happens here.
 *
 * - `Registered` — the browser will fire the tag's `sync` event.
 * - `Unsupported` — no service-worker registration, or no `SyncManager` on
 *   it (Safari, Firefox): the connectivity path flushes.
 * - `Refused` — the browser declined (permission withheld, no active worker,
 *   or — from inside a worker — no window of the origin open).
 */
export type RegisterOutcome = "Registered" | "Unsupported" | "Refused";

/** Options for {@link register}. */
export interface RegisterOptions {
  /** Defaults to {@link defaultTag}; must match the listener's. */
  readonly tag?: string;
  /**
   * Where to register. Defaults to the page's own service-worker
   * registration (`navigator.serviceWorker.getRegistration()` — never
   * `ready`, which would wait forever on a page no worker controls).
   */
  readonly registration?: Effect.Effect<SyncRegistration | undefined>;
}

/** Reading the service-worker registration or registering the sync tag rejected; handled where it is caught. */
class SyncRegistrationFailed extends Schema.TaggedError<
  SyncRegistrationFailed,
  { readonly brand: unique symbol }
>()("SyncRegistrationFailed", {
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The page's service-worker registration, or `undefined` where there is none. */
const pageRegistration: Effect.Effect<SyncRegistration | undefined> = Effect.suspend(() => {
  const container: ServiceWorkerContainer | undefined = globalThis.navigator?.serviceWorker;
  return container === undefined
    ? Effect.undefined
    : Effect.tryPromise({
        try: () => container.getRegistration(),
        catch: (cause) => new SyncRegistrationFailed({ cause }),
      }).pipe(Effect.orElseSucceed(() => undefined));
});

/**
 * Ask the browser to wake the worker with the library's `sync` event once
 * connectivity is back. Call it from the page after a journaled mutation, or
 * let `ServiceWorkerHost` do it from the worker (see {@link ListenOptions}).
 *
 * Never fails and never logs above debug level: absence is the common case
 * (Background Sync is Chromium-only), and the journal still flushes on the
 * next connectivity signal. Registering a tag that is already pending is a
 * no-op for the browser, so calling it once per mutation is fine.
 */
export const register: (options?: RegisterOptions) => Effect.Effect<RegisterOutcome> = Effect.fn(
  "legation-browser/BackgroundSync.register"
)(function* (options = {}) {
  const tag = options.tag ?? defaultTag;
  const registration = yield* options.registration ?? pageRegistration;
  const manager = syncManagerOf(registration);
  if (Option.isNone(manager)) {
    yield* Effect.logDebug(
      "Background Sync unavailable; the journal flushes on the next connectivity signal"
    );
    return "Unsupported" as const;
  }
  return yield* Effect.tryPromise({
    try: () => manager.value.register(tag),
    catch: (cause) => new SyncRegistrationFailed({ cause }),
  }).pipe(
    Effect.as("Registered" as const),
    Effect.catch((cause) =>
      Effect.logDebug("Background Sync registration refused", cause).pipe(
        Effect.as("Refused" as const)
      )
    )
  );
});

/** Whether the worker's own view says the network is down. */
const navigatorOffline: Effect.Effect<boolean> = Effect.sync(
  () => !(globalThis.navigator?.onLine ?? true)
);

/** Options for {@link registerOnJournal}. */
export interface RegisterOnJournalOptions extends RegisterOptions {
  /**
   * Whether the journal cannot drain right now. Defaults to
   * `navigator.onLine === false` in the worker (`WorkerNavigator.onLine`).
   */
  readonly offline?: Effect.Effect<boolean>;
  /** Register for a failed push of these too: see {@link FlushOptions.open}. */
  readonly open?: ClientEngine.OpenEngines;
}

const isPush = ({ operation }: ClientEngine.SyncFailure) => operation === "push";

/**
 * Register the tag for the scope's lifetime whenever `engine`'s journal
 * cannot drain now — the host's side of {@link register}, since in the
 * service-worker topology a page's mutation is journaled in the worker:
 *
 * - a mutation is journaled while {@link RegisterOnJournalOptions.offline}
 *   holds; and
 * - a push fails terminally (`ClientEngine.syncFailures`, after the retry
 *   policy is exhausted) — reachable network, unreachable backend.
 *
 * Never on an online mutation: the sync loop drains those, debounced and
 * compacted, and an online registration would fire `sync` at once and push
 * each write on its own. Chromium only accepts a registration from a
 * worker while a window of the origin is open; a refusal is a debug line.
 */
export const registerOnJournal: (
  engine: ClientEngine.ClientEngine,
  options?: RegisterOnJournalOptions
) => Effect.Effect<void, never, Scope.Scope> = Effect.fn(
  "legation-browser/BackgroundSync.registerOnJournal"
)(function* (engine, options = {}) {
  const offline = options.offline ?? navigatorOffline;
  // Two forks rather than one merged stream: each subscribes synchronously
  // (`startImmediately`) before this returns, so a mutation journaled
  // straight after the host starts is not missed. (`Stream.merge` would
  // subscribe on fibers of its own, later.)
  const registerOn = <A>(stream: Stream.Stream<A>) =>
    Effect.forkScoped(
      Stream.runForEach(stream, () => register(options)),
      {
        startImmediately: true,
      }
    );
  yield* registerOn(
    engine.engineEvents.pipe(
      Stream.filter((event) => Predicate.isTagged(event, "MutationJournaled")),
      Stream.filterEffect(() => offline)
    )
  );
  yield* registerOn(Stream.filter(engine.syncFailures, isPush));
  if (options.open !== undefined) yield* registerOn(Stream.filter(options.open.failures, isPush));
});

/**
 * `queue`, registering the tag after each `put` stores a file and queues its
 * upload, so the service worker finishes the upload if the page closes first.
 * Use it wherever the app calls `put`: a page (the default registration), or
 * the worker (pass its own `registration`). Best-effort, as {@link register}
 * is; without Background Sync the upload waits for the next open page.
 */
export const registerOnPut = (
  queue: Attachment.Queue,
  options?: RegisterOptions
): Attachment.Queue => ({
  ...queue,
  put: (type, blob) => Effect.tap(queue.put(type, blob), register(options)),
});

// ─── The flush ───────────────────────────────────────────────────────────────

/**
 * What a flush did. Each is a settled outcome — the `sync` event resolves and
 * the browser does not retry:
 *
 * - `Flushed` — the push completed (possibly with nothing pending).
 *   Acknowledged entries are trimmed and their optimistic effects dropped; a
 *   permanently rejected one settles as `rejected` in `mutationStates`, with
 *   its reason.
 * - `IdentityChanged` — the store is not stamped for whoever is signed in now
 *   (see {@link ListenOptions.identity}); nothing was pushed, and the journal
 *   waits for the next page boot to apply the boundary's transition.
 * - `UpdateNeeded` — the server rejected this build's schema version; the
 *   journal is retained and `onUpdateNeeded` has fired. Retrying cannot help
 *   until the app updates.
 */
export type FlushOutcome = "Flushed" | "IdentityChanged" | "UpdateNeeded";

/**
 * The explicit opt-out from the flush's identity check, for an app with **no
 * signed-in identity at all** (every session is the same public principal).
 * The flush then relies on the store's boundary alone: quarantined entries
 * are still unreachable from push, but a store still stamped for a user who
 * signed out in a tab that closed before `Client.reset` ran **would be
 * pushed**. Never pass this in an app that has sign-in.
 */
export const identityUnchecked: unique symbol = Symbol.for(
  "@thomasfosterau/legation-browser/identityUnchecked"
);

/**
 * Who is signed in now, as the app resolves it inside the worker — or
 * {@link identityUnchecked}. See {@link ListenOptions.identity}.
 */
export type IdentitySource =
  | Effect.Effect<Identity.Fingerprint | undefined>
  | typeof identityUnchecked;

/**
 * The attachment work a flush does beside the journal: the queue whose `gate`
 * the engine was built with (`Client.make({ attachments })`, or
 * `ClientEngine`'s `pushGate`), and the engine's own store. Build the queue
 * over the durable `KeyValueStore` the page's queue uses, if the page has one.
 */
export interface AttachmentWork {
  readonly queue: Attachment.Queue;
  readonly store: Attachment.RoundDeps["store"];
}

/**
 * A flush pushed what it could, but uploads are still queued (the server was
 * unreachable or failing). It fails the `sync` event, so the browser
 * reschedules it.
 */
export class UploadsUnfinished extends Schema.TaggedError<
  UploadsUnfinished,
  { readonly brand: unique symbol }
>()("UploadsUnfinished", {
  remaining: Schema.Finite,
  message: Schema.String,
}) {}

/** Why a flush failed; each leaves the journal and the attachment queue intact for the next one. */
export type FlushError =
  | TransportError
  | SyncRejectedError
  | StoreError
  | Attachment.AttachmentError
  | UploadsUnfinished;

/** Options for {@link flush}. */
export interface FlushOptions {
  /** See {@link ListenOptions.identity}. */
  readonly identity: IdentitySource;
  /** Upload queued attachments too, and push the mutations they held. */
  readonly attachments?: AttachmentWork;
  /**
   * The engines of the accounts that sync while another is active (`accounts.replicas.open`), which
   * are flushed whoever is signed in: each sends its own account's credentials.
   */
  readonly open?: ClientEngine.OpenEngines;
}

/**
 * One round of attachment work, then the push it unblocked. The caller has
 * already pushed what no upload holds, so a slow file delays only the
 * mutations that wait for it.
 */
const flushAttachments = Effect.fnUntraced(function* (
  engine: ClientEngine.ClientEngine,
  { queue, store }: AttachmentWork
) {
  // The round's own push cannot fail; pushing here instead lets a failure reject the event.
  yield* Attachment.round(queue, {
    store,
    dropIfPending: engine.dropIfPending,
    push: Effect.void,
  });
  yield* engine.push;
  const remaining = Array.length(
    Array.filter(yield* queue.records, (record) => record.state === "queuedUpload")
  );
  yield* Effect.when(
    new UploadsUnfinished({
      remaining,
      message: `${remaining} attachment upload(s) still queued; the browser will reschedule the sync`,
    }),
    Effect.succeed(remaining > 0)
  );
});

/**
 * Flush `engine`'s journal through the ordinary push path, behind the
 * identity check. A journal larger than half the engine's unpulled bound goes
 * in chunks with a pull before each chunk after the first, so a flush may
 * pull; a smaller journal is pushed without pulling. Fails — so the
 * `sync` event rejects and the browser reschedules — on a transport or store
 * failure, with the journal intact. A pull between chunks that fails is a
 * transport failure of the same kind, so the flush never reports `Flushed`
 * over a journal it stopped short of.
 *
 * With {@link FlushOptions.attachments} it then uploads the queued files and
 * pushes the mutations they held, failing with {@link UploadsUnfinished} while
 * any upload is still queued.
 */
export const flush: (
  engine: ClientEngine.ClientEngine,
  options: FlushOptions
) => Effect.Effect<FlushOutcome, FlushError> = Effect.fn("legation-browser/BackgroundSync.flush")(
  function* (engine, options) {
    // No account's failure keeps another's writes from going out.
    const [own, others] = yield* Effect.all(
      [Effect.result(flushActive(engine, options)), Effect.result(flushOpen(options.open))],
      { concurrency: "unbounded" }
    );
    yield* Effect.fromResult(others);
    return yield* Effect.fromResult(own);
  }
);

/** Push every open account's journal. One the server will not have back is not worth a retry. */
const flushOpen = Effect.fnUntraced(function* (open?: ClientEngine.OpenEngines) {
  if (open === undefined) return;
  const results = yield* Effect.forEach(
    yield* open.engines,
    ({ push }) =>
      push.pipe(
        Effect.catchTag("VersionNotSupportedError", () => Effect.void),
        Effect.catchIf(
          (error) =>
            Predicate.isTagged(error, "SyncRejectedError") && error.reason === "Unauthorized",
          () => Effect.void
        ),
        Effect.result
      ),
    { concurrency: 4 }
  );
  yield* Effect.forEach(results, Effect.fromResult, { concurrency: 1, discard: true });
});

const flushActive = Effect.fnUntraced(function* (
  engine: ClientEngine.ClientEngine,
  options: FlushOptions
) {
  if (!(yield* IdentityCheck.matches(engine, options.identity))) {
    yield* Effect.logDebug(
      "Background Sync flush skipped: the replica is not stamped for the current identity"
    );
    return "IdentityChanged" as const;
  }
  const { attachments } = options;
  return yield* engine.push.pipe(
    Effect.andThen(attachments === undefined ? Effect.void : flushAttachments(engine, attachments)),
    Effect.as("Flushed" as const),
    Effect.catchTag("VersionNotSupportedError", () => Effect.succeed("UpdateNeeded" as const))
  );
});

// ─── The listener ────────────────────────────────────────────────────────────

/** No host attached the listener within its `readyTimeout`. */
export class HostNotReady extends Schema.TaggedError<
  HostNotReady,
  { readonly brand: unique symbol }
>()("HostNotReady", {
  tag: Schema.String,
  message: Schema.String,
}) {}

/** Options for {@link listen}. */
export interface ListenOptions {
  /** The tag to answer, and to register from the host. Defaults to {@link defaultTag}. */
  readonly tag?: string;
  /** The worker's global scope. Defaults to `globalThis` (`self` in a worker). */
  readonly scope?: SyncScope;
  /**
   * How long a `sync` event waits for a host to attach before rejecting, so
   * the browser reschedules it. Defaults to {@link defaultReadyTimeout}. A
   * worker that only boots its host on a page's handshake never attaches on
   * a tab-less wake; boot the host at worker start for background flushing.
   */
  readonly readyTimeout?: Duration.Input;
  /**
   * **Required.** The fingerprint of whoever is signed in **now**, as the app
   * resolves it from inside the worker (e.g. a session-subject hash it keeps
   * beside its session). A flush pushes only if the store's stamp equals it
   * exactly; `undefined` means "cannot tell" and skips.
   *
   * Required rather than optional because the store's own boundary covers
   * only a reset that ran: a tab closed before `Client.reset` leaves the old
   * identity's journal in the pushable keyspace, and a background flush would
   * send it under whoever's cookies the worker now carries. An app with no
   * sign-in passes {@link identityUnchecked}, which accepts that risk
   * explicitly.
   */
  readonly identity: IdentitySource;
  /**
   * Register the tag from the worker when the attached engine's journal
   * cannot drain now (see {@link registerOnJournal}). Defaults to `true`;
   * turn it off when the page registers with {@link register} itself.
   */
  readonly registerOnJournal?: boolean;
  /**
   * Whether the journal cannot drain now, for {@link registerOnJournal}.
   * Defaults to `navigator.onLine === false`.
   */
  readonly offline?: Effect.Effect<boolean>;
}

/**
 * The worker's `sync` listener, created by {@link listen}. It answers its
 * tag from the moment it exists; a host attaches an engine with
 * {@link Listener.serve}, which `ServiceWorkerHost.start` does when given the
 * listener as `backgroundSync`.
 */
export interface Listener {
  /** The tag this listener answers. */
  readonly tag: string;
  /**
   * Attach `engine` for the scope's lifetime: `sync` events for the tag —
   * including any that arrived before this call — flush its journal, run
   * under the caller's services (logger, tracer). Closing the scope detaches
   * it; a later event then waits for the next host. With `attachments`, the
   * events also finish queued uploads.
   */
  readonly serve: (
    engine: ClientEngine.ClientEngine,
    options?: ServeOptions
  ) => Effect.Effect<void, never, Scope.Scope>;
}

/** Options for {@link Listener.serve}. */
export interface ServeOptions {
  /** See {@link FlushOptions.attachments}. */
  readonly attachments?: AttachmentWork;
  /** See {@link FlushOptions.open}. */
  readonly open?: ClientEngine.OpenEngines;
}

interface Attached {
  readonly flush: Effect.Effect<FlushOutcome, FlushError>;
  /** The host's services, so a flush logs and traces as the host does. */
  readonly services: Context.Context<never>;
}

/**
 * Install the `sync` listener on the worker's scope — **synchronously, at the
 * top level of the worker script** (see the module docs for why). Deliberately
 * a plain function rather than an Effect for that reason.
 *
 * ```ts
 * // service-worker.ts, top level
 * const backgroundSync = BackgroundSync.listen({ identity: currentFingerprint });
 * // ... later, once the engine's layers are built:
 * yield* ServiceWorkerHost.start({ identity, backgroundSync, registry, nodes, urls });
 * ```
 */
export const listen = (options: ListenOptions): Listener => {
  const tag = options.tag ?? defaultTag;
  const scope: Partial<SyncScope> = options.scope ?? globalThis;
  const readyTimeout = options.readyTimeout ?? defaultReadyTimeout;
  const attached = HostSlot.make<Attached>();

  // The first attached host, however long it takes to arrive (bounded).
  const whenAttached: Effect.Effect<Attached, HostNotReady> = attached.await(readyTimeout).pipe(
    Effect.flatMap(
      Option.match({
        onSome: Effect.succeed,
        onNone: () =>
          Effect.fail(
            new HostNotReady({
              tag,
              message: `No engine host attached within ${Duration.format(Duration.fromInputUnsafe(readyTimeout))}; the browser will reschedule the sync`,
            })
          ),
      })
    )
  );

  const handle = (event: SyncEvent): Promise<FlushOutcome> =>
    HostSlot.edge.runPromise(
      whenAttached.pipe(
        Effect.tapError((error) =>
          Effect.logDebug(
            event.lastChance === true
              ? `${error.message} (the browser's last chance; the journal flushes on the next connectivity signal)`
              : error.message
          )
        ),
        Effect.flatMap(({ flush: run, services }) =>
          run.pipe(
            Effect.tapError((error) =>
              Predicate.isTagged(error, "TransportError") ||
              Predicate.isTagged(error, "UploadsUnfinished")
                ? Effect.logDebug(
                    event.lastChance === true
                      ? "Background Sync flush failed on its last chance; the journal flushes on the next connectivity signal"
                      : "Background Sync flush failed; the browser will reschedule it",
                    error
                  )
                : Predicate.isTagged(error, "SyncRejectedError")
                  ? Effect.logWarning("Background Sync flush was refused by the sync server", error)
                  : Effect.logWarning("Background Sync flush failed on the store", error)
            ),
            Effect.provideContext(services)
          )
        )
      )
    );

  const listener = (event: SyncEvent): void => {
    // Not ours: leave the event alone so its owner decides its outcome.
    if (event.tag !== tag) return;
    event.waitUntil(handle(event));
  };
  scope.addEventListener?.("sync", listener);

  const registration = Effect.sync(() => scope.registration);
  const serve: Listener["serve"] = Effect.fn("legation-browser/BackgroundSync.serve")(function* (
    engine,
    serveOptions = {}
  ) {
    const entry: Attached = {
      flush: flush(engine, {
        identity: options.identity,
        ...Defined.fields({ attachments: serveOptions.attachments, open: serveOptions.open }),
      }),
      services: yield* Effect.context(),
    };
    yield* attached.attach(entry);
    if (options.registerOnJournal !== false) {
      yield* registerOnJournal(engine, {
        tag,
        registration,
        ...Defined.fields({ offline: options.offline, open: serveOptions.open }),
      });
    }
  });

  return { tag, serve };
};
