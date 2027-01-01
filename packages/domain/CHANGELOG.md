# @thomasfosterau/legation-domain

## 0.22.0

### Patch Changes

- @thomasfosterau/legation@0.22.0

## 0.21.0

### Minor Changes

- b080825: Send commands through an Alchemy Domain aggregate's client on the server: `Commands.make` takes the aggregate as `client`, so the views and policies of a model hosted by effect-domain's `DomainPlatform` run and commit with each mutation, and the rows written are those of the state they leave.

### Patch Changes

- fb0b075: Accept effect-domain 0.3 as well as 0.2.
- @thomasfosterau/legation@0.21.0

## 0.20.0

### Patch Changes

- db19925: Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.
- Updated dependencies [3a2f81b]
- Updated dependencies [303ebb3]
- Updated dependencies [db19925]
  - @thomasfosterau/legation@0.20.0

## 0.19.0

### Patch Changes

- 62d9508: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [be9ed13]
- Updated dependencies [62d9508]
  - @thomasfosterau/legation@0.19.0

## 0.18.0

### Patch Changes

- 36ef452: Sync a named query whose `Exists` nests in another, or crosses an `Edge.through`, on the client. Its pull was refused (`"Exists" is not allowed in a client predicate`), and every other subscription's pull with it.

  The client asks for the rows the outer `Exists` tests without the inner one, and applies both itself, so it also syncs the outer rows that only the inner one rules out: for a join, every link row the user may read. Where those are too many, leave out the query's `local` half. `Predicate.widenExists` is the rewrite it uses.

- Updated dependencies [f64cf67]
- Updated dependencies [deab4e3]
- Updated dependencies [f07e980]
- Updated dependencies [da69161]
- Updated dependencies [e683772]
- Updated dependencies [19fdd84]
- Updated dependencies [b72b3bf]
- Updated dependencies [36ef452]
- Updated dependencies [6bbf1d7]
- Updated dependencies [ff97a2d]
- Updated dependencies [4a27644]
- Updated dependencies [f5a2a12]
- Updated dependencies [b0c6c14]
- Updated dependencies [694c9cf]
- Updated dependencies [2c2bd41]
- Updated dependencies [75ae208]
- Updated dependencies [5fe5633]
  - @thomasfosterau/legation@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies [6947514]
- Updated dependencies [5d5efa1]
- Updated dependencies [307bd50]
  - @thomasfosterau/legation@0.17.0

## 0.16.0

### Patch Changes

- 7490c52: First release: `@thomasfosterau/effect-domain` types, reads and commands as collections, subsets and mutations.
- Updated dependencies [06ba54f]
- Updated dependencies [632ef6f]
- Updated dependencies [60610fe]
- Updated dependencies [555624c]
- Updated dependencies [79dea71]
- Updated dependencies [f36ef19]
- Updated dependencies [b7345c4]
- Updated dependencies [247522e]
- Updated dependencies [a05205f]
- Updated dependencies [7fe6aa8]
- Updated dependencies [aec66c7]
  - @thomasfosterau/legation@0.16.0
