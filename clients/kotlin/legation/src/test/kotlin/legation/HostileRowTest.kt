package legation

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID
import kotlin.io.path.createTempDirectory
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

private const val ESC = "\\u"
private val todos = Subset("todos")

/** Rows another user wrote to break this client, and files another account could read. */
class HostileRowTest {
    private val http = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply { start() }

    @AfterTest
    fun stop() = http.stop(0)

    /** A transport whose every pull is answered with [patch], as text on the wire. */
    private fun answering(patch: String): RpcTransport {
        val path = "/${UUID.randomUUID()}"
        http.createContext(path) { exchange ->
            val id = LegationJson.parseToJsonElement(exchange.requestBody.readBytes().decodeToString()).jsonObject["id"]!!.jsonPrimitive.content
            val body = """{"_tag":"Exit","requestId":"$id","exit":{"_tag":"Success","value":{"cookie":"c","patch":[$patch],"lastMutationIds":{}}}}""".encodeToByteArray()
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        return RpcTransport("http://127.0.0.1:${http.address.port}$path", "ws://unused")
    }

    private fun put(id: String, value: String) = """{"_tag":"Put","collection":"todos","id":"$id","version":1,"value":$value}"""

    @Test
    fun halfASurrogatePairIsReadAndStoredAsTheReplacementCharacter() = runTest {
        val file = createTempDirectory().resolve("replica.json")
        val client = LegationClient(answering(put("1", """{"title":"cut ${ESC}d83d","whole":"${ESC}d83d${ESC}de00 \\ud83d"}""")), FileClientStore(file), emptyList(), "g")
        client.syncOnce()
        val row = client.snapshot(todos).single().value
        assertEquals("cut \ufffd", row["title"]!!.jsonPrimitive.content)
        assertEquals("\ud83d\ude00 ${ESC}d83d", row["whole"]!!.jsonPrimitive.content)
        assertEquals(row, LegationClient(answering(""), FileClientStore(file), emptyList()).snapshot(todos).single().value)
    }

    @Test
    fun aValueNestedTooDeepIsDroppedAndTheRestOfThePullApplied() = runTest {
        val file = createTempDirectory().resolve("replica.json")
        val deep = "[".repeat(100_000) + "]".repeat(100_000)
        val client = LegationClient(answering(put("1", """{"a":$deep,"b":1}""") + "," + put("2", """{"b":2}""")), FileClientStore(file), emptyList(), "g")
        client.syncOnce()
        val saved = LegationClient(answering(""), FileClientStore(file), emptyList()).snapshot(todos)
        assertEquals(listOf("1", "2"), saved.map { it.id })
        var inner = saved[0].value["a"]!!
        while (inner is JsonArray) inner = inner.single()
        assertEquals(JsonNull, inner)
        assertEquals(JsonPrimitive(1), saved[0].value["b"])
    }

    @Test
    fun aHalfPairTypedHereIsSaved() = runTest {
        val file = createTempDirectory().resolve("replica.json")
        val client = LegationClient(FakeServer(), FileClientStore(file), listOf(setTodo), "g")
        client.mutate(setTodo, Todo("1", "cut \ud83d", false, 1.0))
        val before = client.snapshot(todos)
        assertEquals("cut \ufffd", before.single().value["title"]!!.jsonPrimitive.content)
        assertEquals(before, LegationClient(FakeServer(), FileClientStore(file), listOf(setTodo)).snapshot(todos))
    }

    @Test
    fun aRowThatDoesNotDecodeIsLeftOutAlone() = runTest {
        val server = FakeServer()
        server.rows["bad"] = buildJsonObject { put("id", 1) }
        server.rows["ok"] = buildJsonObject { put("id", "ok"); put("title", "t"); put("done", false); put("createdAt", 1.0) }
        val client = LegationClient(server, MemoryClientStore(), listOf(setTodo), "g")
        client.syncOnce()
        assertEquals(listOf("ok"), client.query(todos, Todo.serializer()).first().map { it.id })
    }

    @Test
    fun onlyThisUserCanReadTheReplica() {
        val root = createTempDirectory()
        if ("posix" !in root.fileSystem.supportedFileAttributeViews()) return
        val file = root.resolve("app/replica.json")
        val store = FileClientStore(file)
        store.save(ClientSnapshot("g", "c"))
        // One a build without this rule left behind, and a temporary file a crash did.
        Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"))
        Files.writeString(root.resolve("app/replica.json.tmp"), "cut short")
        store.save(ClientSnapshot("g", "c"))
        fun mode(path: Path) = PosixFilePermissions.toString(Files.getPosixFilePermissions(path))
        assertEquals("rwx------", mode(file.parent))
        assertEquals("rw-------", mode(file))
        assertEquals("c", store.load()!!.clientId)
    }
}
