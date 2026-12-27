using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Legation.Client;

/// <summary>
/// The replica in one SQLite file: the native counterpart of the browser's IndexedDB store.
/// Tables <c>meta</c> (client id, identity, cookie, last mutation id), <c>rows</c>, <c>journal</c>
/// and <c>held</c>, the journals of the users who are not signed in.
/// </summary>
public sealed class SqliteClientStore : IClientStore, IDisposable
{
    private readonly SqliteConnection _connection;

    /// <summary>Opens (creating if needed) the store at <paramref name="path"/>; <c>:memory:</c> works too.</summary>
    /// <remarks>
    /// The replica is plain text. On Unix a file created here is readable by its owner only (mode 0600, which
    /// SQLite gives its journal files too); the mode of a file that exists is left as it is.
    /// </remarks>
    public SqliteClientStore(string path)
    {
        CreatePrivate(path);
        _connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path }.ToString());
        _connection.Open();
        Execute("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS rows (
              collection TEXT NOT NULL, id TEXT NOT NULL, version TEXT, value TEXT,
              PRIMARY KEY (collection, id));
            CREATE TABLE IF NOT EXISTS journal (
              client_id TEXT NOT NULL, mutation_id INTEGER NOT NULL, mutator TEXT NOT NULL,
              args TEXT, created_at REAL NOT NULL, PRIMARY KEY (client_id, mutation_id));
            CREATE TABLE IF NOT EXISTS held (
              identity TEXT NOT NULL, client_id TEXT NOT NULL, mutation_id INTEGER NOT NULL, mutator TEXT NOT NULL,
              args TEXT, created_at REAL NOT NULL, PRIMARY KEY (client_id, mutation_id));
            """);
    }

    /// <summary>Creates the database file before SQLite does, which would let every local account read it.</summary>
    private static void CreatePrivate(string path)
    {
        if (OperatingSystem.IsWindows() || path.Length == 0 || File.Exists(path)
            || path.StartsWith(":memory:", StringComparison.Ordinal)
            || path.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
            return;
        // OpenOrCreate: another process may have created it since.
        using var _ = new FileStream(path, new FileStreamOptions
        {
            Mode = FileMode.OpenOrCreate,
            Access = FileAccess.Write,
            Share = FileShare.ReadWrite | FileShare.Delete,
            UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
        });
    }

    /// <inheritdoc />
    public ReplicaState Load()
    {
        var clientId = Meta("clientId");
        if (clientId is null)
        {
            clientId = Guid.NewGuid().ToString("N");
            SetMeta(null, "clientId", clientId);
        }
        var state = new ReplicaState
        {
            ClientId = clientId,
            Identity = Meta("identity"),
            Cookie = Meta("cookie"),
            LastMutationId = long.Parse(Meta("lastMutationId") ?? "0", System.Globalization.CultureInfo.InvariantCulture),
        };

        using (var rows = Command(null, "SELECT collection, id, version, value FROM rows"))
        using (var reader = rows.ExecuteReader())
        {
            while (reader.Read())
                state.Rows[new RowKey(reader.GetString(0), reader.GetString(1))] =
                    new StoredRow(ParseOrNull(reader, 2), ParseOrNull(reader, 3));
        }

        using (var journal = Command(null, "SELECT client_id, mutation_id, mutator, args, created_at FROM journal ORDER BY mutation_id"))
        using (var reader = journal.ExecuteReader())
        {
            while (reader.Read())
                state.Journal.Add(new Mutation(reader.GetString(0), reader.GetInt64(1), reader.GetString(2), ParseOrNull(reader, 3), reader.GetDouble(4)));
        }
        return state;
    }

    /// <inheritdoc />
    public ReplicaState Adopt(string identity)
    {
        ArgumentNullException.ThrowIfNull(identity);
        var current = Load();
        if (current.Identity == identity) return current;
        using (var tx = _connection.BeginTransaction())
        {
            Execute(tx, "INSERT INTO held SELECT $i, client_id, mutation_id, mutator, args, created_at FROM journal",
                ("$i", current.Identity ?? Replica.Unstamped));
            Execute(tx, "DELETE FROM journal");
            Execute(tx, "DELETE FROM rows");
            Execute(tx, "DELETE FROM meta WHERE key = 'cookie'");
            Execute(tx, "INSERT INTO journal SELECT client_id, mutation_id, mutator, args, created_at FROM held WHERE identity = $i",
                ("$i", identity));
            Execute(tx, "DELETE FROM held WHERE identity = $i", ("$i", identity));

            // A journal's newest entry is the last mutation its client made: pulls drop the oldest first.
            var (clientId, last) = (Guid.NewGuid().ToString("N"), 0L);
            using (var back = Command(tx, "SELECT client_id, mutation_id FROM journal ORDER BY mutation_id DESC LIMIT 1"))
            using (var reader = back.ExecuteReader())
            {
                if (reader.Read()) (clientId, last) = (reader.GetString(0), reader.GetInt64(1));
            }
            SetMeta(tx, "clientId", clientId);
            SetMeta(tx, "lastMutationId", last.ToString(System.Globalization.CultureInfo.InvariantCulture));
            SetMeta(tx, "identity", identity);
            tx.Commit();
        }
        return Load();
    }

    /// <inheritdoc />
    public void Append(Mutation mutation)
    {
        ArgumentNullException.ThrowIfNull(mutation);
        using var tx = _connection.BeginTransaction();
        using (var insert = Command(tx, "INSERT INTO journal VALUES ($c, $m, $n, $a, $t)"))
        {
            insert.Parameters.AddWithValue("$c", mutation.ClientId);
            insert.Parameters.AddWithValue("$m", mutation.MutationId);
            insert.Parameters.AddWithValue("$n", mutation.Mutator);
            insert.Parameters.AddWithValue("$a", (object?)mutation.Args?.ToJsonString() ?? DBNull.Value);
            insert.Parameters.AddWithValue("$t", mutation.CreatedAt);
            insert.ExecuteNonQuery();
        }
        SetMeta(tx, "lastMutationId", mutation.MutationId.ToString(System.Globalization.CultureInfo.InvariantCulture));
        tx.Commit();
    }

    /// <inheritdoc />
    public void CommitPull(string cookie, IReadOnlyList<PatchOp> patch, string clientId, long acknowledged)
    {
        ArgumentNullException.ThrowIfNull(patch);
        using var tx = _connection.BeginTransaction();
        foreach (var op in patch)
        {
            switch (op.Tag)
            {
                case "Clear":
                    using (var clear = Command(tx, "DELETE FROM rows")) clear.ExecuteNonQuery();
                    break;
                case "Put":
                    using (var put = Command(tx, "INSERT OR REPLACE INTO rows VALUES ($c, $i, $v, $x)"))
                    {
                        put.Parameters.AddWithValue("$c", op.Collection);
                        put.Parameters.AddWithValue("$i", op.Id);
                        put.Parameters.AddWithValue("$v", (object?)op.Version?.ToJsonString() ?? DBNull.Value);
                        put.Parameters.AddWithValue("$x", (object?)op.Value?.ToJsonString() ?? DBNull.Value);
                        put.ExecuteNonQuery();
                    }
                    break;
                case "Del":
                    using (var del = Command(tx, "DELETE FROM rows WHERE collection = $c AND id = $i"))
                    {
                        del.Parameters.AddWithValue("$c", op.Collection);
                        del.Parameters.AddWithValue("$i", op.Id);
                        del.ExecuteNonQuery();
                    }
                    break;
                default:
                    throw new ProtocolException($"unknown patch op {op.Tag}");
            }
        }
        using (var drop = Command(tx, "DELETE FROM journal WHERE client_id = $c AND mutation_id <= $m"))
        {
            drop.Parameters.AddWithValue("$c", clientId);
            drop.Parameters.AddWithValue("$m", acknowledged);
            drop.ExecuteNonQuery();
        }
        SetMeta(tx, "cookie", cookie);
        tx.Commit();
    }

    private static JsonNode? ParseOrNull(SqliteDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal) ? null : Wire.Parse(reader.GetString(ordinal));

    private string? Meta(string key)
    {
        using var select = Command(null, "SELECT value FROM meta WHERE key = $k");
        select.Parameters.AddWithValue("$k", key);
        return select.ExecuteScalar() as string;
    }

    private void SetMeta(SqliteTransaction? tx, string key, string value)
    {
        using var upsert = Command(tx, "INSERT OR REPLACE INTO meta VALUES ($k, $v)");
        upsert.Parameters.AddWithValue("$k", key);
        upsert.Parameters.AddWithValue("$v", value);
        upsert.ExecuteNonQuery();
    }

    private void Execute(string sql) => Execute(null, sql);

    private void Execute(SqliteTransaction? tx, string sql, params ReadOnlySpan<(string Name, string Value)> parameters)
    {
        using var command = Command(tx, sql);
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        command.ExecuteNonQuery();
    }

    private SqliteCommand Command(SqliteTransaction? tx, string sql)
    {
        var command = _connection.CreateCommand();
        command.CommandText = sql;
        command.Transaction = tx;
        return command;
    }

    /// <inheritdoc />
    public void Dispose() => _connection.Dispose();
}
