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
        Assert.Throws<SyncTransportException>(() => RpcCodec.ExitValue(Line(
            """{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"x"}]}}""")));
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
