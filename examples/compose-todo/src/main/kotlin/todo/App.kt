package todo

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import legation.LegationClient
import legation.SwitchableTransport
import legation.compose.rememberPending
import legation.compose.rememberQuery
import legation.compose.rememberStatus
import java.util.UUID

@Composable
fun App(client: LegationClient, network: SwitchableTransport) {
    val scope = rememberCoroutineScope()
    var filter by remember { mutableStateOf(Filter.All) }
    var draft by remember { mutableStateOf("") }
    var online by remember { mutableStateOf(network.online) }

    val todos by client.rememberQuery(filter.subset, Todo.serializer())
    val active by client.rememberQuery(Filter.Active.subset, Todo.serializer())
    val pending by client.rememberPending()
    val status by client.rememberStatus()

    fun add() {
        val title = draft.trim()
        if (title.isEmpty()) return
        draft = ""
        scope.launch { client.mutate(SetTodo, Todo(UUID.randomUUID().toString(), title, false, System.currentTimeMillis().toDouble())) }
    }

    MaterialTheme {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("legation · Compose todo", style = MaterialTheme.typography.headlineSmall)
                    Spacer(Modifier.weight(1f))
                    AssistChip(onClick = {}, label = { Text(if (online) status.name else "Offline") })
                    Spacer(Modifier.width(8.dp))
                    Switch(online, onCheckedChange = {
                        online = it
                        network.online = it
                        if (it) client.requestSync()
                    })
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(draft, { draft = it }, Modifier.weight(1f), placeholder = { Text("What needs doing?") }, singleLine = true)
                    Spacer(Modifier.width(8.dp))
                    Button(onClick = ::add) { Text("Add") }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Filter.entries.forEach { f -> FilterChip(filter == f, { filter = f }, label = { Text(f.label) }) }
                    Spacer(Modifier.weight(1f))
                    Text("${active.size} active")
                }
                HorizontalDivider()
                LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                    items(todos, key = { it.id }) { todo ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(todo.done, { done -> scope.launch { client.mutate(SetTodo, todo.copy(done = done)) } })
                            Text(
                                todo.title,
                                Modifier.weight(1f),
                                textDecoration = if (todo.done) TextDecoration.LineThrough else null,
                            )
                            TextButton(onClick = { scope.launch { client.mutate(RemoveTodo, RemoveArgs(todo.id)) } }) { Text("Delete") }
                        }
                    }
                }
                HorizontalDivider()
                Text("Pending journal (${pending.size})", style = MaterialTheme.typography.titleSmall)
                pending.takeLast(5).forEach { Text("#${it.mutationId} ${it.mutator} ${it.args}", style = MaterialTheme.typography.bodySmall) }
            }
        }
    }
}
