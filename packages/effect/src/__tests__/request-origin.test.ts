import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { RequestOrigin } from "../internal.js";

const from = (
  origin: string | undefined,
  host: string | undefined,
  allowed?: RequestOrigin.AllowedOrigins
) =>
  RequestOrigin.isAllowed(
    { origin: Option.fromUndefinedOr(origin), host: Option.fromUndefinedOr(host) },
    allowed
  );

describe("RequestOrigin.isAllowed", () => {
  it.each([
    ["its own host", "https://app.example.com", "app.example.com", true],
    ["its own host, in another case", "https://app.example.com", "App.Example.com", true],
    ["its own port", "http://localhost:5173", "localhost:5173", true],
    ["no web page", undefined, "app.example.com", true],
    ["another port", "http://localhost:5174", "localhost:5173", false],
    ["a subdomain", "https://evil.example.com", "example.com", false],
    ["a host that starts the same", "https://example.com.evil.net", "example.com", false],
    ["a sandboxed frame", "null", "app.example.com", false],
    ["an origin that is not a URL", "app.example.com", "app.example.com", false],
    ["a request that names no host", "https://app.example.com", undefined, false],
  ])("%s", (_, origin, host, allowed) => {
    expect(from(origin, host)).toBe(allowed);
  });

  it("admits a listed origin exactly as listed", () => {
    const listed = ["https://app.example.com"];
    expect(from("https://app.example.com", "api.example.com", listed)).toBe(true);
    expect(from("http://app.example.com", "api.example.com", listed)).toBe(false);
    expect(from("null", "api.example.com", "any")).toBe(true);
  });
});
