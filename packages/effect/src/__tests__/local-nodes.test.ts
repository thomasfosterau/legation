/**
 * Local nodes (ADR-0038 §1–§2): the flag reaches the derived collection,
 * edges point from local to synced only, and a server policy refuses to
 * serve a local collection.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Authorization, Collection, Edge, LocalCollectionError, Node } from "../index.js";

const Post = Node.make("posts", { attributes: { title: Schema.String } });
const Draft = Node.make("drafts", {
  local: true,
  attributes: { body: Schema.String },
  edges: { post: Edge.one("posts", { via: "postId" }) },
});

describe("Local nodes", () => {
  it("carries the flag to the derived collection", () => {
    const graph = Node.registry([Post, Draft]);
    const local = [...graph.collections.values()].filter(Collection.isLocal);
    expect(local.map((collection) => collection.name)).toEqual(["drafts"]);
  });

  it("refuses a synced edge to a local node", () => {
    const Comment = Node.make("comments", {
      attributes: { text: Schema.String },
      edges: { draft: Edge.one("drafts", { via: "draftId" }) },
    });
    expect(() => Node.registry([Post, Draft, Comment])).toThrow(LocalCollectionError);
  });

  it("refuses a local node's many edge whose inverse is on a synced node", () => {
    const Note = Node.make("notes", {
      local: true,
      attributes: { text: Schema.String },
      edges: { posts: Edge.many("posts", { inverse: "note" }) },
    });
    const Linked = Node.make("posts", {
      attributes: { title: Schema.String },
      edges: { note: Edge.one("notes", { via: "noteId" }) },
    });
    expect(() => Node.registry([Linked, Note])).toThrow(LocalCollectionError);
  });

  it("lets a local node point at another local node", () => {
    const Folder = Node.make("folders", {
      local: true,
      attributes: { name: Schema.String },
      edges: { drafts: Edge.many("drafts", { inverse: "folder" }) },
    });
    const Filed = Node.make("drafts", {
      local: true,
      attributes: { body: Schema.String },
      edges: { folder: Edge.one("folders", { via: "folderId" }) },
    });
    expect(() => Node.registry([Folder, Filed])).not.toThrow();
  });

  it("refuses a server policy that would serve a local collection", () => {
    const graph = Node.registry([Post, Draft]);
    expect(() =>
      Authorization.policy(
        { posts: Authorization.allowAll, drafts: Authorization.allowAll },
        { collections: graph.collections }
      )
    ).toThrow(LocalCollectionError);
    const served = Authorization.policy(
      { posts: Authorization.allowAll },
      { collections: graph.collections }
    );
    const { declarations } = served;
    expect(Predicate.isSymbol(declarations) ? [] : [...(declarations?.keys() ?? [])]).toEqual([
      "posts",
    ]);
  });
});
