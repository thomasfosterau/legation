import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

/** A benchmark's result row: a column per key. */
export type Row = Readonly<Record<string, string | number | boolean>>;

const line = (cells: ReadonlyArray<string>) => `| ${Array.join(cells, " | ")} |`;

/** The rows as a Markdown table, with a column for every key any row has. */
export const markdown = (rows: ReadonlyArray<Row>): string => {
  const columns = Array.dedupe(Array.flatMap(rows, (row) => Record.keys(row)));
  return Array.join(
    [
      line(columns),
      line(Array.map(columns, () => "---")),
      ...Array.map(rows, (row) => line(Array.map(columns, (column) => String(row[column] ?? "")))),
    ],
    "\n"
  );
};

/**
 * Print a titled result. The bench runner drops `console` output from bench files, so this
 * writes to stdout itself.
 */
export const report = (title: string, body: string | ReadonlyArray<Row>): void => {
  process.stdout.write(`\n${title}\n${Predicate.isString(body) ? body : markdown(body)}\n`);
};
