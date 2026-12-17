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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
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
class TransportException(message: String, cause: Throwable? = null) : Exception(message, cause)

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
            if (!response.status.isSuccess()) {
                throw httpError(response.bodyAsText()) ?: TransportException("$tag: HTTP ${response.status}")
            }
            response.bodyAsText()
        } catch (e: CancellationException) {
            throw e
        } catch (e: TransportException) {
            throw e
        } catch (e: SyncRejectedException) {
            throw e
        } catch (e: VersionNotSupportedException) {
            throw e
        } catch (e: Exception) {
            throw TransportException("$tag: ${e.message}", e)
        }
        val exit = text.lineSequence().filter { it.isNotBlank() }
            .map { LegationJson.parseToJsonElement(it).jsonObject }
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
                    val message = LegationJson.parseToJsonElement(line).jsonObject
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
                throw error?.let { typedError(it, message) } ?: TransportException("$tag: $message")
            }
        }
}

/** The server refused this build's `schemaVersion`: the app must update. */
class VersionNotSupportedException(message: String, val schemaVersion: String? = null) : Exception(message)

/** Why the server refused a request (`SyncRejectedReason` in `Errors.ts`). */
enum class SyncRejectionReason {
    Unauthorized, Forbidden, Invalid, Unavailable, Internal;

    /** Only a backend failure may succeed on a retry; the others fail the same way again. */
    val retryable: Boolean get() = this == Unavailable
}

/** The server refused the request (`SyncRejectedError`). Retried only when [reason] is `Unavailable`. */
class SyncRejectedException(val reason: SyncRejectionReason, message: String) : Exception(message)

/** A typed refusal: an RPC failure's `error`, or the body of a non-2xx answer. */
internal fun typedError(error: JsonObject, message: String): Exception? =
    when (error["_tag"]?.jsonPrimitive?.content) {
        "VersionNotSupportedError" ->
            VersionNotSupportedException(message, (error["schemaVersion"] as? JsonPrimitive)?.contentOrNull)
        "SyncRejectedError" -> SyncRejectedException(
            // An unknown reason from a newer server is treated as permanent.
            SyncRejectionReason.entries.firstOrNull { it.name == (error["reason"] as? JsonPrimitive)?.contentOrNull }
                ?: SyncRejectionReason.Internal,
            message,
        )
        else -> null
    }

/**
 * The typed error in a non-2xx answer's body, if it carries one: the Alchemy
 * room answers a refusal with 400, 401, 403, 500 or 503 and a
 * `SyncRejectedError` body (`{"_tag":…,"reason":…,"error":"…"}`), and a
 * version verdict with 409.
 */
internal fun httpError(body: String): Exception? {
    val value = runCatching { LegationJson.parseToJsonElement(body) }.getOrNull() as? JsonObject ?: return null
    val message = (value["error"] as? JsonPrimitive)?.contentOrNull
        ?: (value["message"] as? JsonPrimitive)?.contentOrNull
        ?: body
    return typedError(value, message)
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
