package legation

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** A mutator's optimistic body's view of the replica. */
class WriteTransaction internal constructor(private val rows: MutableMap<String, MutableMap<String, JsonObject>>) {
    fun get(collection: String, id: String): JsonObject? = rows[collection]?.get(id)
    fun put(collection: String, id: String, value: JsonObject) { rows.getOrPut(collection) { mutableMapOf() }[id] = value }
    fun del(collection: String, id: String) { rows[collection]?.remove(id) }
}

/**
 * A named mutator: its args' serializer and its optimistic body. The body runs
 * when the mutation is issued and again on every rebase, so it must be
 * deterministic and idempotent; the server's handler is the authority.
 */
class MutatorDef<A>(
    val name: String,
    val args: KSerializer<A>,
    val body: WriteTransaction.(A) -> Unit,
) {
    internal fun run(tx: WriteTransaction, args: JsonElement) = tx.body(LegationJson.decodeFromJsonElement(this.args, args))
}

enum class ConnectionStatus { Connecting, Connected, Disconnected, UpdateNeeded }

/**
 * A native Legation client: a persisted replica of the server's rows for the
 * subscribed subsets, an optimistic overlay of pending mutations replayed on
 * top (rebase), and a sync loop that pushes the journal and pulls patches,
 * woken by mutations, pokes, a timer and retries.
 */
class LegationClient(
    private val transport: SyncTransport,
    private val store: ClientStore,
    mutators: List<MutatorDef<*>>,
    clientGroupId: String? = null,
    private val schemaVersion: String? = null,
    private val pullInterval: Duration = 30.seconds,
    private val clock: () -> Double = { System.currentTimeMillis().toDouble() },
) {
    private val mutators = mutators.associateBy { it.name }
    private val lock = Mutex()
    private var state: ClientSnapshot = store.load()
        ?: ClientSnapshot(clientGroupId = clientGroupId ?: UUID.randomUUID().toString(), clientId = UUID.randomUUID().toString())

    private val subscriptions = MutableStateFlow<Map<Subset, Int>>(emptyMap())
    private val wake = Channel<Unit>(Channel.CONFLATED)

    private val _view = MutableStateFlow(rebase(state))
    /** The optimistic replica: confirmed rows with every pending mutation replayed on top. */
    val view: StateFlow<Map<String, Map<String, JsonObject>>> = _view.asStateFlow()

    private val _pending = MutableStateFlow(state.pending)
    /** The unconfirmed journal, oldest first. */
    val pending: StateFlow<List<Mutation>> = _pending.asStateFlow()

    private val _status = MutableStateFlow(ConnectionStatus.Connecting)
    val status: StateFlow<ConnectionStatus> = _status.asStateFlow()

    private val _lastError = MutableStateFlow<Exception?>(null)
    /** The last sync failure, or null after a success. Typed: a [SyncRejectedException] keeps its reason. */
    val lastError: StateFlow<Exception?> = _lastError.asStateFlow()

    private val _rejections = MutableSharedFlow<RejectedMutation>(extraBufferCapacity = 64)
    /** Mutations the server permanently rejected; their optimistic effects are already gone. */
    val rejections: SharedFlow<RejectedMutation> = _rejections.asSharedFlow()

    val clientGroupId: String get() = state.clientGroupId
    val clientId: String get() = state.clientId

    // ─── Writes ──────────────────────────────────────────────────────────────

    /** Run [def] optimistically, journal it durably, and schedule a push. */
    suspend fun <A> mutate(def: MutatorDef<A>, args: A): Mutation {
        require(mutators[def.name] === def) { "mutator ${def.name} is not registered" }
        val mutation = lock.withLock {
            val m = Mutation(state.clientId, state.nextMutationId, def.name, LegationJson.encodeToJsonElement(def.args, args), clock())
            commit(state.copy(nextMutationId = m.mutationId + 1, pending = state.pending + m))
            m
        }
        wake.trySend(Unit)
        return mutation
    }

    // ─── Reads ───────────────────────────────────────────────────────────────

    /** Pin [subset] so the server syncs its rows into the replica; the returned handle unpins it. */
    fun subscribe(subset: Subset): AutoCloseable {
        subscriptions.update { it + (subset to (it[subset] ?: 0) + 1) }
        wake.trySend(Unit)
        return AutoCloseable {
            subscriptions.update { val n = (it[subset] ?: 1) - 1; if (n <= 0) it - subset else it + (subset to n) }
        }
    }

    /** The subset's rows in the optimistic replica, now. */
    fun snapshot(subset: Subset): List<Row> = evaluate(_view.value, subset)

    /** A live query over the optimistic replica: re-emits on every local or synced change. */
    fun query(subset: Subset): Flow<List<Row>> = view.map { evaluate(it, subset) }.distinctUntilChanged()

    /** [query], decoded with [serializer]. */
    fun <T> query(subset: Subset, serializer: KSerializer<T>): Flow<List<T>> =
        query(subset).map { rows -> rows.map { LegationJson.decodeFromJsonElement(serializer, it.value) } }

    private fun evaluate(view: Map<String, Map<String, JsonObject>>, subset: Subset): List<Row> =
        subset.apply(view[subset.collection].orEmpty().map { (id, value) -> Row(id, value) })

    // ─── Sync ────────────────────────────────────────────────────────────────

    /** Start the sync loop, the poke listener and the pull timer in [scope]. */
    fun start(scope: CoroutineScope): Job = scope.launch {
        launch { syncLoop() }
        launch { pokeLoop() }
        launch { while (true) { delay(pullInterval); wake.trySend(Unit) } }
        launch { subscriptions.collect { wake.trySend(Unit) } }
    }

    /** Wake the sync loop now (after the network returns, say). */
    fun requestSync() { wake.trySend(Unit) }

    private suspend fun syncLoop() {
        var backoff = 500L
        while (true) {
            wake.receive()
            try {
                syncOnce()
                _status.value = ConnectionStatus.Connected
                _lastError.value = null
                backoff = 500L
            } catch (e: CancellationException) {
                throw e
            } catch (e: VersionNotSupportedException) {
                // The server refused this build's schema version: no retry can succeed.
                _status.value = ConnectionStatus.UpdateNeeded
                return
            } catch (e: TransportException) {
                if (!e.isRetryable) {
                    // A permanent refusal (Unauthorized, Forbidden, Invalid, Internal):
                    // surface it as a typed failure and stop retrying.
                    _status.value = ConnectionStatus.Disconnected
                    _lastError.value = e
                    return
                }
                _status.value = ConnectionStatus.Disconnected
                _lastError.value = e
                // Retry with backoff; a mutation or poke meanwhile wakes us sooner.
                withTimeoutOrNull(backoff) { wake.receive() }
                wake.trySend(Unit)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            } catch (e: Exception) {
                _status.value = ConnectionStatus.Disconnected
                _lastError.value = e
                withTimeoutOrNull(backoff) { wake.receive() }
                wake.trySend(Unit)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
    }

    private suspend fun pokeLoop() {
        var backoff = 1_000L
        while (true) {
            try {
                transport.pokes(state.clientGroupId).collect {
                    backoff = 1_000L
                    wake.trySend(Unit)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(30_000L)
            wake.trySend(Unit) // pokes may have been missed while disconnected
        }
    }

    /** One round: push the whole journal (idempotent by mutation id), then pull. */
    suspend fun syncOnce() {
        val pending = lock.withLock { state.pending }
        if (pending.isNotEmpty()) {
            transport.push(PushRequest(state.clientGroupId, pending, schemaVersion))
        }
        val (cookie, subs) = lock.withLock { state.cookie to subscriptions.value.keys.toList() }
        val response = transport.pull(PullRequest(state.clientGroupId, cookie, subs, schemaVersion))
        lock.withLock { applyPull(response) }
    }

    private suspend fun applyPull(response: PullResponse) {
        val rows = if (response.patch.any { it is PatchOp.Clear }) mutableMapOf() else state.rows.mutable()
        for (op in response.patch) when (op) {
            is PatchOp.Put -> rows.getOrPut(op.collection) { mutableMapOf() }[op.id] = op.value
            is PatchOp.Del -> rows[op.collection]?.remove(op.id)
            PatchOp.Clear -> rows.clear()
        }
        // The pull's watermark acknowledges our mutations: their effects are now in `rows`.
        val acked = response.lastMutationIds[state.clientId] ?: 0L
        val rejected = response.rejected.orEmpty().filter { it.clientId == state.clientId }
        val confirmed = state.pending.filter { it.mutationId <= acked }
        rejected.filter { r -> confirmed.any { it.mutationId == r.mutationId } }.forEach { _rejections.tryEmit(it) }
        commit(state.copy(cookie = response.cookie, rows = rows, pending = state.pending.filter { it.mutationId > acked }))
    }

    /** Persist [next] and recompute the optimistic view. Called under [lock]. */
    private fun commit(next: ClientSnapshot) {
        store.save(next)
        state = next
        _pending.value = next.pending
        _view.value = rebase(next)
    }

    /** Confirmed rows with the journal replayed on top: the rebase. */
    private fun rebase(snapshot: ClientSnapshot): Map<String, Map<String, JsonObject>> {
        val rows = snapshot.rows.mutable()
        val tx = WriteTransaction(rows)
        for (m in snapshot.pending) {
            // An unknown mutator (a journal from another build) has no optimistic effect.
            try { mutators[m.mutator]?.run(tx, m.args) } catch (_: Exception) {}
        }
        return rows
    }

    private fun Map<String, Map<String, JsonObject>>.mutable() =
        mapValuesTo(mutableMapOf()) { (_, v) -> v.toMutableMap() }
}

private inline fun <T> MutableStateFlow<T>.update(f: (T) -> T) {
    while (true) { val prev = value; if (compareAndSet(prev, f(prev))) return }
}
