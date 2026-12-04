/**
 * The hooks over read and mutation classes: `useQuery(Def, () => args)` opts
 * out on `undefined` args and observes once they arrive, and `useMutation(Def)`
 * issues the class with its args, reporting `isRunning` while a call is unsettled.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { mount, unmount } from "svelte";
import ServiceHarness from "./fixtures/ServiceHarness.svelte";
import { buttonByLabel, makeClientRuntime, until } from "./world.js";

const text = () => document.body.textContent ?? "";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("class hooks", () => {
  it("useQuery(Def) observes once its args arrive; useMutation(Def) issues the class", async () => {
    const runtime = makeClientRuntime();
    const harness = mount(ServiceHarness, { target: document.body, props: { runtime } });
    await until(() => text().includes("rows:initial"));
    expect(text()).toContain("running:false");

    buttonByLabel("watch").click();
    await until(() => text().includes("rows:") && !text().includes("rows:initial"));

    buttonByLabel("save").click();
    await until(() => text().includes("rows:7"));
    await until(() => text().includes("running:false"));

    await unmount(harness);
    await runtime.dispose();
  });
});
