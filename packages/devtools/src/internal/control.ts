/**
 * The `/control` wire between the devtools server and a page: the server
 * sends live requests, the page says which sessions it answers for and
 * replies. JSON text frames, one per WebSocket message.
 */
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Live from "./live.js";

/** A request from the server to a page. */
const ToPage = Schema.Struct({ id: Schema.Finite, request: Live.Request });

/** The type {@link ToPage} decodes to. */
export type ToPage = typeof ToPage.Type;

/** A page's frames to the server. */
export const ToServer = Schema.Union([
  Schema.TaggedStruct("State", {
    /** Session ids the page's socket sink records under. */
    sessions: Schema.Array(Schema.String),
    /** Client ids of the engines the page runs, matched to a session's `clientId`. */
    clientIds: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("Reply", { id: Schema.Finite, ok: Schema.Boolean, value: Schema.Json }),
]);

/** The type {@link ToServer} decodes to. */
export type ToServer = typeof ToServer.Type;

const ToPageJson = Schema.fromJsonString(ToPage);
const ToServerJson = Schema.fromJsonString(ToServer);

/** Encode a request to a page as its JSON text. */
export const encodeToPage = (frame: ToPage) => Schema.encodeEffect(ToPageJson)(frame);

/** Decode a page's request from its JSON text. */
export const decodeToPage = (text: string): Option.Option<ToPage> =>
  Schema.decodeOption(ToPageJson)(text);

/** Encode a page's frame as its JSON text. */
export const encodeToServer = (frame: ToServer) => Schema.encodeEffect(ToServerJson)(frame);

/** Decode a page's frame from its JSON text. */
export const decodeToServer = (text: string): Option.Option<ToServer> =>
  Schema.decodeOption(ToServerJson)(text);

/** The `<meta>` name the Vite plugin gives the server's URL under. */
export const metaName = "legation-devtools";

/** What the Vite plugin's `<meta>` tag carries. */
const Meta = Schema.Struct({ url: Schema.String });

/** The type {@link Meta} decodes to. */
export type Meta = typeof Meta.Type;

const MetaJson = Schema.fromJsonString(Meta);

/** The `<meta>` tag's content for `meta`. */
export const metaContent = (meta: Meta): string => Schema.encodeSync(MetaJson)(meta);

/** The server URL the Vite plugin put in the page, when there is a DOM and a tag. */
export const serverFromPage = (): Option.Option<string> =>
  Predicate.isUndefined(globalThis.document)
    ? Option.none()
    : Option.fromNullishOr(
        globalThis.document.querySelector<HTMLMetaElement>(`meta[name="${metaName}"]`)?.content
      ).pipe(
        Option.flatMap(Schema.decodeUnknownOption(MetaJson)),
        Option.map((meta) => meta.url)
      );

/** The WebSocket URL of `path` on an `http(s)` or `ws(s)` server URL, or `None` for another URL. */
export const socketUrl = (server: string, path: string): Option.Option<string> =>
  Option.map(
    Option.fromNullishOr(/^(?:http|ws)(s?):\/\/([^/?#]+)/i.exec(server)),
    (match) => `ws${match[1]}://${match[2]}${path}`
  );
