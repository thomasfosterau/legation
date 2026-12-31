/**
 * Marks every call a module makes while loading as pure, so that a bundler
 * drops the ones an app doesn't use. `"sideEffects": false` drops only modules
 * nothing imports: without the marks, an app that uses one schema of a module
 * keeps them all.
 */

import type { Plugin } from "vite/rolldown";
import { RolldownMagicString } from "vite/rolldown";
import { parseAst } from "vite/rolldown/parseAst";

type Child = Node | ReadonlyArray<Child> | string | number | boolean | null | undefined;

interface Node {
  readonly type: string;
  readonly start: number;
  readonly [key: string]: Child;
}

const isNode = (child: Child): child is Node =>
  typeof child === "object" && child !== null && "type" in child;

const children = (node: Node | ReturnType<typeof parseAst>): ReadonlyArray<Child> =>
  Object.values(node);

/** Nothing in a function runs at load, and a bare statement is there for its effect. */
const skipped = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ExpressionStatement",
]);

/** The parts of `node` that run when its module loads. */
const loaded = (node: Node): ReadonlyArray<Child> => {
  if (skipped.has(node.type)) return [];
  if (node.type !== "MethodDefinition" && node.type !== "PropertyDefinition") {
    return children(node);
  }
  return [node["computed"] === true && node["key"], node["static"] === true && node["value"]];
};

/** Where in `code` each unmarked call that runs at load begins. A chain of calls begins once. */
const unmarkedCalls = (code: string): ReadonlySet<number> => {
  const found = new Set<number>();
  const visit = (child: Child): void => {
    if (Array.isArray(child)) child.forEach(visit);
    if (!isNode(child)) return;
    if (
      (child.type === "CallExpression" || child.type === "NewExpression") &&
      !/[#@]__PURE__\s*\*\/[\s(]*$/.test(code.slice(Math.max(0, child.start - 40), child.start))
    ) {
      found.add(child.start);
    }
    loaded(child).forEach(visit);
  };
  children(parseAst(code)).forEach(visit);
  return found;
};

export const pureCalls = (): Plugin => ({
  name: "pure-calls",
  renderChunk(code, chunk) {
    if (!/\.m?js$/.test(chunk.fileName)) return null;
    const marked = new RolldownMagicString(code);
    unmarkedCalls(code).forEach((start) => marked.appendLeft(start, "/* @__PURE__ */ "));
    return { code: marked.toString(), map: marked.generateMap({ hires: true }) };
  },
});
