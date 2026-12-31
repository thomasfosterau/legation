/**
 * Connection-style paging (`useConnection`, ADR-0024): `loadMore` widens the
 * one root window a page at a time — rows accumulate, the previous ones stay
 * on screen, and the engine only ever syncs the current window. Instantiating
 * the hook per parent (scoping `where` to a parent id) pages each parent's
 * list independently.
 */
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { mount, unmount } from "svelte";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import RunesConnectionHarness from "./fixtures/RunesConnectionHarness.svelte";
import { buttonByLabel, makeClientRuntime, run, until } from "./world.js";

const text = () => document.body.textContent ?? "";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("useConnection", () => {
  it("grows the window a page at a time; hasMore tracks the tail; reset collapses", async () => {
    const runtime = makeClientRuntime();
    await run(runtime, (engine) =>
      Effect.forEach(
        Array.range(1, 5),
        (index) => engine.mutate("todo/set", { id: `t${index}`, title: `todo-${index}` }),
        { concurrency: 1, discard: true }
      )
    );

    const app = mount(RunesConnectionHarness, {
      target: document.body,
      props: { runtime, pageSize: 2 },
    });

    // First page: two of five rows, and more to come.
    await until(() => text().includes("row-count:2"));
    expect(text()).toContain("row-hasMore:true");
    expect(text()).toContain("row:todo-1");
    expect(text()).toContain("row:todo-2");
    expect(text()).not.toContain("row:todo-3");

    // Count `ViewRebuilt` engine events from here on — a widen that
    // reuses the maintained order (`retarget`) fires none; only a genuine
    // Rebuild (a pull racing a pending mutation, a Clear) would.
    let rebuilds = 0;
    await run(runtime, (engine) =>
      Effect.forkDetach(
        Stream.runForEach(engine.engineEvents, (event) =>
          Effect.sync(() => {
            if (Predicate.isTagged(event, "ViewRebuilt")) rebuilds++;
          })
        )
      ).pipe(Effect.asVoid)
    );

    // Widen: the window grows in place, keeping the first page's rows.
    buttonByLabel("row:more").click();
    await until(() => text().includes("row-count:4"));
    expect(text()).toContain("row:todo-1");
    expect(text()).toContain("row:todo-4");
    expect(text()).toContain("row-hasMore:true");
    expect(rebuilds).toBe(0); // the widen reused LiveView's maintained order

    // The tail: the fifth row lands and the window is no longer saturated.
    buttonByLabel("row:more").click();
    await until(() => text().includes("row-count:5"));
    expect(text()).toContain("row:todo-5");
    await until(() => text().includes("row-hasMore:false"));

    // Past the end is a no-op.
    buttonByLabel("row:more").click();
    await until(() => text().includes("row-count:5"));
    expect(text()).toContain("row-count:5");

    // Reset collapses back to the first page.
    buttonByLabel("row:reset").click();
    await until(() => text().includes("row-count:2"));
    expect(text()).toContain("row:todo-1");
    expect(text()).not.toContain("row:todo-5");

    await unmount(app);
    await runtime.dispose();
  });

  it("holds a subscription for the current window, widened by loadMore and narrowed by reset", async () => {
    const runtime = makeClientRuntime();
    await run(runtime, (engine) =>
      Effect.forEach(
        Array.range(1, 5),
        (index) => engine.mutate("todo/set", { id: `t${index}`, title: `todo-${index}` }),
        { concurrency: 1, discard: true }
      )
    );
    const limits = () =>
      run(runtime, (engine) =>
        engine.activeSubscriptions.pipe(
          Effect.map((subsets) =>
            subsets.filter((subset) => subset.collection === "todos").map((subset) => subset.limit)
          )
        )
      );

    const app = mount(RunesConnectionHarness, {
      target: document.body,
      props: { runtime, pageSize: 2 },
    });
    await until(() => text().includes("row-count:2"));
    expect(await limits()).toEqual([2]);

    buttonByLabel("row:more").click();
    await until(() => text().includes("row-count:4"));
    // Deregistration lands through a scope release, so poll for it.
    const settled = async (expected: ReadonlyArray<number>, tries = 100): Promise<void> => {
      const now = await limits();
      if (now.length === expected.length && now.every((limit, index) => limit === expected[index]))
        return;
      expect(tries).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return settled(expected, tries - 1);
    };
    await settled([4]);

    buttonByLabel("row:reset").click();
    await until(() => text().includes("row-count:2"));
    await settled([2]);

    await unmount(app);
    await runtime.dispose();
  });

  it("pages each parent independently (per-parent connections)", async () => {
    const runtime = makeClientRuntime();
    await run(runtime, (engine) =>
      Effect.forEach(
        Array.range(1, 5),
        (index) =>
          Effect.andThen(
            engine.mutate("todo/set", { id: `u1-${index}`, title: `a-${index}`, authorId: "u1" }),
            engine.mutate("todo/set", { id: `u2-${index}`, title: `b-${index}`, authorId: "u2" })
          ),
        { concurrency: 1, discard: true }
      )
    );

    const firstMountResult = mount(RunesConnectionHarness, {
      target: document.body,
      props: { runtime, authorId: "u1", pageSize: 2, label: "a" },
    });
    const secondMountResult = mount(RunesConnectionHarness, {
      target: document.body,
      props: { runtime, authorId: "u2", pageSize: 2, label: "b" },
    });

    // Both start at their own first page — and never cross authors.
    await until(() => text().includes("a-count:2") && text().includes("b-count:2"));
    expect(text()).toContain("a:a-1");
    expect(text()).toContain("b:b-1");
    expect(text()).not.toContain("a:b-1");

    // Widening A leaves B untouched — independent windows.
    buttonByLabel("a:more").click();
    await until(() => text().includes("a-count:4"));
    expect(text()).toContain("b-count:2");

    // Widening B now leaves A where it was.
    buttonByLabel("b:more").click();
    await until(() => text().includes("b-count:4"));
    expect(text()).toContain("a-count:4");

    await unmount(firstMountResult);
    await unmount(secondMountResult);
    await runtime.dispose();
  });
});
