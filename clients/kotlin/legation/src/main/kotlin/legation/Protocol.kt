package legation

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * The sync protocol's messages, mirroring `packages/effect/src/Protocol.ts`.
 * Every tagged union on the wire is discriminated by `_tag`.
 */
val LegationJson: Json = Json {
    classDiscriminator = "_tag"
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
}

/** One invocation of a named mutator: sequential per client. */
@Serializable
data class Mutation(
    val clientId: String,
    val mutationId: Long,
    val mutator: String,
    val args: JsonElement,
    val createdAt: Double,
)

@Serializable
data class PushRequest(
    val clientGroupId: String,
    val mutations: List<Mutation>,
    val schemaVersion: String? = null,
)

@Serializable
data class RejectedMutation(val clientId: String, val mutationId: Long, val reason: String)

@Serializable
data class PushResponse(
    val lastMutationIds: Map<String, Long>,
    val rejected: List<RejectedMutation>? = null,
)

/** One downstream patch operation. */
@Serializable
sealed interface PatchOp {
    @Serializable
    @SerialName("Put")
    data class Put(
        val collection: String,
        val id: String,
        /** A string or a finite number. */
        val version: JsonPrimitive,
        val value: JsonObject,
    ) : PatchOp

    @Serializable
    @SerialName("Del")
    data class Del(val collection: String, val id: String) : PatchOp

    /** Reset the client's view: the server did not recognise the cookie. */
    @Serializable
    @SerialName("Clear")
    data object Clear : PatchOp
}

@Serializable
data class PullRequest(
    val clientGroupId: String,
    val cookie: String? = null,
    val subscriptions: List<Subset>,
    val schemaVersion: String? = null,
)

@Serializable
data class PullResponse(
    val cookie: String,
    val patch: List<PatchOp>,
    val lastMutationIds: Map<String, Long>,
    val rejected: List<RejectedMutation>? = null,
    val totals: List<Int>? = null,
)

/** A contentless "pull soon" hint from the pokes stream. */
@Serializable
data class Poke(val reason: String? = null)
