package legation.compose

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
import legation.ConnectionStatus
import legation.LegationClient
import legation.Mutation
import legation.LegationJson
import legation.Row
import legation.Subset
import kotlinx.serialization.KSerializer

/**
 * A live read for Compose: pins [subset] while the composable is in the
 * composition (so the server syncs it) and recomposes on every change to its
 * rows, optimistic writes included. The first frame reads the replica as it
 * is, so a persisted replica renders before any network round trip.
 */
@Composable
fun <T> LegationClient.rememberQuery(subset: Subset, serializer: KSerializer<T>): State<List<T>> {
    DisposableEffect(this, subset) {
        val pin = subscribe(subset)
        onDispose { pin.close() }
    }
    val flow = remember(this, subset, serializer) { query(subset, serializer) }
    val initial = remember(this, subset, serializer) {
        snapshot(subset).map { LegationJson.decodeFromJsonElement(serializer, it.value) }
    }
    return flow.collectAsState(initial)
}

/** [rememberQuery] over untyped rows. */
@Composable
fun LegationClient.rememberRows(subset: Subset): State<List<Row>> {
    DisposableEffect(this, subset) {
        val pin = subscribe(subset)
        onDispose { pin.close() }
    }
    val flow = remember(this, subset) { query(subset) }
    return flow.collectAsState(remember(this, subset) { snapshot(subset) })
}

/** The unconfirmed journal, as state. */
@Composable
fun LegationClient.rememberPending(): State<List<Mutation>> = pending.collectAsState()

/** The sync connection's status, as state. */
@Composable
fun LegationClient.rememberStatus(): State<ConnectionStatus> = status.collectAsState()
