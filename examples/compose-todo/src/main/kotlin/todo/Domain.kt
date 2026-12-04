package todo

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.jsonObject
import legation.LegationJson
import legation.MutatorDef
import legation.OrderBy
import legation.Predicate
import legation.Subset

/** A todo row: the same shape as the TypeScript todo example's `Todo`. */
@Serializable
data class Todo(val id: String, val title: String, val done: Boolean, val createdAt: Double)

@Serializable
data class RemoveArgs(val id: String)

// The optimistic bodies of the server's `todo/set` and `todo/remove`. They run
// again on every rebase, so each is idempotent: a put or delete keyed by id.
val SetTodo = MutatorDef("todo/set", Todo.serializer()) {
    put("todos", it.id, LegationJson.encodeToJsonElement(Todo.serializer(), it).jsonObject)
}
val RemoveTodo = MutatorDef("todo/remove", RemoveArgs.serializer()) { del("todos", it.id) }

val mutators = listOf(SetTodo, RemoveTodo)

enum class Filter(val label: String, val subset: Subset) {
    All("All", Subset("todos", orderBy = listOf(OrderBy("createdAt")))),
    Active("Active", Subset("todos", Predicate.eq("done", false), listOf(OrderBy("createdAt")))),
    Completed("Completed", Subset("todos", Predicate.eq("done", true), listOf(OrderBy("createdAt")))),
}
