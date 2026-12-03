/**
 * An exclusive-only stand-in for `navigator.locks`, which Node 22 lacks: each
 * request for a name waits for the one before it to settle.
 */
export const fakeLocks = (): LockManager => {
  const tails = new Map<string, Promise<void>>();
  const request = (
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<unknown>
  ): Promise<unknown> => {
    const previous = tails.get(name) ?? Promise.resolve();
    let release = (): void => {};
    tails.set(
      name,
      previous.then(() => new Promise<void>((resolve) => (release = resolve)))
    );
    return previous.then(async () => {
      try {
        if (options.signal?.aborted === true) throw options.signal.reason;
        return await callback({ name, mode: "exclusive" });
      } finally {
        release();
      }
    });
  };
  return { request, query: () => Promise.resolve({ held: [], pending: [] }) } as unknown as LockManager;
};
