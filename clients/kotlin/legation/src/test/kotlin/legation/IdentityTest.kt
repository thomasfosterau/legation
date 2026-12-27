package legation

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

private val todos = Subset("todos")
private fun todo(id: String) = Todo(id, id, false, 1.0)

/** A device two people use, one after the other. */
class IdentityTest {
    private val server = FakeServer()
    private val store = MemoryClientStore()
    private fun open(identity: String?) = LegationClient(server, store, listOf(setTodo), "g", identity = identity)

    @Test
    fun theNextUserGetsNeitherTheRowsNorTheUnsentWrites() = runTest {
        val alice = open("alice")
        alice.mutate(setTodo, todo("synced"))
        alice.syncOnce()
        server.online = false
        alice.mutate(setTodo, todo("unsent"))
        val bob = open("bob")
        assertEquals(emptyList(), bob.snapshot(todos))
        assertEquals(emptyList(), bob.pending.value)
        assertNotEquals(alice.clientId, bob.clientId)

        server.online = true
        bob.syncOnce()
        assertEquals(setOf("synced"), server.rows.keys)

        val back = open("alice")
        assertEquals(listOf("unsent"), back.snapshot(todos).map { it.id })
        back.syncOnce()
        assertEquals(setOf("synced", "unsent"), server.rows.keys)
        assertEquals(emptyList(), back.pending.value)
    }

    @Test
    fun aReplicaThatNamesNobodyIsNotTakenForTheFirstUserToAsk() = runTest {
        server.online = false
        open(null).mutate(setTodo, todo("whose?"))
        assertEquals(emptyList(), open("alice").snapshot(todos))
        // Left alone when the app doesn't say who it is for.
        assertEquals("alice", open(null).identity)
    }

    @Test
    fun aPullTheResetOvertakesIsNotAppliedForTheNextUser() = runTest {
        val pulling = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
        val slow = object : SyncTransport by server {
            override suspend fun pull(request: PullRequest): PullResponse = server.pull(request).also { pulling.complete(Unit); gate.await() }
        }
        server.rows["hers"] = LegationJson.encodeToJsonElement(Todo.serializer(), todo("hers")).jsonObject
        val client = LegationClient(slow, store, listOf(setTodo), "g", identity = "alice")
        val sync = async { client.syncOnce() }
        pulling.await()
        client.reset("bob", server)
        gate.complete(Unit)
        sync.await()
        assertEquals(emptyList(), client.snapshot(todos))
        assertEquals(null, store.load()!!.cookie)
    }

    @Test
    fun aResetRestartsALoopThatARefusalStopped() = runTest {
        val refusing = object : SyncTransport by server {
            override suspend fun pull(request: PullRequest): PullResponse =
                throw SyncRejectedException(SyncRejectedReason.Unauthorized, "signed out")
        }
        val client = LegationClient(refusing, store, listOf(setTodo), "g", identity = "alice")
        client.start(backgroundScope)
        client.status.first { it == ConnectionStatus.Disconnected }
        client.reset("bob", server)
        client.status.first { it == ConnectionStatus.Connected }
    }
}
