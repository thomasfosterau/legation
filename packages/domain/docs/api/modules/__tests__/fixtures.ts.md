---
title: fixtures.ts
nav_order: 1
parent: Modules
---

## fixtures.ts overview

A small publishing domain over every feature the adapter translates: a
subtype with fields of its own, an `Option` field, a to-one relationship
and its inverse, and a sensitive field.

---

## Exports Grouped by Category

- [utils](#utils)
  - [AuthorsOf](#authorsof)
  - [DraftNote (class)](#draftnote-class)
  - [Drafted (class)](#drafted-class)
  - [Join (class)](#join-class)
  - [Locked (class)](#locked-class)
  - [LongNotes](#longnotes)
  - [Note](#note)
  - [NotesAbout](#notesabout)
  - [People](#people)
  - [Person](#person)
  - [Publish (class)](#publish-class)
  - [Published (class)](#published-class)
  - [PublishedWorks](#publishedworks)
  - [Rename (class)](#rename-class)
  - [Retitle (class)](#retitle-class)
  - [Work](#work)
  - [Works](#works)
  - [collections](#collections)
  - [ontology](#ontology)
  - [services](#services)

---

# utils

## AuthorsOf

**Signature**

```ts
declare const AuthorsOf: Read.Read<
  "AuthorsOf",
  Type.Type<
    "Person",
    Type.Merge<
      unknown,
      { readonly name: Schema.String; readonly email: Schema.String & FieldRole.Roled<"sensitive"> }
    >,
    "Person",
    never
  >,
  Read.Known<{ readonly status: Schema.String }>,
  Read.Known<
    ReadonlyRecord<
      string,
      Read.Computed<{ readonly name: string; readonly email: string }, Schema.Top>
    >
  >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L133)

## DraftNote (class)

**Signature**

```ts
declare class DraftNote
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L53)

## Drafted (class)

**Signature**

```ts
declare class Drafted
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L42)

## Join (class)

**Signature**

```ts
declare class Join
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L103)

## Locked (class)

**Signature**

```ts
declare class Locked
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L73)

## LongNotes

**Signature**

```ts
declare const LongNotes: Read.Read<
  "LongNotes",
  Type.Type<
    "Note",
    Type.Merge<
      Type.Merge<
        unknown,
        {
          readonly title: Schema.String;
          readonly status: Schema.Literals<readonly ["draft", "published"]>;
          readonly words: Schema.Finite;
          readonly author: Schema.String;
        }
      >,
      { readonly about: Schema.Option<Schema.String> }
    >,
    "Work" | "Note",
    never
  >,
  Read.Known<{ readonly atLeast: Schema.Finite }>,
  Read.Known<
    ReadonlyRecord<
      string,
      Read.Computed<
        {
          readonly title: string;
          readonly words: number;
          readonly status: "draft" | "published";
          readonly author: string;
          readonly about: Option<string>;
        },
        Schema.Top
      >
    >
  >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L123)

## Note

**Signature**

```ts
declare const Note: Type.Type<
  "Note",
  Type.Merge<
    Type.Merge<
      unknown,
      {
        readonly title: Schema.String;
        readonly status: Schema.Literals<readonly ["draft", "published"]>;
        readonly words: Schema.Finite;
        readonly author: Schema.String;
      }
    >,
    { readonly about: Schema.Option<Schema.String> }
  >,
  "Work" | "Note",
  never
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L33)

## NotesAbout

**Signature**

```ts
declare const NotesAbout: Read.Read<
  "NotesAbout",
  Type.Type<
    "Note",
    Type.Merge<
      Type.Merge<
        unknown,
        {
          readonly title: Schema.String;
          readonly status: Schema.Literals<readonly ["draft", "published"]>;
          readonly words: Schema.Finite;
          readonly author: Schema.String;
        }
      >,
      { readonly about: Schema.Option<Schema.String> }
    >,
    "Work" | "Note",
    never
  >,
  Read.Known<{ readonly concept: Schema.String }>,
  Read.Known<
    ReadonlyRecord<
      string,
      Read.Computed<
        {
          readonly title: string;
          readonly words: number;
          readonly status: "draft" | "published";
          readonly author: string;
          readonly about: Option<string>;
        },
        Schema.Top
      >
    >
  >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L128)

## People

**Signature**

```ts
declare const People: Aggregate.Rooted<
  Type.Type<
    "Person",
    Type.Merge<
      unknown,
      { readonly name: Schema.String; readonly email: Schema.String & FieldRole.Roled<"sensitive"> }
    >,
    "Person",
    never
  >,
  Type.Type<
    "Person",
    Type.Merge<
      unknown,
      { readonly name: Schema.String; readonly email: Schema.String & FieldRole.Roled<"sensitive"> }
    >,
    "Person",
    never
  >,
  string,
  never,
  Join | Rename,
  never
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L112)

## Person

**Signature**

```ts
declare const Person: Type.Type<
  "Person",
  Type.Merge<
    unknown,
    { readonly name: Schema.String; readonly email: Schema.String & FieldRole.Roled<"sensitive"> }
  >,
  "Person",
  never
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L22)

## Publish (class)

**Signature**

```ts
declare class Publish
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L68)

## Published (class)

**Signature**

```ts
declare class Published
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L48)

## PublishedWorks

**Signature**

```ts
declare const PublishedWorks: Read.Read<
  "PublishedWorks",
  Type.Type<
    "Work",
    Type.Merge<
      unknown,
      {
        readonly title: Schema.String;
        readonly status: Schema.Literals<readonly ["draft", "published"]>;
        readonly words: Schema.Finite;
        readonly author: Schema.String;
      }
    >,
    "Work",
    never
  >,
  Read.Known<Schema.Struct.Fields>,
  Read.Known<
    ReadonlyRecord<
      string,
      Read.Computed<
        {
          readonly title: string;
          readonly words: number;
          readonly status: "draft" | "published";
          readonly author: string;
        },
        Schema.Top
      >
    >
  >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L120)

## Rename (class)

**Signature**

```ts
declare class Rename
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L107)

## Retitle (class)

**Signature**

```ts
declare class Retitle
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L62)

## Work

**Signature**

```ts
declare const Work: Type.Type<
  "Work",
  Type.Merge<
    unknown,
    {
      readonly title: Schema.String;
      readonly status: Schema.Literals<readonly ["draft", "published"]>;
      readonly words: Schema.Finite;
      readonly author: Schema.String;
    }
  >,
  "Work",
  never
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L25)

## Works

**Signature**

```ts
declare const Works: Aggregate.Rooted<
  Type.Type<
    "Work",
    Type.Merge<
      unknown,
      {
        readonly title: Schema.String;
        readonly status: Schema.Literals<readonly ["draft", "published"]>;
        readonly words: Schema.Finite;
        readonly author: Schema.String;
      }
    >,
    "Work",
    never
  >,
  | Type.Type<
      "Work",
      Type.Merge<
        unknown,
        {
          readonly title: Schema.String;
          readonly status: Schema.Literals<readonly ["draft", "published"]>;
          readonly words: Schema.Finite;
          readonly author: Schema.String;
        }
      >,
      "Work",
      never
    >
  | Type.Type<
      "Note",
      Type.Merge<
        Type.Merge<
          unknown,
          {
            readonly title: Schema.String;
            readonly status: Schema.Literals<readonly ["draft", "published"]>;
            readonly words: Schema.Finite;
            readonly author: Schema.String;
          }
        >,
        { readonly about: Schema.Option<Schema.String> }
      >,
      "Work" | "Note",
      never
    >,
  string,
  Drafted | Published,
  DraftNote | Retitle | Publish,
  Locked
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L78)

## collections

**Signature**

```ts
declare const collections: Collections.Collections;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L39)

## ontology

**Signature**

```ts
declare const ontology: Ontology.Ontology<
  | Type.Type<
      "Work",
      Type.Merge<
        unknown,
        {
          readonly title: Schema.String;
          readonly status: Schema.Literals<readonly ["draft", "published"]>;
          readonly words: Schema.Finite;
          readonly author: Schema.String;
        }
      >,
      "Work",
      never
    >
  | Type.Type<
      "Person",
      Type.Merge<
        unknown,
        {
          readonly name: Schema.String;
          readonly email: Schema.String & FieldRole.Roled<"sensitive">;
        }
      >,
      "Person",
      never
    >
  | Type.Type<
      "Note",
      Type.Merge<
        Type.Merge<
          unknown,
          {
            readonly title: Schema.String;
            readonly status: Schema.Literals<readonly ["draft", "published"]>;
            readonly words: Schema.Finite;
            readonly author: Schema.String;
          }
        >,
        { readonly about: Schema.Option<Schema.String> }
      >,
      "Work" | "Note",
      never
    >
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L38)

## services

The in-memory repositories, transaction and outbox both aggregates execute with.

**Signature**

```ts
declare const services: Layer.Layer<
  For<"Work"> | Testing.MemoryBackend | For<"Person"> | Transaction | Outbox,
  never,
  never
>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/fixtures.ts#L142)
