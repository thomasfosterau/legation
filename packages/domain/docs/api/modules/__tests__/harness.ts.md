---
title: harness.ts
nav_order: 2
parent: Modules
---

## harness.ts overview

An in-process world: a legation server over the reference memory backend,
whose handlers execute the fixtures' commands against effect-domain's
in-memory repositories, and clients over loopback transports that sync
only when a test pushes or pulls.

---

## Exports Grouped by Category

- [utils](#utils)
  - [makeWorld](#makeworld)
  - [named](#named)
  - [people](#people)
  - [works](#works)

---

# utils

## makeWorld

**Signature**

```ts
declare const makeWorld: () => Effect.Effect<
  { client: (group: string) => Effect.Effect<ClientEngine, never, Scope> },
  never,
  Scope
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/harness.ts#L42)

## named

**Signature**

```ts
declare const named: Array<
  | Reads.Named<
      Read<
        "PublishedWorks",
        Type<
          "Work",
          Merge<
            unknown,
            {
              readonly title: String;
              readonly status: Literals<readonly ["draft", "published"]>;
              readonly words: Finite;
              readonly author: String;
            }
          >,
          "Work",
          never
        >,
        Known<Struct.Fields>,
        Known<
          R.ReadonlyRecord<
            string,
            Computed<
              {
                readonly title: string;
                readonly words: number;
                readonly status: "draft" | "published";
                readonly author: string;
              },
              Top
            >
          >
        >
      >
    >
  | Reads.Named<
      Read<
        "LongNotes",
        Type<
          "Note",
          Merge<
            Merge<
              unknown,
              {
                readonly title: String;
                readonly status: Literals<readonly ["draft", "published"]>;
                readonly words: Finite;
                readonly author: String;
              }
            >,
            { readonly about: Option<String> }
          >,
          "Work" | "Note",
          never
        >,
        Known<{ readonly atLeast: Finite }>,
        Known<
          R.ReadonlyRecord<
            string,
            Computed<
              {
                readonly title: string;
                readonly words: number;
                readonly status: "draft" | "published";
                readonly author: string;
                readonly about: Option<string>;
              },
              Top
            >
          >
        >
      >
    >
  | Reads.Named<
      Read<
        "NotesAbout",
        Type<
          "Note",
          Merge<
            Merge<
              unknown,
              {
                readonly title: String;
                readonly status: Literals<readonly ["draft", "published"]>;
                readonly words: Finite;
                readonly author: String;
              }
            >,
            { readonly about: Option<String> }
          >,
          "Work" | "Note",
          never
        >,
        Known<{ readonly concept: String }>,
        Known<
          R.ReadonlyRecord<
            string,
            Computed<
              {
                readonly title: string;
                readonly words: number;
                readonly status: "draft" | "published";
                readonly author: string;
                readonly about: Option<string>;
              },
              Top
            >
          >
        >
      >
    >
  | Reads.Named<
      Read<
        "AuthorsOf",
        Type<
          "Person",
          Merge<unknown, { readonly name: String; readonly email: String & Roled<"sensitive"> }>,
          "Person",
          never
        >,
        Known<{ readonly status: String }>,
        Known<
          R.ReadonlyRecord<string, Computed<{ readonly name: string; readonly email: string }, Top>>
        >
      >
    >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/harness.ts#L35)

## people

**Signature**

```ts
declare const people: Commands.Commands<"Person", string, Join | Rename>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/harness.ts#L33)

## works

**Signature**

```ts
declare const works: Commands.Commands<"Work", string, DraftNote | Retitle | Publish>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/harness.ts#L32)
