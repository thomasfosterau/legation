/** Row ids as URL path segments. */
import * as Option from "effect/Option";

const encode = Option.liftThrowable(encodeURIComponent);

/**
 * A row id as one path segment, percent-encoded: `None` for an id that is
 * empty or a dot segment (`.` / `..`), which URL parsing would resolve to
 * another path, and for one no URL can hold (a lone surrogate).
 */
export const pathSegment = (id: string): Option.Option<string> =>
  id === "" || id === "." || id === ".." ? Option.none() : encode(id);
