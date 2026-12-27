/**
 * TabAccounts
 *
 * Several accounts on one device (ADR-0050) for a tab that shares its engine
 * with others: what a tab can ask of the host, whichever tab or worker that is.
 *
 * Tabs share one session, so a tab does not choose an account: it moves to
 * whoever the app's `identity` says is signed in, and says what becomes of the
 * account it takes over from. Each account has a channel of its own, and the
 * host serves the active one's alone, so a tab started for another account is
 * served nothing until it moves too.
 *
 * `ElectedHost.runAccounts` gives a tab these where tabs elect a host, and
 * `ServiceWorkerHost.connect` where a service worker is the host.
 */
import type { Accounts, Identity } from "@thomasfosterau/legation";
import { HostRequest } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/**
 * What a tab asked of its device's accounts was not done. `IdentityChanged`: someone else signed in
 * meanwhile. `Unanswered`: no host answered. `Failed`: the host tried and could not.
 */
export class TabAccountsError extends Schema.TaggedError<
  TabAccountsError,
  { readonly brand: unique symbol }
>()("TabAccountsError", {
  reason: Schema.Literals(["IdentityChanged", "Unanswered", "Failed"]),
  message: Schema.String,
}) {}

/**
 * Someone else signed in since this tab moved to its account, so it syncs nothing: move it with
 * {@link TabAccounts.switchTo}, or reload it.
 */
export class IdentityChanged extends Schema.TaggedClass<
  IdentityChanged,
  { readonly brand: unique symbol }
>()("IdentityChanged", {}) {
  /** The problem's text. */
  get message(): string {
    return (
      "TabAccounts: the signed-in user changed after this tab started, so it is served nothing. " +
      "Move it to the current account with `switchTo`, or reload it."
    );
  }
}

/** The device's accounts, from a tab. */
export interface TabAccounts {
  /** The accounts this device holds, as `Accounts.Accounts.list`. */
  readonly list: Effect.Effect<ReadonlyArray<Accounts.Account>, TabAccountsError>;
  /**
   * Move this tab, and the host, to whoever `identity` says is signed in **now**: change the app's
   * session first, to `Identity.anonymous` after a sign-out. `last` says what becomes of the account
   * that was active, as `Accounts.Accounts.switchTo` has it.
   *
   * It succeeds once the account is served, by this tab or another. If two tabs move the device at
   * once, the first one's `last` counts. Live reads go on with the new account's rows. Every other
   * tab of the last account is served nothing until it moves too.
   */
  readonly switchTo: (options: {
    readonly last: Accounts.Last;
  }) => Effect.Effect<void, TabAccountsError>;
  /** Delete everything the device holds for an account that is not active, its unsent work included. */
  readonly remove: (identity: Identity.Fingerprint) => Effect.Effect<void, TabAccountsError>;
  /**
   * The account that never signed out and stands in the way of this tab's, if any: this tab is
   * served nothing until some tab calls {@link TabAccounts.switchTo} with what becomes of it.
   * Starts with the current answer.
   */
  readonly undecided: Stream.Stream<Option.Option<Identity.Fingerprint>>;
}

const Account = Schema.Struct({
  identity: Schema.String,
  state: Schema.Literals(["active", "open", "locked"]),
});

const Joined = Schema.Union([
  Schema.TaggedStruct("Joined", {}),
  Schema.TaggedStruct("Undecided", { last: Schema.String }),
  Schema.TaggedStruct("IdentityChanged", {}),
]);
/** What a worker answers a tab that asks to be served its account. */
export type Joined = typeof Joined.Type;

/** The host-request kinds behind {@link TabAccounts}. */
export const requests = {
  /** {@link TabAccounts.list}. */
  list: HostRequest.single("accounts/list", {
    request: HostRequest.NoInput,
    response: Schema.Array(Account),
  }),
  /** {@link TabAccounts.remove}. */
  remove: HostRequest.single("accounts/remove", {
    request: Schema.Struct({ identity: Schema.String }),
    response: HostRequest.Done,
  }),
  /** Be served `identity`'s account, moving the device to it: a service worker's alone. */
  join: HostRequest.single("accounts/join", {
    request: Schema.Struct({
      identity: Schema.String,
      last: Schema.optionalKey(Schema.Literals(["lock", "keep"])),
    }),
    response: Joined,
  }),
};

/** Host-side handlers for the kinds every host of several accounts serves. */
export const handlers = (
  accounts: Pick<Accounts.Accounts, "list" | "remove">
): ReadonlyArray<HostRequest.Handler> => [
  HostRequest.handler(requests.list, () => accounts.list),
  HostRequest.handler(requests.remove, ({ identity }) => Effect.as(accounts.remove(identity), {})),
];

/** A host request's failure, as {@link TabAccounts} reports it. */
export const errorOf = ({ reason, message }: HostRequest.HostRequestError): TabAccountsError =>
  new TabAccountsError({ reason: reason === "Unanswered" ? reason : "Failed", message });
