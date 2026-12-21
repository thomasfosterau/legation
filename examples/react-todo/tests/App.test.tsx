import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { App } from "../src/App.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <RegistryProvider>
        <App />
      </RegistryProvider>
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** Let the engine's fibers settle, re-rendering inside `act`, until `check` passes. */
const eventually = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    check();
  });

const input = () => container.querySelector<HTMLInputElement>('input[aria-label="New todo"]');
const titles = () => [...container.querySelectorAll("li")].map((li) => li.textContent);

const add = async (title: string) => {
  const field = input();
  const form = container.querySelector("form");
  if (field === null || form === null) throw new Error("the form is not rendered");
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setValue?.call(field, title);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    form.requestSubmit();
  });
};

describe("React todos over EngineAtoms", () => {
  it("shows an added todo in the live list", async () => {
    await eventually(() => expect(container.querySelector("ul")).not.toBeNull());
    await add("write the bindings guide");
    await eventually(() => expect(titles()).toEqual(["write the bindings guide"]));
    expect(input()?.value).toBe("");
  });

  it("toggles a todo through the shared mutation atom", async () => {
    await add("ship it");
    await eventually(() => expect(titles()).toEqual(["ship it"]));
    const box = container.querySelector<HTMLInputElement>('li input[type="checkbox"]');
    expect(box?.checked).toBe(false);
    await act(async () => box?.click());
    await eventually(() =>
      expect(container.querySelector<HTMLInputElement>('li input[type="checkbox"]')?.checked).toBe(
        true
      )
    );
  });

  it("ignores a blank title", async () => {
    await eventually(() => expect(container.querySelector("ul")).not.toBeNull());
    await add("   ");
    expect(titles()).toEqual([]);
  });
});
