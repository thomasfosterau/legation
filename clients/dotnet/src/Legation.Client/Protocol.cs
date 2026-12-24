using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Legation.Client;

// The sync protocol's messages, mirroring packages/effect/src/Protocol.ts field for field.
// Values the protocol leaves open (mutator args, row values, versions) stay JsonNode.

/// <summary>One invocation of a mutator: name, args and the client's sequence number.</summary>
public sealed record Mutation(
    string ClientId,
    long MutationId,
    string Mutator,
    JsonNode? Args,
    double CreatedAt);

/// <summary>Pending mutations in journal order.</summary>
public sealed record PushRequest(
    string ClientGroupId,
    IReadOnlyList<Mutation> Mutations,
    string? SchemaVersion = null);

/// <summary>A mutation the backend permanently rejected: acknowledged, but not applied.</summary>
public sealed record RejectedMutation(string ClientId, long MutationId, string Reason);

/// <summary>The highest mutation id the backend has applied, per client id.</summary>
public sealed record PushResponse(
    IReadOnlyDictionary<string, long> LastMutationIds,
    IReadOnlyList<RejectedMutation>? Rejected = null);

/// <summary>
/// One patch operation, tagged <c>Put</c>, <c>Del</c> or <c>Clear</c>. A flat record rather
/// than a class hierarchy, so the tag may arrive anywhere in the JSON object.
/// </summary>
public sealed record PatchOp(
    [property: JsonPropertyName("_tag")] string Tag,
    string? Collection = null,
    string? Id = null,
    JsonNode? Version = null,
    JsonNode? Value = null)
{
    /// <summary>Builds a <c>Put</c>.</summary>
    public static PatchOp Put(string collection, string id, JsonNode version, JsonNode? value) =>
        new("Put", collection, id, version, value);

    /// <summary>Builds a <c>Del</c>.</summary>
    public static PatchOp Del(string collection, string id) => new("Del", collection, id);

    /// <summary>The <c>Clear</c> op, which resets the client's confirmed rows.</summary>
    public static readonly PatchOp Clear = new("Clear");
}

/// <summary>Pull request: what the client has (cookie) and wants (subsets).</summary>
public sealed record PullRequest(
    string ClientGroupId,
    string? Cookie,
    IReadOnlyList<Subset> Subscriptions,
    string? SchemaVersion = null);

/// <summary>Pull response: a patch to the new cookie plus mutation acknowledgements.</summary>
public sealed record PullResponse(
    string Cookie,
    IReadOnlyList<PatchOp> Patch,
    IReadOnlyDictionary<string, long> LastMutationIds,
    IReadOnlyList<RejectedMutation>? Rejected = null,
    IReadOnlyList<long>? Totals = null);

/// <summary>A contentless "pull soon" hint.</summary>
public sealed record Poke(string? Reason = null);

/// <summary>One <c>orderBy</c> term of a <see cref="Subset"/>: <c>asc</c> or <c>desc</c>.</summary>
public sealed record OrderBy(string Field, string Direction = "asc");

/// <summary>
/// A declarative slice of one collection: the unit a pull subscribes to. <c>Where</c> is the
/// filter grammar of packages/effect/src/Predicate.ts as JSON; build it with <see cref="Where"/>.
/// </summary>
public sealed record Subset(
    string Collection,
    JsonNode Where,
    IReadOnlyList<OrderBy> OrderBy,
    long? Limit = null,
    string? Cursor = null)
{
    /// <summary>Every row of a collection.</summary>
    public static Subset All(string collection) => new(collection, Legation.Client.Where.Always, []);
}

/// <summary>Builders for the predicate JSON a <see cref="Subset"/> carries.</summary>
public static class Where
{
    /// <summary>The predicate every row satisfies.</summary>
    public static JsonNode Always => new JsonObject { ["_tag"] = "True" };

    /// <summary><c>field op value</c>, where <c>op</c> is eq, ne, gt, gte, lt or lte.</summary>
    public static JsonNode Compare(string op, string field, JsonNode? value) =>
        new JsonObject { ["_tag"] = "Compare", ["op"] = op, ["field"] = field, ["value"] = value };

    /// <summary><c>field = value</c>.</summary>
    public static JsonNode Eq(string field, JsonNode? value) => Compare("eq", field, value);

    /// <summary>All of the predicates.</summary>
    public static JsonNode And(params JsonNode[] predicates) =>
        new JsonObject { ["_tag"] = "And", ["predicates"] = new JsonArray(predicates) };
}

/// <summary>The JSON conventions of the wire: camelCase names, absent rather than null optionals.</summary>
public static class Wire
{
    /// <summary>Serializer options matching the TypeScript schemas' encoded form.</summary>
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        AllowOutOfOrderMetadataProperties = true,
        MaxDepth = WireText.ReaderDepth,
    };

    /// <summary>
    /// Parses JSON a server or a store holds. Half a surrogate pair reads as U+FFFD and a value
    /// nested past 256 levels as null, so no row can make the replica unreadable.
    /// </summary>
    public static JsonNode? Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        return JsonNode.Parse(WireText.Clean(json), documentOptions: new JsonDocumentOptions { MaxDepth = WireText.ReaderDepth });
    }

    /// <summary>Serializes <paramref name="value"/> to a JSON node.</summary>
    public static JsonNode? ToNode<T>(T value) => JsonSerializer.SerializeToNode(value, Options);

    /// <summary>Deserializes a JSON node, failing on a null or mismatched shape.</summary>
    public static T FromNode<T>(JsonNode? node) =>
        node.Deserialize<T>(Options)
        ?? throw new ProtocolException($"expected a {typeof(T).Name}, got null");
}
