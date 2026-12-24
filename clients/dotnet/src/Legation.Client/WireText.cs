using System.Text;

namespace Legation.Client;

/// <summary>
/// Makes JSON from the server safe to read. Its strings and nesting come from other users'
/// rows, and JavaScript writes two things <c>System.Text.Json</c> throws on: a string holding
/// half a surrogate pair, and a value nested deeper than the reader's limit. One such row
/// must not cost a client the rest of its sync.
/// </summary>
internal static class WireText
{
    /// <summary>How deep a value may nest before it is dropped.</summary>
    internal const int DepthLimit = 256;

    /// <summary>The reader's and writer's own limit: room for a value of <see cref="DepthLimit"/> inside an envelope.</summary>
    internal const int ReaderDepth = DepthLimit * 2;

    /// <summary>
    /// <paramref name="json"/> with each unpaired surrogate escape as <c>\ufffd</c>, as any UTF-8
    /// encoder writes it, and each value nested past <see cref="DepthLimit"/> as <c>null</c>.
    /// </summary>
    internal static string Clean(string json)
    {
        StringBuilder? output = null;
        var copied = 0;
        var depth = 0;
        var inString = false;

        void Replace(int from, int to, string with)
        {
            output ??= new StringBuilder(json.Length);
            output.Append(json, copied, from - copied).Append(with);
            copied = to;
        }

        var deep = 0;
        for (var i = 0; i < json.Length; i++)
        {
            var c = json[i];
            if (inString)
            {
                if (c == '"') inString = false;
                if (c != '\\') continue;
                var unit = EscapedUnit(json, i);
                if (unit < 0 || !char.IsSurrogate((char)unit))
                {
                    i++;
                    continue;
                }
                var next = EscapedUnit(json, i + 6);
                var paired = next >= 0 && char.IsSurrogatePair((char)unit, (char)next);
                // Inside a value already being dropped there is nothing to repair.
                if (!paired && depth <= DepthLimit) Replace(i, i + 6, "\\ufffd");
                i += paired ? 11 : 5;
            }
            else if (c == '"')
            {
                inString = true;
            }
            else if (c is '{' or '[')
            {
                if (++depth == DepthLimit + 1) deep = i;
            }
            else if (c is '}' or ']')
            {
                if (depth-- == DepthLimit + 1) Replace(deep, i + 1, "null");
            }
        }
        return output is null ? json : output.Append(json, copied, json.Length - copied).ToString();
    }

    /// <summary>The UTF-16 unit a <c>\uXXXX</c> escape at <paramref name="at"/> names, or -1 when there is none.</summary>
    private static int EscapedUnit(string json, int at) =>
        at + 6 <= json.Length && json[at] == '\\' && json[at + 1] == 'u'
            && int.TryParse(json.AsSpan(at + 2, 4), System.Globalization.NumberStyles.AllowHexSpecifier, System.Globalization.CultureInfo.InvariantCulture, out var unit)
            ? unit
            : -1;
}
