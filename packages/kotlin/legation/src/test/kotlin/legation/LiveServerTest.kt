package legation

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Two clients against the real sync server (`examples/native-server`): a write
 * on one reaches the other through a poke and a pull. Runs only when
 * `LEGATION_SYNC_URL` is set, e.g. `http://localhost:8787`.
 */
class LiveServerTest {
    private val base = System.getenv("LEGATION_SYNC_URL")

    @Test
    fun writeOnOneClientReachesAnother() {
        if (base == null) return
        val ws = base.replaceFirst("http", "ws")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            runBlocking {
                val a = LegationClient(RpcTransport("$base/sync", "$ws/sync-ws"), MemoryClientStore(), listOf(setTodo))
                val b = LegationClient(RpcTransport("$base/sync", "$ws/sync-ws"), MemoryClientStore(), listOf(setTodo))
                val all = Subset("todos", orderBy = listOf(OrderBy("createdAt")))
                a.subscribe(all); b.subscribe(all)
                a.start(scope); b.start(scope)
                val id = UUID.randomUUID().toString()
                a.mutate(setTodo, Todo(id, "from a", false, System.currentTimeMillis().toDouble()))
                withTimeout(10_000) {
                    b.query(all).first { rows -> rows.any { it.id == id } }
                    a.pending.first { it.isEmpty() }
                }
                assertEquals(ConnectionStatus.Connected, a.status.value)
            }
        } finally {
            scope.cancel()
        }
    }
}
