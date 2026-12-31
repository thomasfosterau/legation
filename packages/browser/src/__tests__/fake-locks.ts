/** A `LockManager` for tests, whichever runtime they run on. */
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";

/**
 * A minimal FIFO exclusive-lock `LockManager`: queues same-named requests,
 * grants the next waiter when the holder's callback settles, and honors
 * `signal` both while queued and while held — everything `ElectedHost`
 * actually uses of the Web Locks API.
 */
export const makeFakeLockManager = (): LockManager => {
  const queues = MutableHashMap.empty<string, Array<() => void>>();
  const held = MutableHashSet.empty<string>();

  const advance = (name: string) => {
    const queue = Option.getOrUndefined(MutableHashMap.get(queues, name));
    const next = queue?.shift();
    if (next !== undefined) next();
  };

  function request<T>(name: string, callback: LockGrantedCallback<T>): Promise<Awaited<T>>;
  function request<T>(
    name: string,
    options: LockOptions,
    callback: LockGrantedCallback<T>
  ): Promise<Awaited<T>>;
  function request(
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
    maybeCallback?: LockGrantedCallback<unknown>
  ) {
    const options: LockOptions = Predicate.isFunction(optionsOrCallback) ? {} : optionsOrCallback;
    const callback = Predicate.isFunction(optionsOrCallback) ? optionsOrCallback : maybeCallback;
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const attempt = () => {
        if (settled) return;
        if (MutableHashSet.has(held, name)) {
          const queue = Option.getOrElse(
            MutableHashMap.get(queues, name),
            (): Array<() => void> => []
          );
          queue.push(attempt);
          MutableHashMap.set(queues, name, queue);
          return;
        }
        MutableHashSet.add(held, name);
        Promise.resolve(defined(callback)({ mode: options.mode ?? "exclusive", name })).then(
          (value) => {
            MutableHashSet.remove(held, name);
            settled = true;
            resolve(value);
            advance(name);
          },
          (error: unknown) => {
            MutableHashSet.remove(held, name);
            settled = true;
            reject(error);
            advance(name);
          }
        );
      };
      options.signal?.addEventListener("abort", () => {
        if (settled) return;
        settled = true;
        const queue = MutableHashMap.get(queues, name);
        if (Option.isSome(queue))
          MutableHashMap.set(
            queues,
            name,
            queue.value.filter((fn) => fn !== attempt)
          );
        reject(new TestFailure({ message: "aborted" }));
      });
      attempt();
    });
  }

  return { request, query: () => Promise.resolve({ held: [], pending: [] }) };
};
