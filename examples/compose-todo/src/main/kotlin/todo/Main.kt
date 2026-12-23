package todo

import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import legation.FileClientStore
import legation.LegationClient
import legation.RpcTransport
import legation.SwitchableTransport
import java.nio.file.Path

/** The server's origin (`SYNC_URL`, default the native server) and the replica file (first argument). */
fun makeClient(storePath: Path): Pair<LegationClient, SwitchableTransport> {
    val base = System.getenv("SYNC_URL") ?: "http://localhost:8787"
    val network = SwitchableTransport(RpcTransport("$base/sync", base.replaceFirst("http", "ws") + "/sync-ws"))
    return LegationClient(network, FileClientStore(storePath), mutators) to network
}

fun main(args: Array<String>) {
    val store = args.firstOrNull()?.let(Path::of) ?: Path.of(System.getProperty("user.home"), ".legation-compose-todo", "replica.json")
    val (client, network) = makeClient(store)
    client.start(CoroutineScope(SupervisorJob() + Dispatchers.Default))
    application {
        Window(onCloseRequest = ::exitApplication, title = "legation · Compose todo", state = rememberWindowState(width = 560.dp, height = 720.dp)) {
            App(client, network)
        }
    }
}
