namespace Legation.Client;

/// <summary>
/// The carrier the engine syncs over, mirroring <c>ClientTransport</c> in
/// packages/effect/src/Transport.ts. Pull alone must keep the replica correct; pokes only
/// make it prompt.
/// </summary>
public interface ISyncTransport
{
    /// <summary>Sends pending mutations; answers the backend's per-client watermarks.</summary>
    Task<PushResponse> PushAsync(PushRequest request, CancellationToken cancellationToken);

    /// <summary>Asks for the patch from the request's cookie to the server's current state.</summary>
    Task<PullResponse> PullAsync(PullRequest request, CancellationToken cancellationToken);

    /// <summary>
    /// "Pull soon" hints for the client group, until cancelled or the connection drops (then
    /// the sequence ends or throws <see cref="SyncTransportException"/>, and the engine reconnects).
    /// </summary>
    IAsyncEnumerable<Poke> PokesAsync(string clientGroupId, CancellationToken cancellationToken);
}
