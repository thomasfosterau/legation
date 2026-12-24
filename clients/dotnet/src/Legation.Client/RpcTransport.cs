using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Legation.Client;

/// <summary>
/// The default carrier, speaking what <c>RpcTransport.fromOrigin</c> serves: push and pull as
/// one NDJSON <c>POST</c> each to <c>/sync</c>, and the <c>pokes</c> stream over a WebSocket at
/// <c>/sync-ws</c>.
/// </summary>
public sealed class RpcTransport : ISyncTransport, IDisposable
{
    private readonly HttpClient _http;
    private readonly bool _ownsHttp;
    private readonly Uri _httpUrl;
    private readonly Uri _wsUrl;
    private long _nextRequestId;

    /// <summary>A transport to the sync server at <paramref name="origin"/>, e.g. <c>http://localhost:8787</c>.</summary>
    public RpcTransport(Uri origin, HttpClient? http = null, string httpPath = "/sync", string wsPath = "/sync-ws")
    {
        ArgumentNullException.ThrowIfNull(origin);
        _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        _ownsHttp = http is null;
        _httpUrl = new Uri(origin, httpPath);
        var ws = new UriBuilder(new Uri(origin, wsPath))
        {
            Scheme = origin.Scheme == Uri.UriSchemeHttps ? "wss" : "ws",
        };
        _wsUrl = ws.Uri;
    }

    /// <summary>Headers sent with every call, e.g. <c>authorization</c> (ADR-0035).</summary>
    public IDictionary<string, string> Headers { get; } = new Dictionary<string, string>();

    /// <inheritdoc />
    public async Task<PushResponse> PushAsync(PushRequest request, CancellationToken cancellationToken) =>
        await CallAsync<PushResponse>("push", Wire.ToNode(request), cancellationToken).ConfigureAwait(false);

    /// <inheritdoc />
    public async Task<PullResponse> PullAsync(PullRequest request, CancellationToken cancellationToken) =>
        await CallAsync<PullResponse>("pull", Wire.ToNode(request), cancellationToken).ConfigureAwait(false);

    private string NextId() => Interlocked.Increment(ref _nextRequestId).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private async Task<T> CallAsync<T>(string tag, JsonNode? payload, CancellationToken cancellationToken)
    {
        var id = NextId();
        using var message = new HttpRequestMessage(HttpMethod.Post, _httpUrl)
        {
            Content = new StringContent(RpcCodec.Request(id, tag, payload), Encoding.UTF8),
        };
        message.Content.Headers.ContentType = new MediaTypeHeaderValue(RpcCodec.ContentType);
        foreach (var (name, value) in Headers) message.Headers.TryAddWithoutValidation(name, value);

        string body;
        try
        {
            using var response = await _http.SendAsync(message, cancellationToken).ConfigureAwait(false);
            body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                // The room carrier answers a refusal with a typed body (RoomProtocol.ErrorBody).
                throw RpcCodec.ErrorBodyException(body, (int)response.StatusCode);
            }
        }
        catch (HttpRequestException error)
        {
            throw new SyncTransportException($"{tag}: {error.Message}", error);
        }
        catch (TaskCanceledException error) when (!cancellationToken.IsCancellationRequested)
        {
            throw new SyncTransportException($"{tag}: timed out", error);
        }

        return Decode(tag, () =>
        {
            foreach (var line in RpcCodec.ParseLines(body))
            {
                switch ((string?)line["_tag"])
                {
                    case "Exit" when (string?)line["requestId"] == id:
                        return Wire.FromNode<T>(RpcCodec.ExitValue(line));
                    case "Defect":
                        throw new SyncTransportException($"{tag}: the sync server failed");
                    case "ClientProtocolError":
                        throw new ProtocolException($"{tag}: {line["error"]?.ToJsonString()}");
                }
            }
            throw new ProtocolException($"{tag}: the response carried no Exit");
        });
    }

    /// <summary>Reads an answer, failing with a <see cref="ProtocolException"/> when it is not what the protocol says.</summary>
    private static T Decode<T>(string tag, Func<T> read)
    {
        try
        {
            return read();
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or FormatException or NotSupportedException)
        {
            throw new ProtocolException($"{tag}: the answer could not be read: {error.Message}", error);
        }
    }

    /// <inheritdoc />
    public async IAsyncEnumerable<Poke> PokesAsync(
        string clientGroupId,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        using var socket = new ClientWebSocket();
        foreach (var (name, value) in Headers) socket.Options.SetRequestHeader(name, value);
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        try
        {
            await socket.ConnectAsync(_wsUrl, cancellationToken).ConfigureAwait(false);
        }
        catch (WebSocketException error)
        {
            throw new SyncTransportException($"pokes: {error.Message}", error);
        }

        var id = NextId();
        await SendAsync(socket, RpcCodec.Request(id, "pokes", new JsonObject { ["clientGroupId"] = clientGroupId }), cancellationToken).ConfigureAwait(false);

        var buffer = new byte[16 * 1024];
        var pending = new StringBuilder();
        while (!cancellationToken.IsCancellationRequested)
        {
            WebSocketReceiveResult frame;
            try
            {
                frame = await socket.ReceiveAsync(buffer, cancellationToken).ConfigureAwait(false);
            }
            catch (WebSocketException error)
            {
                throw new SyncTransportException($"pokes: {error.Message}", error);
            }
            if (frame.MessageType == WebSocketMessageType.Close) yield break;
            pending.Append(Encoding.UTF8.GetString(buffer, 0, frame.Count));
            if (!frame.EndOfMessage) continue;

            var text = pending.ToString();
            pending.Clear();
            foreach (var (line, tag, requestId) in Decode("pokes", () => ReadMessages(text)))
            {
                switch (tag)
                {
                    case "Chunk" when requestId == id:
                        foreach (var poke in Decode("pokes", () => ReadPokes(line)))
                            yield return poke;
                        // The server holds the next chunk until this one is acknowledged.
                        await SendAsync(socket, RpcCodec.Ack(id), cancellationToken).ConfigureAwait(false);
                        break;
                    case "Exit" when requestId == id:
                        Decode("pokes", () => RpcCodec.ExitValue(line));
                        yield break;
                    case "Ping":
                        await SendAsync(socket, """{"_tag":"Pong"}""" + "\n", cancellationToken).ConfigureAwait(false);
                        break;
                    case "Defect":
                        throw new SyncTransportException("pokes: the sync server failed");
                }
            }
        }
    }

    private static List<(JsonObject Line, string? Tag, string? RequestId)> ReadMessages(string text) =>
        RpcCodec.ParseLines(text).Select(line => (line, (string?)line["_tag"], (string?)line["requestId"])).ToList();

    private static List<Poke> ReadPokes(JsonObject chunk) =>
        (chunk["values"] as JsonArray ?? []).Select(value => Wire.FromNode<Poke>(value ?? new JsonObject())).ToList();

    private static Task SendAsync(ClientWebSocket socket, string text, CancellationToken cancellationToken) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, cancellationToken);

    /// <inheritdoc />
    public void Dispose()
    {
        if (_ownsHttp) _http.Dispose();
    }
}
