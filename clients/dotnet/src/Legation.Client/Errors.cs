namespace Legation.Client;

/// <summary>A push, pull or poke stream failed to reach the server or got no usable answer. Retryable.</summary>
public class SyncTransportException(string message, Exception? inner = null) : Exception(message, inner)
{
    /// <summary>Whether retrying this failure can succeed.</summary>
    public virtual bool IsRetryable => true;
}

/// <summary>The server answered with something the protocol does not allow. A bug on one side.</summary>
public sealed class ProtocolException(string message, Exception? inner = null)
    : SyncTransportException(message, inner);

/// <summary>Why the sync server refused a push, pull or read (packages/effect/src/Errors.ts).</summary>
public enum SyncRejectedReason
{
    Unauthorized,
    Forbidden,
    Invalid,
    Unavailable,
    Internal,
}

/// <summary>
/// The server refused the request (<c>SyncRejectedError</c>): retry only when the
/// reason is <see cref="SyncRejectedReason.Unavailable"/>; the others fail the same way again.
/// </summary>
public sealed class SyncRejectedException(string message, SyncRejectedReason reason)
    : SyncTransportException(message)
{
    /// <summary>Why the server refused the request.</summary>
    public SyncRejectedReason Reason { get; } = reason;

    /// <inheritdoc />
    public override bool IsRetryable => Reason == SyncRejectedReason.Unavailable;

    /// <summary>Parses a reason from its wire string; unknown values map to <see cref="SyncRejectedReason.Internal"/>.</summary>
    public static SyncRejectedReason ReasonFromWire(string? value) =>
        value switch
        {
            "Unauthorized" => SyncRejectedReason.Unauthorized,
            "Forbidden" => SyncRejectedReason.Forbidden,
            "Invalid" => SyncRejectedReason.Invalid,
            "Unavailable" => SyncRejectedReason.Unavailable,
            _ => SyncRejectedReason.Internal,
        };
}

/// <summary>The server refused this client's schema version: the app must be updated. Not retryable.</summary>
public sealed class VersionNotSupportedException(string message, string? schemaVersion)
    : SyncTransportException(message)
{
    /// <summary>The version the server refused, as the client sent it.</summary>
    public string? SchemaVersion { get; } = schemaVersion;

    /// <inheritdoc />
    public override bool IsRetryable => false;
}
