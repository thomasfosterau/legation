package legation

import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

/** The client side of the sync protocol: the seam a native engine talks through. */
interface SyncTransport {
    suspend fun push(request: PushRequest): PushResponse
    suspend fun pull(request: PullRequest): PullResponse

    /** Pull hints. Completes or fails when the channel drops; the engine reconnects. */
    fun pokes(clientGroupId: String): Flow<Poke>
}

/** A carrier failure (network, a `SyncRpcError`, an undecodable answer): retried by the engine. */
open class TransportException(message: String, cause: Throwable? = null) : Exception(message, cause) {
    /** Carrier trouble may clear on retry. */
    open val isRetryable: Boolean = true
}

/** Why the sync server refused a push, pull or read (packages/effect/src/Errors.ts). */
enum class SyncRejectedReason(val wire: String) {
    Unauthorized("Unauthorized"),
    Forbidden("Forbidden"),
    Invalid("Invalid"),
    Unavailable("Unavailable"),
    Internal("Internal");

    companion object {
        fun fromWire(value: String?): SyncRejectedReason =
            entries.find { it.wire == value } ?: Internal
    }
}

/**
 * The server refused the request (`SyncRejectedError`): retry only when the
 * reason is [SyncRejectedReason.Unavailable]; the others fail the same way again.
 */
class SyncRejectedException(val reason: SyncRejectedReason, message: String) : TransportException(message) {
    override val isRetryable: Boolean get() = reason == SyncRejectedReason.Unavailable
}

/** The server refused this build's `schemaVersion`: the app must update. Not retryable. */
class VersionNotSupportedException(message: String, val schemaVersion: String? = null) : TransportException(message) {
    override val isRetryable: Boolean = false
}

/**
 * The default carrier, speaking `effect/rpc`'s NDJSON framing as the stock
 * `RpcServer` carriers serve it: push and pull as one `Request` line POSTed to
 * [httpUrl], answered by one `Exit` line; pokes as a streamed `Request` on the
 * WebSocket at [webSocketUrl], answered by `Chunk` lines that each need an `Ack`.
 */
class RpcTransport(
    private val httpUrl: String,
    private val webSocketUrl: String,
    private val headers: Map<String, String> = emptyMap(),
    private val client: HttpClient = HttpClient(CIO) {
        install(WebSockets)
        install(HttpTimeout) { requestTimeoutMillis = 15_000; connectTimeoutMillis = 5_000 }
    },
) : SyncTransport {
    private val ids = AtomicLong(0)

    override suspend fun push(request: PushRequest) =
        call("push", request, PushRequest.serializer(), PushResponse.serializer())

    override suspend fun pull(request: PullRequest) =
        call("pull", request, PullRequest.serializer(), PullResponse.serializer())

    private fun envelope(tag: String, payload: JsonElement, id: Long): String =
        LegationJson.encodeToString(JsonObject.serializer(), buildJsonObject {
            put("_tag", "Request")
            put("id", id.toString()) // a bigint on the server, a decimal string on the wire
            put("tag", tag)
            put("payload", payload)
            // `[name, value]` pairs, merged over the HTTP request's own headers.
            put("headers", buildJsonArray { headers.forEach { (k, v) -> add(buildJsonArray { add(k); add(v) }) } })
        }) + "\n"

    private suspend fun <I, O> call(tag: String, payload: I, input: KSerializer<I>, output: KSerializer<O>): O {
        val id = ids.incrementAndGet()
        val text = try {
            val response = client.post(httpUrl) {
                contentType(ContentType("application", "ndjson"))
                setBody(envelope(tag, LegationJson.encodeToJsonElement(input, payload), id))
            }
            val body = response.bodyAsText()
            if (!response.status.isSuccess()) {
                // The room carrier answers a refusal with a typed body (RoomProtocol.ErrorBody).
                throw decodeErrorBody(tag, body, response.status.value)
            }
            body
        } catch (e: CancellationException) {
            throw e
        } catch (e: TransportException) {
            throw e
        } catch (e: Exception) {
            throw TransportException("$tag: ${e.message}", e)
        }
        val exit = text.lineSequence().filter { it.isNotBlank() }
            .map { LegationJson.parseToJsonElement(WireText.clean(it)).jsonObject }
            .firstOrNull { it["_tag"]?.jsonPrimitive?.content == "Exit" && it["requestId"]?.jsonPrimitive?.content == id.toString() }
            ?: throw TransportException("$tag: no Exit for request $id")
        return decodeExit(tag, exit["exit"]!!.jsonObject, output)
    }

    override fun pokes(clientGroupId: String): Flow<Poke> = channelFlow {
        val id = ids.incrementAndGet()
        client.webSocket(webSocketUrl) {
            val payload = buildJsonObject { put("clientGroupId", clientGroupId) }
            send(Frame.Text(envelope("pokes", payload, id)))
            for (frame in incoming) {
                if (frame !is Frame.Text) continue
                for (line in frame.readText().lineSequence().filter { it.isNotBlank() }) {
                    val message = LegationJson.parseToJsonElement(WireText.clean(line)).jsonObject
                    when (message["_tag"]?.jsonPrimitive?.content) {
                        "Chunk" -> {
                            // The server sends the next chunk only after this Ack.
                            send(Frame.Text("""{"_tag":"Ack","requestId":"$id"}""" + "\n"))
                            message["values"]!!.jsonArray.forEach {
                                this@channelFlow.send(LegationJson.decodeFromJsonElement(Poke.serializer(), it))
                            }
                        }
                        "Exit" -> {
                            decodeExit("pokes", message["exit"]!!.jsonObject, JsonElement.serializer())
                            return@webSocket
                        }
                        "Defect" -> throw TransportException("pokes: defect ${message["defect"]}")
                        else -> {} // Pong, ClientProtocolError: ignore
                    }
                }
            }
        }
    }

    private fun <O> decodeExit(tag: String, exit: JsonObject, output: KSerializer<O>): O =
        when (exit["_tag"]?.jsonPrimitive?.content) {
            "Success" -> LegationJson.decodeFromJsonElement(output, exit["value"]!!)
            // `cause` is a flattened Cause: [{"_tag":"Fail","error":{"_tag":"SyncRpcError","message":…}}, …]
            else -> {
                val failure = exit["cause"]?.jsonArray?.firstOrNull()?.jsonObject
                val error = failure?.get("error") as? JsonObject
                val message = error?.get("message")?.jsonPrimitive?.content ?: failure.toString()
                when (error?.get("_tag")?.jsonPrimitive?.content) {
                    "VersionNotSupportedError" ->
                        throw VersionNotSupportedException(message, error["schemaVersion"]?.jsonPrimitive?.content)
                    "SyncRejectedError" ->
                        throw SyncRejectedException(SyncRejectedReason.fromWire(error["reason"]?.jsonPrimitive?.content), message)
                    else -> throw TransportException("$tag: $message")
                }
            }
        }

    /**
     * Decode a non-2xx HTTP body from the room carrier
     * (packages/alchemy-cloudflare/src/RoomProtocol.ts `ErrorBody`): a typed
     * `SyncRejectedError` or `VersionNotSupportedError` body as itself, anything
     * else as carrier trouble.
     */
    private fun decodeErrorBody(tag: String, body: String, statusCode: Int): TransportException {
        val json = try { LegationJson.parseToJsonElement(WireText.clean(body)).jsonObject } catch (_: Exception) { null }
        val message = json?.get("error")?.jsonPrimitive?.content
            ?: json?.get("message")?.jsonPrimitive?.content
            ?: "$tag: HTTP $statusCode"
        return when (json?.get("_tag")?.jsonPrimitive?.content) {
            "SyncRejectedError" ->
                SyncRejectedException(SyncRejectedReason.fromWire(json["reason"]?.jsonPrimitive?.content), message)
            "VersionNotSupportedError" ->
                VersionNotSupportedException(message, json["schemaVersion"]?.jsonPrimitive?.content)
            else -> TransportException(message)
        }
    }
}

/** Wraps a transport with a switch that makes every call fail, as the demo's offline toggle. */
class SwitchableTransport(private val inner: SyncTransport) : SyncTransport {
    @Volatile var online: Boolean = true

    private fun check() { if (!online) throw TransportException("offline") }
    override suspend fun push(request: PushRequest) = check().let { inner.push(request) }
    override suspend fun pull(request: PullRequest) = check().let { inner.pull(request) }
    override fun pokes(clientGroupId: String): Flow<Poke> = channelFlow {
        while (!online) delay(500)
        inner.pokes(clientGroupId).collect { if (online) send(it) }
    }
}
