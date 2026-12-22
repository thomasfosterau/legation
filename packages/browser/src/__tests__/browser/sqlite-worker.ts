/**
 * The dedicated worker the probe page spawns: it owns one OPFS SQLite database, named by the
 * worker's `name`, and serves it to the ports the page connects.
 */
import wasmUrl from "@journeyapps/wa-sqlite/dist/wa-sqlite.wasm?url";
import * as Effect from "effect/Effect";
import * as OpfsSqliteWorker from "../../OpfsSqliteWorker.js";

Effect.runFork(
  Effect.scoped(
    Effect.andThen(
      OpfsSqliteWorker.listen(OpfsSqliteWorker.open({ wasmUrl, filename: self.name })),
      Effect.never
    )
  )
);
