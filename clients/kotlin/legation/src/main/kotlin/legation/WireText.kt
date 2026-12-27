package legation

/**
 * Makes JSON from the server safe to read and to store. Its strings and nesting
 * come from other users' rows, and a JavaScript client writes two things that
 * break this one: a string holding half a surrogate pair, which has no UTF-8
 * form, and a value nested deep enough to exhaust the stack. One such row must
 * not cost a client the rest of its sync.
 */
internal object WireText {
    /** How deep a value may nest before it is dropped. */
    const val DEPTH_LIMIT = 256

    private const val REPLACEMENT = "\\ufffd"

    /**
     * One JSON text, with each unpaired surrogate as U+FFFD, as any UTF-8 encoder
     * writes it, and each value nested past [DEPTH_LIMIT] as `null`.
     */
    fun clean(json: String): String {
        val out = StringBuilder(json.length)
        var copied = 0
        var depth = 0
        var deep = 0
        var inString = false
        fun replace(from: Int, to: Int, with: String) {
            out.append(json, copied, from).append(with)
            copied = to
        }
        var i = 0
        while (i < json.length) {
            val c = json[i]
            if (inString) {
                if (c == '\\') {
                    val unit = escapedUnit(json, i)
                    if (unit == null || !unit.isSurrogate()) {
                        i += 2
                        continue
                    }
                    val next = escapedUnit(json, i + 6)
                    val paired = next != null && Character.isSurrogatePair(unit, next)
                    // Inside a value already being dropped there is nothing to repair.
                    if (!paired && depth <= DEPTH_LIMIT) replace(i, i + 6, REPLACEMENT)
                    i += if (paired) 12 else 6
                    continue
                }
                if (c == '"') inString = false
            } else when (c) {
                '"' -> inString = true
                '{', '[' -> if (++depth == DEPTH_LIMIT + 1) deep = i
                '}', ']' -> if (depth-- == DEPTH_LIMIT + 1) replace(deep, i + 1, "null")
            }
            i++
        }
        return wellFormed(if (copied == 0) json else out.append(json, copied, json.length).toString())
    }

    /** [text] with each unpaired surrogate as U+FFFD. */
    fun wellFormed(text: String): String {
        var out: StringBuilder? = null
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()) {
                i += 2
                continue
            }
            if (c.isSurrogate()) out = (out ?: StringBuilder(text)).apply { setCharAt(i, '\ufffd') }
            i++
        }
        return out?.toString() ?: text
    }

    /** The UTF-16 unit a `\uXXXX` escape at [at] names, if there is one. */
    private fun escapedUnit(json: String, at: Int): Char? =
        if (at + 6 <= json.length && json[at] == '\\' && json[at + 1] == 'u') {
            json.substring(at + 2, at + 6).takeIf { hex -> hex.all { it.digitToIntOrNull(16) != null } }?.toInt(16)?.toChar()
        } else {
            null
        }
}
