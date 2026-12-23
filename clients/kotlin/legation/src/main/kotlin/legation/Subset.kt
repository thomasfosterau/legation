package legation

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * The filter grammar (ADR-0028), mirroring `packages/effect/src/Predicate.ts`.
 * `Exists` and `InSet` are server-side only and are not modelled here.
 */
@Serializable
sealed interface Predicate {
    @Serializable
    @SerialName("True")
    data object True : Predicate

    @Serializable
    @SerialName("Compare")
    data class Compare(val op: Op, val field: String, val value: JsonPrimitive) : Predicate

    @Serializable
    @SerialName("In")
    data class In(val field: String, val values: List<JsonPrimitive>) : Predicate

    @Serializable
    @SerialName("NotIn")
    data class NotIn(val field: String, val values: List<JsonPrimitive>) : Predicate

    @Serializable
    @SerialName("IsNull")
    data class IsNull(val field: String, val negated: Boolean? = null) : Predicate

    @Serializable
    @SerialName("And")
    data class And(val predicates: List<Predicate>) : Predicate

    @Serializable
    @SerialName("Or")
    data class Or(val predicates: List<Predicate>) : Predicate

    @Serializable
    @SerialName("Not")
    data class Not(val predicate: Predicate) : Predicate

    @Serializable
    enum class Op { eq, ne, gt, gte, lt, lte }

    companion object {
        fun eq(field: String, value: Boolean) = Compare(Op.eq, field, JsonPrimitive(value))
        fun eq(field: String, value: String) = Compare(Op.eq, field, JsonPrimitive(value))
        fun eq(field: String, value: Number) = Compare(Op.eq, field, JsonPrimitive(value))
    }
}

@Serializable
data class OrderBy(val field: String, val direction: Direction = Direction.asc) {
    @Serializable
    enum class Direction { asc, desc }
}

/** A collection subset: the unit of subscription and of local query. */
@Serializable
data class Subset(
    val collection: String,
    val where: Predicate = Predicate.True,
    val orderBy: List<OrderBy> = emptyList(),
    val limit: Int? = null,
    val cursor: String? = null,
)

/** A replica row: its id and its JSON value. */
data class Row(val id: String, val value: JsonObject)

// ─── Local evaluation ────────────────────────────────────────────────────────
// Three-valued (Kleene) semantics, `null` meaning unknown, as in Predicate.evaluate.

private fun JsonElement?.isNullish() = this == null || this is JsonNull

/** Order two same-typed literals; `null` on a type mismatch. */
internal fun compareLiterals(a: JsonPrimitive, b: JsonPrimitive): Int? = when {
    a is JsonNull || b is JsonNull -> null
    a.isString && b.isString -> compareCodePoints(a.content, b.content)
    a.isString || b.isString -> null
    a.booleanOrNull != null && b.booleanOrNull != null -> a.booleanOrNull!!.compareTo(b.booleanOrNull!!)
    a.doubleOrNull != null && b.doubleOrNull != null -> a.doubleOrNull!!.compareTo(b.doubleOrNull!!)
    else -> null
}

/** Text order by Unicode code point (`COLLATE "C"`), not UTF-16 unit. */
internal fun compareCodePoints(a: String, b: String): Int {
    var i = 0
    var j = 0
    while (i < a.length && j < b.length) {
        val x = a.codePointAt(i)
        val y = b.codePointAt(j)
        if (x != y) return x.compareTo(y)
        i += Character.charCount(x)
        j += Character.charCount(y)
    }
    return (a.length - i).coerceAtMost(1) - (b.length - j).coerceAtMost(1)
}

private fun holds(op: Predicate.Op, ordered: Int) = when (op) {
    Predicate.Op.eq -> ordered == 0
    Predicate.Op.ne -> ordered != 0
    Predicate.Op.gt -> ordered > 0
    Predicate.Op.gte -> ordered >= 0
    Predicate.Op.lt -> ordered < 0
    Predicate.Op.lte -> ordered <= 0
}

private fun membership(left: JsonPrimitive, values: List<JsonPrimitive>, onMatch: Boolean): Boolean? = when {
    values.isEmpty() -> !onMatch
    values.any { compareLiterals(left, it) == 0 } -> onMatch
    values.any { it is JsonNull } -> null
    values.none { compareLiterals(left, it) != null } -> null
    else -> !onMatch
}

/** Evaluate under three-valued logic: `true`, `false`, or `null` for unknown. */
fun Predicate.evaluate(row: JsonObject): Boolean? = when (this) {
    Predicate.True -> true
    is Predicate.Compare -> {
        val left = row[field]
        if (left.isNullish() || value is JsonNull || left !is JsonPrimitive) null
        else compareLiterals(left, value)?.let { holds(op, it) }
    }
    is Predicate.In, is Predicate.NotIn -> {
        val (field, values, onMatch) =
            if (this is Predicate.In) Triple(field, values, true) else (this as Predicate.NotIn).let { Triple(it.field, it.values, false) }
        val left = row[field]
        if (values.isEmpty()) !onMatch
        else if (left.isNullish() || left !is JsonPrimitive) null
        else membership(left, values, onMatch)
    }
    is Predicate.IsNull -> row[field].isNullish() != (negated == true)
    is Predicate.And -> {
        var unknown = false
        var result: Boolean? = true
        for (p in predicates) {
            when (p.evaluate(row)) {
                false -> { result = false; break }
                null -> unknown = true
                true -> {}
            }
        }
        if (result == false) false else if (unknown) null else true
    }
    is Predicate.Or -> {
        var unknown = false
        var result: Boolean? = false
        for (p in predicates) {
            when (p.evaluate(row)) {
                true -> { result = true; break }
                null -> unknown = true
                false -> {}
            }
        }
        if (result == true) true else if (unknown) null else false
    }
    is Predicate.Not -> predicate.evaluate(row)?.not()
}

/** Whether a row satisfies the predicate (SQL `WHERE`: unknown is false). */
fun Predicate.test(row: JsonObject): Boolean = evaluate(row) == true

/** NULLs last ascending (first descending), then same-typed order, as `Subset.comparator`. */
private fun compareValues(a: JsonElement?, b: JsonElement?): Int {
    val an = a.isNullish()
    val bn = b.isNullish()
    if (an || bn) return if (an && bn) 0 else if (an) 1 else -1
    if (a is JsonPrimitive && b is JsonPrimitive) {
        compareLiterals(a, b)?.let { return it }
        return typeName(a).compareTo(typeName(b))
    }
    return 0
}

private fun typeName(p: JsonPrimitive) = when {
    p.isString -> "string"
    p.booleanOrNull != null -> "boolean"
    else -> "number"
}

/** The subset's total order: its `orderBy`, then row id by code point. */
fun Subset.comparator(): Comparator<Row> = Comparator { a, b ->
    for (term in orderBy) {
        val ordered = compareValues(a.value[term.field], b.value[term.field])
        if (ordered != 0) return@Comparator if (term.direction == OrderBy.Direction.asc) ordered else -ordered
    }
    compareCodePoints(a.id, b.id)
}

/** Filter, sort, then window (cursor, limit): `Subset.apply` in the engine. */
fun Subset.apply(rows: Collection<Row>): List<Row> {
    var result = rows.filter { where.test(it.value) }.sortedWith(comparator())
    cursor?.let { c ->
        val index = result.indexOfFirst { it.id == c }
        if (index >= 0) result = result.drop(index + 1)
    }
    limit?.let { result = result.take(it) }
    return result
}
