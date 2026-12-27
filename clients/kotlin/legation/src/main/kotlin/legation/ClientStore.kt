package legation

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.PosixFilePermissions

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
    /** Whose replica this is: the fingerprint it was last opened or reset for. */
    val identity: String? = null,
    /** What other identities left unsent, by fingerprint, until each is back. */
    val held: Map<String, HeldWork> = emptyMap(),
) {
    /**
     * This replica for [next]. When it was another identity's, the rows and the
     * cookie go, their journal is held back for them, and [next] starts under a
     * client id of its own, or picks up what it left unsent.
     */
    internal fun adoptedBy(next: String, newClientId: () -> String): ClientSnapshot {
        if (identity == next) return this
        val left = if (pending.isEmpty()) emptyMap() else mapOf((identity ?: UNSTAMPED) to HeldWork(clientId, nextMutationId, pending))
        val back = held[next]
        return ClientSnapshot(
            clientGroupId = clientGroupId,
            clientId = back?.clientId ?: newClientId(),
            nextMutationId = back?.nextMutationId ?: 1,
            pending = back?.pending ?: emptyList(),
            identity = next,
            held = held - next + left,
        )
    }
}

/** One identity's unsent mutations, with the client id and sequence they belong to. */
@Serializable
data class HeldWork(val clientId: String, val nextMutationId: Long, val pending: List<Mutation>)

/** Whose a replica is that was written before it recorded one: nobody's. */
private const val UNSTAMPED = "@legation/unstamped"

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
 * One JSON file, replaced atomically on every save. Where the file system has
 * owners and modes, only this user can read it or a directory made for it. Enough for a prototype;
 * a real port wants SQLite (Room or SQLDelight) with the journal and rows in
 * separate tables so a mutation does not rewrite the whole replica.
 */
class FileClientStore(private val path: Path) : ClientStore {
    override fun load(): ClientSnapshot? =
        if (Files.exists(path)) LegationJson.decodeFromString(ClientSnapshot.serializer(), Files.readString(path)) else null

    @Synchronized
    override fun save(snapshot: ClientSnapshot) {
        path.parent?.let { Files.createDirectories(it, *ownerOnly("rwx------")) }
        val temp = path.resolveSibling("${path.fileName}.tmp")
        Files.deleteIfExists(temp) // a save cut short left it; made anew, so it gets the mode below
        Files.createFile(temp, *ownerOnly("rw-------"))
        // Half a surrogate pair has no UTF-8 form, and would fail every save from here on.
        Files.writeString(temp, WireText.wellFormed(LegationJson.encodeToString(ClientSnapshot.serializer(), snapshot)))
        Files.move(temp, path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    private fun ownerOnly(mode: String): Array<FileAttribute<*>> =
        if ("posix" in path.fileSystem.supportedFileAttributeViews()) {
            arrayOf(PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString(mode)))
        } else {
            emptyArray()
        }
}
