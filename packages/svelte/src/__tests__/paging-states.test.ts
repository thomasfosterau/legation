/**
 * Effect UI's component-query options on the live hooks: `useConnection`'s
 * `more` paging state (Effect UI's `Query.More`), `dropPrevious` and
 * `debounce` on the live hooks.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { Client, type Query, StoreError } from "@thomasfosterau/legation";
import { ClientEngine, ClientView } from "@thomasfosterau/legation/internal";
import InfiniteHarness from "./fixtures/InfiniteHarness.svelte";
import ManyHarness from "./fixtures/ManyHarness.svelte";
import RunesMoreHarness from "./fixtures/RunesMoreHarness.svelte";
import RunesSwitchHarness from "./fixtures/RunesSwitchHarness.svelte";
import {
  buttonByLabel,
  engineLayer,
  makeClientRuntime,
  nodes,
  run,
  until,
  type ClientWorldRuntime,
} from "./world.js";

const text = () => document.body.textContent ?? "";

afterEach(() => {
  document.body.innerHTML = "";
});

const seed = (runtime: ClientWorldRuntime, count: number, authorId = "u1") =>
  run(runtime, (engine) =>
    Effect.forEach(
      Array.range(1, count),
      (index) =>
        engine.mutate("todo/set", {
          id: `${authorId}-${index}`,
          title: `${authorId}-${index}`,
          authorId,
        }),
      { concurrency: 1, discard: true }
    )
  );

/**
 * A Client runtime whose relational read fails the first time it is asked for
 * a root window wider than `limit` rows.
 */
const makeFailingWidenRuntime = (limit: number): ClientWorldRuntime => {
  let failed = false;
  return ManagedRuntime.make(
    Layer.effect(Client.Client)(
      Effect.map(ClientEngine.ClientEngine, (engine) => {
        const view = ClientView.fromEngine(engine);
        const failing: ClientView.ClientView = {
          ...view,
          related: (registry, collection, subset, edges) => {
            if (!failed && (subset.limit ?? 0) > limit) {
              failed = true;
              return Effect.succeed(Stream.fail(new StoreError({ message: "the widen failed" })));
            }
            return view.related(registry, collection, subset, edges);
          },
        };
        return Client.fromView(nodes, failing, { idleTimeToLive: 0 });
      })
    ).pipe(Layer.provideMerge(engineLayer))
  );
};

/** A read whose widen resubscribes through the view's relational read. */
const joined: Query.Read = { collection: "todos", include: { author: true }, order: ["id"] };

const seedBoth = async (runtime: ClientWorldRuntime) => {
  await seed(runtime, 1, "u1");
  await seed(runtime, 1, "u2");
};

describe("useConnection's paging state", () => {
  it("moves Available → Loading → End as a widen resolves", async () => {
    const runtime = makeClientRuntime();
    await seed(runtime, 3);
    await run(runtime, (engine) => engine.push);
    // An included edge widens by resubscribing, so the widen is visibly loading.
    const app = mount(RunesMoreHarness, {
      target: document.body,
      props: { runtime, read: joined },
    });
    await until(() => text().includes("count:2") && text().includes("more:Available"));
    expect(text()).toContain("hasMore:true");

    buttonByLabel("more").click();
    await until(() => text().includes("count:3") && text().includes("more:End"));
    expect(text()).toContain("hasMore:false");
    expect(text()).toMatch(/history:.*Available>Loading>End/);

    await unmount(app);
    await runtime.dispose();
  });

  it("reaches End at an exact multiple of the page size when a pull reports the total", async () => {
    const runtime = makeClientRuntime();
    await seed(runtime, 4);
    await run(runtime, (engine) => engine.push);
    const app = mount(RunesMoreHarness, {
      target: document.body,
      props: { runtime, read: joined },
    });
    await until(() => text().includes("count:2"));
    await run(runtime, (engine) => engine.pull);

    buttonByLabel("more").click();
    await until(() => text().includes("count:4"));
    // Four rows of four: no extra, empty page is needed to learn it.
    await until(() => text().includes("more:End"));
    expect(text()).toContain("hasMore:false");

    await unmount(app);
    await runtime.dispose();
  });

  it("a failed widen keeps the held pages, and the next loadMore clears it", async () => {
    const runtime = makeFailingWidenRuntime(2);
    await seed(runtime, 5);
    const app = mount(RunesMoreHarness, {
      target: document.body,
      props: { runtime, read: joined },
    });
    await until(() => text().includes("count:2"));

    buttonByLabel("more").click();
    await until(() => text().includes("more:Failed"));
    expect(text()).toContain("error:StoreError");
    expect(text()).toContain("count:2");
    expect(text()).toContain("items:2/pages:1");

    buttonByLabel("more").click();
    await until(() => text().includes("count:4"));
    expect(text()).toContain("more:Available");
    expect(text()).toContain("items:4/pages:2");
    expect(text()).toContain("error:none");

    await unmount(app);
    await runtime.dispose();
  });

  it("reset clears a failed widen", async () => {
    const runtime = makeFailingWidenRuntime(2);
    await seed(runtime, 5);
    const app = mount(RunesMoreHarness, {
      target: document.body,
      props: { runtime, read: joined },
    });
    await until(() => text().includes("count:2"));
    buttonByLabel("more").click();
    await until(() => text().includes("more:Failed"));
    buttonByLabel("reset").click();
    await until(() => text().includes("more:Available"));
    expect(text()).toContain("count:2");

    await unmount(app);
    await runtime.dispose();
  });
});

describe("dropPrevious and debounce", () => {
  it("keeps the previous rows as waiting while debounced inputs settle", async () => {
    const runtime = makeClientRuntime();
    await seedBoth(runtime);
    const app = mount(RunesSwitchHarness, {
      target: document.body,
      props: { runtime, debounce: "200 millis" },
    });
    await until(() => text().includes("titles:[u1-1]") && text().includes("state:success"));

    buttonByLabel("u2").click();
    flushSync();
    expect(text()).toContain("titles:[u1-1]");
    expect(text()).toContain("state:waiting");
    // Changes inside the wait restart it; only the last one subscribes.
    buttonByLabel("u3").click();
    buttonByLabel("u2").click();
    flushSync();
    expect(text()).toContain("titles:[u1-1]");

    await until(() => text().includes("titles:[u2-1]") && text().includes("state:success"));

    await unmount(app);
    await runtime.dispose();
  });

  it("dropPrevious shows a waiting Initial instead of the previous rows", async () => {
    const runtime = makeClientRuntime();
    await seedBoth(runtime);
    const app = mount(RunesSwitchHarness, {
      target: document.body,
      props: { runtime, dropPrevious: true, debounce: "200 millis" },
    });
    await until(() => text().includes("titles:[u1-1]") && text().includes("state:success"));

    buttonByLabel("u2").click();
    flushSync();
    expect(text()).toContain("titles:[]");
    expect(text()).toContain("state:initial");

    await until(() => text().includes("titles:[u2-1]") && text().includes("state:success"));

    await unmount(app);
    await runtime.dispose();
  });

  it("the first subscription is not debounced", async () => {
    const runtime = makeClientRuntime();
    await seedBoth(runtime);
    const app = mount(RunesSwitchHarness, {
      target: document.body,
      props: { runtime, debounce: "1 hour" },
    });
    await until(() => text().includes("titles:[u1-1]"), 5_000);

    await unmount(app);
    await runtime.dispose();
  });
});

describe("useQuery of an infinite read class", () => {
  it("moves Available → Loading → End as a load more resolves", async () => {
    const runtime = makeClientRuntime();
    await seed(runtime, 3);
    await run(runtime, (engine) => engine.push);
    const app = mount(InfiniteHarness, { target: document.body, props: { runtime } });
    await until(() => text().includes("items:2/pages:1") && text().includes("more:Available"));

    buttonByLabel("more").click();
    await until(() => text().includes("items:3/pages:2") && text().includes("more:End"));
    expect(text()).toMatch(/history:.*Available>Loading>End/);

    buttonByLabel("reset").click();
    await until(() => text().includes("items:2/pages:1") && text().includes("more:Available"));

    await unmount(app);
    await runtime.dispose();
  });

  it("reaches End at an exact multiple of the page size when a pull reports the total", async () => {
    const runtime = makeClientRuntime();
    await seed(runtime, 4);
    await run(runtime, (engine) => engine.push);
    const app = mount(InfiniteHarness, { target: document.body, props: { runtime } });
    await until(() => text().includes("items:2"));
    await run(runtime, (engine) => engine.pull);

    buttonByLabel("more").click();
    await until(() => text().includes("items:4/pages:2") && text().includes("more:End"));

    await unmount(app);
    await runtime.dispose();
  });

  it("a failed load more keeps the held pages, and the next one clears it", async () => {
    const runtime = makeFailingWidenRuntime(2);
    await seed(runtime, 5);
    const app = mount(InfiniteHarness, { target: document.body, props: { runtime } });
    await until(() => text().includes("items:2/pages:1"));

    buttonByLabel("more").click();
    await until(() => text().includes("more:Failed"));
    expect(text()).toContain("error:StoreError");
    expect(text()).toContain("items:2/pages:1");

    buttonByLabel("more").click();
    await until(() => text().includes("items:4/pages:2") && text().includes("more:Available"));
    expect(text()).toContain("error:none");

    await unmount(app);
    await runtime.dispose();
  });
});

describe("useQueryMany", () => {
  it("keys results by unique args, and observes only the args that join", async () => {
    const runtime = makeClientRuntime();
    await run(runtime, (engine) =>
      Effect.forEach(
        ["a", "b", "b", "c"],
        (title, index) => engine.mutate("todo/set", { id: `m${index}`, title }),
        { concurrency: 1, discard: true }
      )
    );
    const app = mount(ManyHarness, { target: document.body, props: { runtime } });
    await until(() => text().includes("entries:a=1,b=2"));
    expect(text()).toContain("getB:2");

    buttonByLabel("swap").click();
    await until(() => text().includes("entries:b=2,c=1"));
    expect(text()).toContain("getB:2");

    await unmount(app);
    await runtime.dispose();
  });
});
