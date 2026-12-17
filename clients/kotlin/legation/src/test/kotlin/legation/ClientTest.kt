package legation

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

@Serializable
data class Todo(val id: String, val title: String, val done: Boolean, val createdAt: Double)

val setTodo = MutatorDef("todo/set", Todo.serializer()) { put("todos", it.id, LegationJson.encodeToJsonElement(Todo.serializer(), it).jsonObject) }

/** A server stand-in: applies pushed `todo/set`s, answers pulls with full puts. */
class FakeServer : SyncTransport {
    val rows = mutableMapOf<String, JsonObject>()
    val lastMutationIds = mutableMapOf<String, Long>()
    var online = true
    var pulls = 0

    override suspend fun push(request: PushRequest): PushResponse {
        if (!online) throw TransportException("offline")
        for (m in request.mutations) {
            if (m.mutationId <= (lastMutationIds[m.clientId] ?: 0)) continue
            val value = m.args.jsonObject
            // The server's handler differs from the optimistic body: it upper-cases the title.
            rows[value["id"]!!.toString().trim('"')] = JsonObject(value + ("title" to JsonPrimitive(value["title"].toString().trim('"').uppercase())))
            lastMutationIds[m.clientId] = m.mutationId
        }
        return PushResponse(lastMutationIds.toMap())
    }

    override suspend fun pull(request: PullRequest): PullResponse {
        if (!online) throw TransportException("offline")
        pulls++
        val patch = listOf(PatchOp.Clear) + rows.map { (id, v) -> PatchOp.Put("todos", id, JsonPrimitive(1), v) }
        return PullResponse("c$pulls", patch, lastMutationIds.toMap())
    }

    override fun pokes(clientGroupId: String): Flow<Poke> = emptyFlow()
}

class ClientTest {
    private val all = Subset("todos", orderBy = listOf(OrderBy("createdAt")))

    @Test
    fun optimisticWriteThenRebaseOntoServerResult() = runTest {
        val server = FakeServer()
        val client = LegationClient(server, MemoryClientStore(), listOf(setTodo), "g")
        server.online = false
        client.mutate(setTodo, Todo("1", "ship it", false, 1.0))
        assertEquals("ship it", client.snapshot(all).single().value["title"]!!.toString().trim('"'))
        assertFailsWith<TransportException> { client.syncOnce() }
        assertEquals(1, client.pending.value.size)

        server.online = true
        client.syncOnce()
        assertEquals(0, client.pending.value.size)
        assertEquals("SHIP IT", client.snapshot(all).single().value["title"]!!.toString().trim('"'))
    }

    @Test
    fun pendingMutationsReplayOverNewServerState() = runTest {
        val server = FakeServer()
        val client = LegationClient(server, MemoryClientStore(), listOf(setTodo), "g")
        server.online = false
        client.mutate(setTodo, Todo("1", "a", false, 1.0))
        // Another client writes row 2 meanwhile.
        server.rows["2"] = buildJsonObject { put("id", "2"); put("title", "B"); put("done", true); put("createdAt", 2.0) }
        server.online = true
        client.syncOnce()
        assertEquals(listOf("1", "2"), client.snapshot(all).map { it.id })
    }

    @Test
    fun journalSurvivesRestart() = runTest {
        val store = MemoryClientStore()
        val server = FakeServer().apply { online = false }
        LegationClient(server, store, listOf(setTodo), "g").mutate(setTodo, Todo("1", "a", false, 1.0))
        val revived = LegationClient(server, store, listOf(setTodo))
        assertEquals("g", revived.clientGroupId)
        assertEquals(1, revived.pending.value.size)
        assertEquals(1, revived.snapshot(all).size)
        val next = revived.mutate(setTodo, Todo("2", "b", false, 2.0))
        assertEquals(2, next.mutationId)
    }

    @Test
    fun predicateIsThreeValued() {
        val row = buildJsonObject { put("done", false); put("n", 3) }
        assertEquals(true, Predicate.eq("done", false).evaluate(row))
        assertNull(Predicate.eq("missing", 1).evaluate(row))
        assertNull(Predicate.eq("done", "false").evaluate(row)) // type mismatch is unknown
        assertNull(Predicate.Not(Predicate.eq("missing", 1)).evaluate(row))
        assertEquals(false, Predicate.And(listOf(Predicate.eq("missing", 1), Predicate.eq("n", 4))).evaluate(row))
        assertEquals(false, Predicate.In("n", emptyList()).evaluate(row))
    }

    @Test
    fun subsetWireShapeMatchesTheEngine() {
        val json = LegationJson.encodeToString(Subset.serializer(), Subset("todos", Predicate.eq("done", false), listOf(OrderBy("createdAt", OrderBy.Direction.desc)), limit = 10))
        assertEquals(
            """{"collection":"todos","where":{"_tag":"Compare","op":"eq","field":"done","value":false},"orderBy":[{"field":"createdAt","direction":"desc"}],"limit":10}""",
            json,
        )
        assertEquals("""{"_tag":"True"}""", LegationJson.encodeToString(Predicate.serializer(), Predicate.True))
    }

    @Test
    fun nullsSortLastAscending() {
        val rows = listOf(
            Row("a", buildJsonObject { put("k", 2) }),
            Row("b", buildJsonObject { }),
            Row("c", buildJsonObject { put("k", 1) }),
        )
        assertEquals(listOf("c", "a", "b"), Subset("t", orderBy = listOf(OrderBy("k"))).apply(rows).map { it.id })
        assertEquals(listOf("b", "a", "c"), Subset("t", orderBy = listOf(OrderBy("k", OrderBy.Direction.desc))).apply(rows).map { it.id })
    }

    @Test
    fun readsTheTypedBodyOfAnHttpError() {
        // The Alchemy room's answers to a refusal and to a version verdict.
        val forbidden = httpError("""{"_tag":"SyncRejectedError","reason":"Forbidden","error":"not yours"}""")
        assertEquals(SyncRejectionReason.Forbidden, (forbidden as SyncRejectedException).reason)
        assertEquals("not yours", forbidden.message)
        assertEquals(false, forbidden.reason.retryable)
        val version = httpError("""{"_tag":"VersionNotSupportedError","error":"update","schemaVersion":"v1"}""")
        assertEquals("v1", (version as VersionNotSupportedException).schemaVersion)
        assertNull(httpError("<html>Bad Gateway</html>"))
        assertEquals(true, SyncRejectionReason.Unavailable.retryable)
    }
}
