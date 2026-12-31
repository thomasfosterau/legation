/**
 * The SQLite `ClientStore` (ADR-0042) over wa-sqlite's in-memory VFS: the shared conformance cases,
 * directly in this thread and across a `MessageChannel` as a page reaches the worker, and the same
 * cases against the IndexedDB store it stands beside.
 */
import { ClientStore } from "@thomasfosterau/legation";
import { IndexedDb } from "@effect/platform-browser";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { KeyValueStore } from "effect/persistence";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import * as IndexedDbClientStore from "../IndexedDbClientStore.js";
import * as OpfsSqliteClientStore from "../OpfsSqliteClientStore.js";
import * as OpfsSqliteWorker from "../OpfsSqliteWorker.js";
import { cases } from "./client-store-conformance.js";

/** The wasm the web build would fetch, read from the package: Node has no `fetch` for files. */
const wasmBinary = Effect.fn("wasmBinary")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFile(
    new URL(import.meta.resolve("@journeyapps/wa-sqlite/dist/wa-sqlite.wasm")).pathname
  );
});

const openMemory = Effect.fn("openMemory")(function* () {
  const binary = yield* wasmBinary();
  return yield* OpfsSqliteWorker.open({ storage: "memory", wasmBinary: binary });
});

layer(NodeFileSystem.layer)("OpfsSqliteClientStore", (withFs) => {
  describe("in the database's thread", () => {
    Array.forEach(cases, (conformance) => {
      withFs.effect(conformance.name, () =>
        Effect.scoped(
          Effect.gen(function* () {
            const database = yield* openMemory();
            yield* conformance.run(OpfsSqliteWorker.layer(database));
          })
        )
      );
    });
  });

  describe("across a MessageChannel", () => {
    /** A page's store over a fresh port to the worker listening on `control`. */
    const overChannel = Effect.fn("overChannel")(function* () {
      const control = new MessageChannel();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          control.port1.close();
          control.port2.close();
        })
      );
      yield* OpfsSqliteWorker.listen(openMemory(), control.port1);

      control.port1.start();
      return Layer.unwrap(
        Effect.sync(() => OpfsSqliteClientStore.layer(OpfsSqliteClientStore.connect(control.port2)))
      );
    });

    Array.forEach(cases, (conformance) => {
      withFs.effect(conformance.name, () =>
        Effect.scoped(Effect.flatMap(overChannel(), (open) => conformance.run(open)))
      );
    });
  });
});

describe("the memory and key-value stores (the same cases)", () => {
  Array.forEach(cases, (conformance) => {
    it.effect(`memory: ${conformance.name}`, () =>
      Effect.flatMap(ClientStore.makeMemory, (held) =>
        conformance.run(Layer.succeed(ClientStore.ClientStore)(held))
      )
    );
    it.effect(`key-value: ${conformance.name}`, () =>
      Effect.scoped(
        Effect.flatMap(Layer.build(KeyValueStore.layerMemory), (storage) =>
          conformance.run(
            ClientStore.layerKeyValue().pipe(Layer.provide(Layer.succeedContext(storage)))
          )
        )
      )
    );
  });
});

describe("IndexedDbClientStore (the same cases)", () => {
  const fakeIndexedDb = Layer.succeed(IndexedDb.IndexedDb)(
    IndexedDb.make({ indexedDB, IDBKeyRange })
  );
  Array.forEach(cases, (conformance, index) => {
    it.effect(conformance.name, () =>
      conformance.run(
        IndexedDbClientStore.layer({ database: `conformance-${index}` }).pipe(
          Layer.provide(fakeIndexedDb)
        )
      )
    );
  });
});

describe("OpfsSqliteClientStore.layer", () => {
  it.live("fails when no worker answers", () =>
    Effect.gen(function* () {
      const silent = new MessageChannel();
      const error = yield* Effect.flip(
        Layer.build(OpfsSqliteClientStore.layer(silent.port1, { connectTimeout: "10 millis" }))
      );
      silent.port1.close();
      silent.port2.close();
      expect(error.message).toContain("did not answer");
    }).pipe(Effect.scoped)
  );
});

describe("prefixEnd", () => {
  it("raises the last code point past every key under the prefix", () => {
    expect(OpfsSqliteWorker.prefixEnd("row/todo/")).toEqual(Option.some("row/todo0"));
    expect(OpfsSqliteWorker.prefixEnd("a\u{10FFFF}")).toEqual(Option.some("b"));
    expect(OpfsSqliteWorker.prefixEnd("\u{10FFFF}")).toEqual(Option.none());
    expect(OpfsSqliteWorker.prefixEnd("")).toEqual(Option.none());
  });
});
