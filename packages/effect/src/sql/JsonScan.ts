/**
 * JsonScan
 *
 * Finds the numbers in a JSON row that `JSON.parse` cannot carry exactly. It
 * runs on every row of a PostgreSQL pull, over text other users wrote, so it is
 * a hand-written loop: a pattern that repeats over a string's characters runs
 * out of stack on one of a few megabytes, and that row would then fail every
 * pull it is in.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * A JSON number's decimal value, as `<sign><digits>e<scale>` with the digits'
 * leading and trailing zeros dropped (the value is `0.<digits> × 10^scale`),
 * so two spellings of one value (`1.50`, `15e-1`) give the same key.
 */
const decimalKey = (token: string): string => {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (match === null) return token;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`;
  const significant = digits.replace(/^0+/, "");
  const trimmed = significant.replace(/0+$/, "");
  if (trimmed === "") return "0";
  const scale = whole.length - (digits.length - significant.length) + Number(exponent);
  return `${sign}${trimmed}e${scale}`;
};

/**
 * Whether `JSON.parse` reads a JSON number token as exactly the value it
 * spells, and as a number the driver would also give: its decimal value equals
 * the double it parses to, and that double is not an integer past
 * ±(2^53 − 1) (which the driver reads as text).
 */
const isExactJsonNumber = (token: string): boolean => {
  const value = Number(token);
  return (
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    decimalKey(token) === decimalKey(String(value))
  );
};

const BACKSLASH = 92;

/** JSON's tokens, for {@link inexactColumns}: a string's opening quote, numbers and punctuation. */
const JSON_TOKEN = /"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]/g;

/**
 * Whether a JSON number token may be one `JSON.parse` cannot carry exactly. A
 * token under 16 characters with no exponent has at most 15 significant
 * digits and a magnitude under 10^15, which a double always holds exactly, so
 * only a longer one or one with an exponent is checked. One longer than any
 * double's digits is taken as inexact unread.
 */
const isInexactNumberToken = (token: string): boolean =>
  token.length > 400 ||
  ((token.length >= 16 || token.includes("e") || token.includes("E")) && !isExactJsonNumber(token));

/** A JSON string token's value (a column name, escapes decoded). */
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

/** The index past the string that opens at `start`: its first quote no backslash escapes. */
const stringEnd = (text: string, start: number): number => {
  let quote = text.indexOf('"', start + 1);
  while (quote !== -1) {
    let slash = quote - 1;
    while (text.charCodeAt(slash) === BACKSLASH) slash--;
    if ((quote - slash) % 2 === 1) return quote + 1;
    quote = text.indexOf('"', quote + 1);
  }
  return text.length;
};

/**
 * The columns of a JSON row whose values hold a number JSON cannot carry
 * exactly (see `SqlBackend.InexactJsonNumber`), nested values included: each
 * distinct top-level key such a number sits under, in order. One pass over
 * the tokens, which keeps no per-token state.
 */
export const inexactColumns = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const tokens = new RegExp(JSON_TOKEN);
  let depth = 0;
  let key = "";
  // The last string token, a key when a colon follows it.
  let last = { start: 0, end: 0 };
  let match = tokens.exec(text);
  while (match !== null) {
    const [token] = match;
    if (token === '"') {
      last = { start: match.index, end: stringEnd(text, match.index) };
      tokens.lastIndex = last.end;
    } else if (token === "{" || token === "[") depth += 1;
    else if (token === "}" || token === "]") depth -= 1;
    else if (token === ":") {
      if (depth === 1) {
        const name = text.slice(last.start, last.end);
        key = Option.getOrElse(decodeJsonString(name), () => name);
      }
    } else if (token !== "," && isInexactNumberToken(token) && !found.includes(key)) {
      found.push(key);
    }
    match = tokens.exec(text);
  }
  return found;
};
