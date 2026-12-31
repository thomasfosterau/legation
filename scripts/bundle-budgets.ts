/**
 * What each public entry costs an app, checked against `bundle-budgets.json`:
 * `gzip`, the entry's own code (dependencies are left out), and `unused`, the
 * minified bytes that stay when an app imports the entry and uses none of it.
 * `--write` records today's sizes plus headroom.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as Schema from "effect/Schema";
import { rolldown } from "vite/rolldown";

const Exports = Schema.Record(Schema.String, Schema.Unknown);
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    private: Schema.optionalKey(Schema.Boolean),
    exports: Schema.optionalKey(Exports),
    publishConfig: Schema.optionalKey(Schema.Struct({ exports: Schema.optionalKey(Exports) })),
  })
);
const Budget = Schema.Struct({ gzip: Schema.Int, unused: Schema.Int });
const Budgets = Schema.fromJsonString(Schema.Record(Schema.String, Budget));

interface Entry {
  readonly id: string;
  readonly file: string;
}

const root = fileURLToPath(new URL("../", import.meta.url));
const budgetsFile = join(root, "bundle-budgets.json");

/** Every published package's directory and its entries. */
const packages = [
  root,
  ...(existsSync(join(root, "packages"))
    ? readdirSync(join(root, "packages")).map((name) => join(root, "packages", name))
    : []),
]
  .filter((directory) => existsSync(join(directory, "package.json")))
  .map((directory) => {
    const manifest = Schema.decodeSync(Manifest)(
      readFileSync(join(directory, "package.json"), "utf8")
    );
    const exports =
      manifest.private === true ? {} : (manifest.publishConfig?.exports ?? manifest.exports ?? {});
    const entries = Object.entries(exports).flatMap(([subpath, target]): ReadonlyArray<Entry> => {
      // Whatever conditions the JavaScript file is under.
      const file = /"(\.\/[^"]+\.m?js)"/.exec(JSON.stringify(target))?.[1];
      return file === undefined
        ? []
        : [{ id: manifest.name + subpath.slice(1), file: join(directory, file) }];
    });
    return { directory, entries };
  })
  .filter(({ entries }) => entries.length > 0);

const bundle = async (code: string, sideEffects: boolean): Promise<string> => {
  const consumer = "\0consumer";
  const build = await rolldown({
    input: consumer,
    logLevel: "silent",
    external: (id) => !/^[./\0]/.test(id),
    treeshake: { moduleSideEffects: (_, external) => !external && sideEffects },
    plugins: [
      {
        name: "consumer",
        resolveId: (id) => (id === consumer ? id : undefined),
        load: (id) => (id === consumer ? code : undefined),
      },
    ],
  });
  // One chunk, so a module behind a dynamic import counts too.
  const { output } = await build.generate({ minify: true, codeSplitting: false });
  await build.close();
  return output.map((file) => (file.type === "chunk" ? file.code : "")).join("");
};

const measure = async ({ file }: Entry): Promise<typeof Budget.Type> => {
  const all = await bundle(`export * from ${JSON.stringify(file)}`, false);
  // Bundlers leave out an unused module on `"sideEffects": false` alone. Here
  // every module counts as used, as each is by some app.
  const unused = await bundle(`import ${JSON.stringify(file)}`, true);
  return {
    gzip: gzipSync(all).length,
    unused: unused.replaceAll(/import"[^"]+";?/g, "").trim().length,
  };
};

/**
 * `export * as X` turned into an object that holds the whole module: by a build
 * that bundles, or when `X` itself does `export *` from a dependency.
 */
const namespaceObjects = packages.flatMap(({ directory }) => {
  const dist = join(directory, "dist");
  return readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.m?js$/.test(file))
    .map((file) => join(dist, file))
    .filter((file) => readFileSync(file, "utf8").includes("__exportAll({"));
});

const headroom = (bytes: number): number => Math.ceil((bytes * 1.1) / 100) * 100;
const write = process.argv.includes("--write");
const budgets = existsSync(budgetsFile)
  ? Schema.decodeSync(Budgets)(readFileSync(budgetsFile, "utf8"))
  : {};
const results = await Promise.all(
  packages.flatMap(({ entries }) =>
    entries.map(async (entry) => ({ id: entry.id, ...(await measure(entry)) }))
  )
);

console.table(
  results.map(({ id, gzip, unused }) => ({
    entry: id,
    gzip,
    "gzip budget": budgets[id]?.gzip,
    unused,
    "unused budget": budgets[id]?.unused,
  }))
);

if (write) {
  const next = results.map(({ id, gzip, unused }) => [
    id,
    { gzip: headroom(gzip), unused: headroom(unused) },
  ]);
  writeFileSync(budgetsFile, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`);
}

const failures = [
  ...namespaceObjects.map((file) => `${file} keeps a whole module as a namespace object`),
  ...results.flatMap(({ id, gzip, unused }) => {
    const budget = budgets[id];
    if (write) return [];
    if (budget === undefined) return [`${id} has no budget`];
    return [
      gzip > budget.gzip && `${id} is ${gzip} B gzipped, over its ${budget.gzip} B`,
      unused > budget.unused && `${id} leaves ${unused} B when unused, over its ${budget.unused} B`,
    ].filter((failure) => failure !== false);
  }),
];
if (failures.length > 0) {
  console.error(
    `\n${failures.join("\n")}\n\nIf the growth is intended, run \`vp run bundle:budgets -- --write\` and commit bundle-budgets.json.`
  );
  process.exitCode = 1;
}
