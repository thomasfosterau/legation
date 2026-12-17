using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Legation.Client;

/// <summary>
/// The <c>effect/rpc</c> envelope with NDJSON serialization (<c>RpcSerialization.layerNdjson</c>):
/// one JSON object per line. The client sends <c>Request</c>, <c>Ack</c>, <c>Interrupt</c> and
/// <c>Ping</c>; the server answers <c>Chunk</c> (a stream's values), <c>Exit</c> (a call's end),
/// <c>Defect</c>, <c>Pong</c> and <c>ClientProtocolError</c>.
/// </summary>
public static class RpcCodec
{
    /// <summary>The media type of the NDJSON serialization.</summary>
    public const string ContentType = "application/x-ndjson";

    /// <summary>A <c>Request</c> line calling <paramref name="tag"/> with <paramref name="payload"/>.</summary>
    public static string Request(string id, string tag, JsonNode? payload) =>
        Line(new JsonObject
        {
            ["_tag"] = "Request",
            ["id"] = id,
            ["tag"] = tag,
            ["payload"] = payload,
            ["headers"] = new JsonArray(),
        });

    /// <summary>An <c>Ack</c> line: lets a streaming call send its next chunk.</summary>
    public static string Ack(string requestId) =>
        Line(new JsonObject { ["_tag"] = "Ack", ["requestId"] = requestId });

    /// <summary>An <c>Interrupt</c> line: cancels a running call.</summary>
    public static string Interrupt(string requestId) =>
        Line(new JsonObject { ["_tag"] = "Interrupt", ["requestId"] = requestId, ["interruptors"] = new JsonArray() });

    /// <summary>A keep-alive <c>Ping</c> line.</summary>
    public static string Ping() => Line(new JsonObject { ["_tag"] = "Ping" });

    private static string Line(JsonObject message) => message.ToJsonString() + "\n";

    /// <summary>Parses every non-empty line of an NDJSON body.</summary>
    public static IEnumerable<JsonObject> ParseLines(string body)
    {
        foreach (var line in body.Split('\n'))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            yield return JsonNode.Parse(line) as JsonObject
                ?? throw new ProtocolException($"expected a JSON object per line, got {Truncate(line)}");
        }
    }

    /// <summary>
    /// The value of a successful <c>Exit</c>, or the exception its failure maps to: a
    /// <see cref="VersionNotSupportedException"/> for the server's version verdict, a
    /// <see cref="SyncRejectedException"/> for its refusal, else a
    /// <see cref="SyncTransportException"/> (a <c>SyncRpcError</c>, a defect or an interruption).
    /// </summary>
    public static JsonNode? ExitValue(JsonObject exitMessage)
    {
        var exit = exitMessage["exit"] as JsonObject
            ?? throw new ProtocolException("an Exit without an exit");
        var tag = (string?)exit["_tag"];
        if (tag == "Success") return exit["value"];
        if (tag != "Failure") throw new ProtocolException($"unknown exit tag {tag}");
        throw FailureException(exit["cause"] as JsonArray ?? []);
    }

    /// <summary>The exception a failure's cause maps to (see <see cref="ExitValue"/>).</summary>
    public static Exception FailureException(JsonArray cause)
    {
        foreach (var reason in cause.OfType<JsonObject>())
        {
            if ((string?)reason["_tag"] != "Fail") continue;
            var error = reason["error"] as JsonObject;
            var message = (string?)error?["message"] ?? "the sync call failed";
            return (error is null ? null : TypedError(error, message)) ?? new SyncTransportException(message);
        }
        // A Die or an Interrupt: the server never sends a defect's detail (RpcTransport.served).
        return new SyncTransportException("the sync server failed to handle the request");
    }

    /// <summary>
    /// The typed error in a non-2xx answer's body, if it carries one: the Alchemy room answers a
    /// refusal with 400, 401, 403, 500 or 503 and a <c>SyncRejectedError</c> body
    /// (<c>{"_tag":…,"reason":…,"error":"…"}</c>), and a version verdict with 409.
    /// </summary>
    public static Exception? HttpError(string body)
    {
        JsonObject? value;
        try
        {
            value = JsonNode.Parse(body) as JsonObject;
        }
        catch (JsonException)
        {
            return null;
        }
        if (value is null) return null;
        var message = (value["error"] as JsonValue)?.TryGetValue<string>(out var error) == true ? error
            : (value["message"] as JsonValue)?.TryGetValue<string>(out var text) == true ? text
            : body;
        return TypedError(value, message);
    }

    private static Exception? TypedError(JsonObject error, string message) =>
        ((error["_tag"] as JsonValue)?.TryGetValue<string>(out var tag) == true ? tag : null) switch
        {
            "VersionNotSupportedError" => new VersionNotSupportedException(
                message,
                (error["schemaVersion"] as JsonValue)?.TryGetValue<string>(out var version) == true ? version : null),
            // An unknown reason from a newer server is treated as permanent.
            "SyncRejectedError" => new SyncRejectedException(
                (error["reason"] as JsonValue)?.TryGetValue<string>(out var reason) == true
                    && Enum.TryParse<SyncRejectionReason>(reason, ignoreCase: false, out var parsed)
                    && Enum.IsDefined(parsed)
                    ? parsed
                    : SyncRejectionReason.Internal,
                message),
            _ => null,
        };

    private static string Truncate(string text) =>
        text.Length <= 80 ? text : new StringBuilder(text, 0, 80, 83).Append("...").ToString();
}
