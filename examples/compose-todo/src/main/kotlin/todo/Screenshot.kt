package todo

import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.unit.Density
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.jetbrains.skia.EncodedImageFormat
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

/**
 * Headless check: sync a few todos through the real server, render [App] to a
 * PNG, then go offline, write, and render again with the pending journal.
 */
fun main(args: Array<String>) = runBlocking {
    val out = Path.of(args.firstOrNull() ?: "screenshot.png")
    val (client, network) = makeClient(Files.createTempFile("replica", ".json").also { Files.delete(it) })
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    client.start(scope)
    val pin = client.subscribe(Filter.All.subset)
    val now = System.currentTimeMillis().toDouble()
    listOf("Sketch the Kotlin port" to true, "Sync against the Node server" to true, "Bind reads to Compose" to false)
        .forEachIndexed { i, (title, done) -> client.mutate(SetTodo, Todo(UUID.randomUUID().toString(), title, done, now + i)) }
    withTimeout(10_000) { client.pending.first { it.isEmpty() } }
    render(client, network, out)

    network.online = false
    client.mutate(SetTodo, Todo(UUID.randomUUID().toString(), "Written offline", false, now + 10))
    render(client, network, out.resolveSibling(out.fileName.toString().replace(".png", "-offline.png")))
    pin.close()
    scope.cancel()
    println("rows=${client.snapshot(Filter.All.subset).size} pending=${client.pending.value.size}")
}

private fun render(client: legation.LegationClient, network: legation.SwitchableTransport, out: Path) {
    val scene = ImageComposeScene(560 * 2, 720 * 2, Density(2f)) { App(client, network) }
    scene.render(0)
    val image = scene.render(1_000_000_000)
    Files.write(out, image.encodeToData(EncodedImageFormat.PNG)!!.bytes)
    scene.close()
    println("wrote $out")
}
