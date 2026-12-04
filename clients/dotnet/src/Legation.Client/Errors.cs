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
