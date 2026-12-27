import { packageConfig } from "../../vite.package.ts";

// `.` is the app surface, `./internal` the engine seams for adapter authors
// (ADR-0022), `./sql` the SQL reference backend (ADR-0033), `./testing` the
// test harnesses. Each module on
// `.` also has its own PascalCase subpath (`./Node`).
export default packageConfig({
  entries: {
    index: "src/index.ts",
    internal: "src/internal.ts",
    "sql/index": "src/sql/index.ts",
    "testing/index": "src/testing/index.ts",
    Node: "src/Node.ts",
    Edge: "src/Edge.ts",
    Collection: "src/Collection.ts",
    Query: "src/Query.ts",
    Reads: "src/Reads.ts",
    Live: "src/Live.ts",
    Aggregate: "src/Aggregate.ts",
    Mutator: "src/Mutator.ts",
    Attachment: "src/Attachment.ts",
    CrudMutation: "src/CrudMutation.ts",
    StreamQuery: "src/StreamQuery.ts",
    MutationCommand: "src/MutationCommand.ts",
    Client: "src/Client.ts",
    ClientStore: "src/ClientStore.ts",
    Accounts: "src/Accounts.ts",
    Unlock: "src/Unlock.ts",
    Identity: "src/Identity.ts",
    Transport: "src/Transport.ts",
    Presence: "src/Presence.ts",
    Hydration: "src/Hydration.ts",
    ReplicaReactivity: "src/ReplicaReactivity.ts",
    Problems: "src/Problems.ts",
    ActivityLog: "src/ActivityLog.ts",
    Server: "src/Server.ts",
    Backend: "src/Backend.ts",
    MemoryBackend: "src/MemoryBackend.ts",
    Authorization: "src/Authorization.ts",
    FilterPolicy: "src/FilterPolicy.ts",
    Predicate: "src/Predicate.ts",
  },
});
