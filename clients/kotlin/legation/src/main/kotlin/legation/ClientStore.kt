package legation

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption

/**
 * Everything the engine persists: the confirmed rows (the server's view as of
 * [cookie]), the pending journal, and this client's identity and sequence.
 * The layout is this prototype's own, not the browser `ClientStore`'s.
 */
@Serializable
data class ClientSnapshot(
    val clientGroupId: String,
    val clientId: String,
    val cookie: String? = null,
    val nextMutationId: Long = 1,
    /** collection → id → value. */
    val rows: Map<String, Map<String, JsonObject>> = emptyMap(),
    val pending: List<Mutation> = emptyList(),
)

/** Durable storage for one client's replica and journal. */
interface ClientStore {
    fun load(): ClientSnapshot?
    fun save(snapshot: ClientSnapshot)
}

/** Keeps nothing across restarts. */
class MemoryClientStore : ClientStore {
    @Volatile private var snapshot: ClientSnapshot? = null
    override fun load() = snapshot
    override fun save(snapshot: ClientSnapshot) { this.snapshot = snapshot }
}

/**
 * One JSON file, replaced atomically on every save. Enough for a prototype;
 * a real port wants SQLite (Room or SQLDelight) with the journal and rows in
 * separate tables so a mutation does not rewrite the whole replica.
 */
class FileClientStore(private val path: Path) : ClientStore {
    override fun load(): ClientSnapshot? =
        if (Files.exists(path)) LegationJson.decodeFromString(ClientSnapshot.serializer(), Files.readString(path)) else null

    @Synchronized
    override fun save(snapshot: ClientSnapshot) {
        path.parent?.let { Files.createDirectories(it) }
        val temp = path.resolveSibling("${path.fileName}.tmp")
        Files.writeString(temp, LegationJson.encodeToString(ClientSnapshot.serializer(), snapshot))
        Files.move(temp, path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }
}
