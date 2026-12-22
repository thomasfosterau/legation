import * as Arr from "effect/Array";
import * as P from "effect/Predicate";
import * as R from "effect/Record";

/** A benchmark's result row: a column per key. */
export type Row = Readonly<Record<string, string | number | boolean>>;

const line = (cells: ReadonlyArray<string>) => `| ${Arr.join(cells, " | ")} |`;

/** The rows as a Markdown table, with a column for every key any row has. */
export const markdown = (rows: ReadonlyArray<Row>): string => {
  const columns = Arr.dedupe(Arr.flatMap(rows, (row) => R.keys(row)));
  return Arr.join(
    [
      line(columns),
      line(Arr.map(columns, () => "---")),
      ...Arr.map(rows, (row) => line(Arr.map(columns, (column) => String(row[column] ?? "")))),
    ],
    "\n"
  );
};

/**
 * Print a titled result. The bench runner drops `console` output from bench files, so this
 * writes to stdout itself.
 */
export const report = (title: string, body: string | ReadonlyArray<Row>): void => {
  process.stdout.write(`\n${title}\n${P.isString(body) ? body : markdown(body)}\n`);
};
