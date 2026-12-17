namespace Legation.Client;

/// <summary>A push, pull or poke stream failed to reach the server or got no usable answer. Retryable.</summary>
public class SyncTransportException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>The server answered with something the protocol does not allow. A bug on one side.</summary>
public sealed class ProtocolException(string message, Exception? inner = null)
    : SyncTransportException(message, inner);

/// <summary>The server refused this client's schema version: the app must be updated.</summary>
public sealed class VersionNotSupportedException(string message, string? schemaVersion)
    : Exception(message)
{
    /// <summary>The version the server refused, as the client sent it.</summary>
    public string? SchemaVersion { get; } = schemaVersion;
}

/// <summary>Why the server refused a request (<c>SyncRejectedReason</c> in <c>Errors.ts</c>).</summary>
public enum SyncRejectionReason
{
    /// <summary>No identity, or one the server could not verify.</summary>
    Unauthorized,

    /// <summary>The identity may not do this.</summary>
    Forbidden,

    /// <summary>The request does not decode or breaks a rule.</summary>
    Invalid,

    /// <summary>The backend failed; a retry may get past it.</summary>
    Unavailable,

    /// <summary>The server failed in a way a retry won't fix.</summary>
    Internal,
}

/// <summary>
/// The server refused the request (<c>SyncRejectedError</c>). The sync loop retries it only when
/// <see cref="Reason"/> is <see cref="SyncRejectionReason.Unavailable"/>.
/// </summary>
public sealed class SyncRejectedException(SyncRejectionReason reason, string message) : Exception(message)
{
    /// <summary>Why the server refused it.</summary>
    public SyncRejectionReason Reason { get; } = reason;

    /// <summary>Whether a later attempt may succeed.</summary>
    public bool IsRetryable => Reason == SyncRejectionReason.Unavailable;
}
