using System.Text.Json.Nodes;

namespace Legation.Client.Tests;

public sealed class RpcCodecTests
{
    private static JsonObject Line(string json) => RpcCodec.ParseLines(json).Single();

    [Fact]
    public void A_request_is_one_ndjson_line_in_the_effect_rpc_envelope()
    {
        var line = RpcCodec.Request("7", "pull", new JsonObject { ["clientGroupId"] = "g" });
        Assert.EndsWith("\n", line, StringComparison.Ordinal);
        var parsed = Line(line);
        Assert.Equal("Request", (string?)parsed["_tag"]);
        Assert.Equal("7", (string?)parsed["id"]);
        Assert.Equal("pull", (string?)parsed["tag"]);
        Assert.Empty(parsed["headers"]!.AsArray());
    }

    [Fact]
    public void A_success_exit_answers_its_value()
    {
        var value = RpcCodec.ExitValue(Line("""{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":{"cookie":"c"}}}"""));
        Assert.Equal("c", (string?)value!["cookie"]);
    }

    [Fact]
    public void A_version_verdict_crosses_as_itself()
    {
        var error = Assert.Throws<VersionNotSupportedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"VersionNotSupportedError","schemaVersion":"v1","message":"update"}}]}}""")));
        Assert.Equal("v1", error.SchemaVersion);
    }

    [Fact]
    public void A_sync_rpc_error_or_a_defect_is_a_retryable_transport_failure()
    {
        var failed = Assert.Throws<SyncTransportException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRpcError","message":"backend down"}}]}}""")));
        Assert.Equal("backend down", failed.Message);
        Assert.True(failed.IsRetryable);
        Assert.Throws<SyncTransportException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"x"}]}}""")));
    }

    [Fact]
    public void A_sync_rejected_error_crosses_with_its_reason()
    {
        var unavailable = Assert.Throws<SyncRejectedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Unavailable","message":"backend down"}}]}}""")));
        Assert.Equal(SyncRejectedReason.Unavailable, unavailable.Reason);
        Assert.True(unavailable.IsRetryable);

        var forbidden = Assert.Throws<SyncRejectedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Forbidden","message":"denied"}}]}}""")));
        Assert.Equal(SyncRejectedReason.Forbidden, forbidden.Reason);
        Assert.False(forbidden.IsRetryable);

        Assert.False(Assert.Throws<SyncRejectedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Unauthorized","message":"no"}}]}}"""))).IsRetryable);
        Assert.False(Assert.Throws<SyncRejectedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Invalid","message":"bad"}}]}}"""))).IsRetryable);
        Assert.False(Assert.Throws<SyncRejectedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Internal","message":"oops"}}]}}"""))).IsRetryable);
    }

    [Fact]
    public void A_room_error_body_maps_to_its_typed_exception()
    {
        var refusal = RpcCodec.ErrorBodyException(
            """{"_tag":"SyncRejectedError","reason":"Forbidden","error":"the sync server denied the request"}""", 403);
        var rejected = Assert.IsType<SyncRejectedException>(refusal);
        Assert.Equal(SyncRejectedReason.Forbidden, rejected.Reason);
        Assert.False(rejected.IsRetryable);

        var version = RpcCodec.ErrorBodyException(
            """{"_tag":"VersionNotSupportedError","error":"update","schemaVersion":"v1"}""", 409);
        var versionEx = Assert.IsType<VersionNotSupportedException>(version);
        Assert.Equal("v1", versionEx.SchemaVersion);
        Assert.False(versionEx.IsRetryable);

        var plain = RpcCodec.ErrorBodyException("""{"error":"something broke"}""", 500);
        Assert.IsType<SyncTransportException>(plain);
        Assert.True(plain.IsRetryable);
    }

    [Fact]
    public void A_version_verdict_is_not_retryable()
    {
        var error = Assert.Throws<VersionNotSupportedException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"VersionNotSupportedError","schemaVersion":"v1","message":"update"}}]}}""")));
        Assert.False(error.IsRetryable);
    }

    [Fact]
    public void A_pull_response_decodes_with_its_tag_anywhere_in_each_op()
    {
        var response = Wire.FromNode<PullResponse>(JsonNode.Parse(
            """{"cookie":"3","patch":[{"_tag":"Clear"},{"collection":"todos","id":"a","version":2,"value":{"id":"a"},"_tag":"Put"},{"_tag":"Del","collection":"todos","id":"b"}],"lastMutationIds":{"c":4}}"""));
        Assert.Equal(["Clear", "Put", "Del"], response.Patch.Select(op => op.Tag));
        Assert.Equal(4, response.LastMutationIds["c"]);
        Assert.Null(response.Rejected);
    }

    [Fact]
    public void A_pull_request_omits_absent_optionals()
    {
        var json = Wire.ToNode(new PullRequest("g", null, [Subset.All("todos")]))!.ToJsonString();
        Assert.Equal("""{"clientGroupId":"g","subscriptions":[{"collection":"todos","where":{"_tag":"True"},"orderBy":[]}]}""", json);
    }
}
