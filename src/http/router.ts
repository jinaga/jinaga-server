import { Handler, NextFunction, Request, Response, Router } from "express";
import { PassThrough } from "stream";
import {
    Authorization,
    buildFeeds,
    computeObjectHash,
    Declaration,
    FactEnvelope,
    FactManager,
    FactRecord,
    FactReference,
    FeedCache,
    FeedDecision,
    FeedObject,
    FeedResponse,
    FeedsResponse,
    Forbidden,
    GraphDeserializer,
    GraphSerializer,
    GraphSource,
    Invalid,
    LoadMessage,
    LoadResponse,
    parseLoadMessage,
    parseSaveMessage,
    PredecessorNotResolvedError,
    ProfileMessage,
    ProjectedResult,
    ReferencesByName,
    Specification,
    SpecificationParser,
    Trace,
    UserIdentity,
    verifyEnvelopes
} from "jinaga";
import { CreationAuthorizer, FeedResult, SubscriptionAuthorizer } from "../authorization/authorization-keystore";
import { ContentService, Proof, RangeRequest, statusOf } from "../content/content-service";
import { feedKeys } from "../feeds/feed-identity";
import { defaultFeedStreamSessionConfig, FeedStreamSession, FeedStreamSessionConfig } from "../feeds/feed-stream-session";
import { FeedAccounting } from "../feeds/feed-usage";
import { holdsLabel } from "../specification/holds-label";
import { ContentRateLimiter } from "./content-rate-limit";
import { CsvMetadata } from "./csv-metadata";
import { validateSpecificationForCsv } from "./csv-validator";
import { authenticationChallenge } from "./authentication-challenge";
import { PayloadTooLarge, Unauthenticated } from "./errors";
import { createLineReader } from "./line-reader";
import { outputReadResultsStreaming } from "./output-formatters";
import { arrayToResultStream, ResultStream } from "./result-stream";
import { Stream } from "./stream";

// A streaming response reports itself twice: one line when the stream opens
// and one when it ends, carrying the messages sent, how long it lasted, and
// what ended it. Issue #192: the per-message and per-lifecycle-step lines this
// replaces made the log grow with traffic rather than with the number of events
// worth knowing about, and `STREAM DONE`'s message count already said what the
// per-message lines said one at a time. A plain GET says nothing at all, since
// Trace.dependency already records it. Failures still log.
function getOrStream<U>(
    getMethod: ((req: RequestUser, params: { [key: string]: string }, query: qs.ParsedQs) => Promise<U | null>),
    streamMethod: ((req: RequestUser, params: { [key: string]: string }, query: qs.ParsedQs) => Promise<Stream<U> | null>),
    // How long a stream may stay open, and how often it writes to a reader the
    // feed has nothing to tell. Both come from the deployment's `feedStream`
    // configuration rather than from a literal here, because the right bound
    // depends on the ingress a deployment sits behind and not on this code
    // (issue #85; Constitution, Article 5).
    streamConfig: Pick<FeedStreamSessionConfig, "streamTimeoutMs" | "heartbeatIntervalMs">
): Handler {
    return (req, res, next) => {
        const connectionId = Math.random().toString(36).substring(2, 10);
        const user = <RequestUser>(req as any).user;
        const accept = req.headers["accept"];

        if (accept && accept.indexOf("application/x-jinaga-feed-stream") >= 0) {
            streamMethod(user, req.params, req.query)
                .then(response => {
                    if (!response) {
                        sendRouteMiss(res);
                        next();
                    }
                    else {
                        res.type("application/x-jinaga-feed-stream");
                        res.set("Connection", "keep-alive");
                        res.set("Cache-Control", "no-cache");
                        res.set("Access-Control-Allow-Origin", "*");
                        res.flushHeaders();

                        const openedAt = Date.now();
                        Trace.info(`[HttpConnection:${connectionId}] Stream opened - User: ${user?.id || 'anonymous'}, URL: ${req.url}`);

                        let clientDisconnected = false;
                        let streamClosed = false;
                        // What closed the stream from outside, where something
                        // other than the feed itself closed it. One value
                        // rather than a flag per cause, because a stream ends
                        // exactly once and only the first cause is the reason.
                        let closedBy: "client disconnect" | "timeout" | null = null;

                        // The one way this handler ends a stream. Five things
                        // can discover that it should end — the request
                        // closing, the response closing or erroring, a
                        // heartbeat write that fails, and the timeout — and
                        // each of them records the first reason and closes
                        // once. A function rather than the guard repeated at
                        // each site, so a cause added later cannot close a
                        // stream twice or overwrite the reason it ended.
                        const endStream = (reason: "client disconnect" | "timeout") => {
                            if (streamClosed) {
                                return;
                            }
                            closedBy = reason;
                            streamClosed = true;
                            response.close();
                        };

                        // Client disconnect handler
                        req.on("close", () => {
                            clientDisconnected = true;
                            endStream("client disconnect");
                        });

                        // The response's own end of the socket. Behind a
                        // TLS-terminating ingress that does not pass the
                        // client's disconnect upstream, `req` never closes
                        // (issue #85), and these are the other two ways the
                        // departure can surface. Each is reported as a client
                        // disconnect because that is what it is: the reader
                        // went, and the stream outlived it.
                        res.on("close", () => {
                            clientDisconnected = true;
                            endStream("client disconnect");
                        });
                        res.on("error", () => {
                            clientDisconnected = true;
                            endStream("client disconnect");
                        });

                        // Timeout handler
                        const timeout = setTimeout(
                            () => endStream("timeout"),
                            streamConfig.streamTimeoutMs);

                        // A write is the only thing that discovers a socket
                        // whose far end has gone, and a feed with nothing to
                        // say supplies none, so an abandoned stream can sit
                        // idle for the whole timeout. The heartbeat supplies
                        // the writes. A blank line is what the jinaga.js
                        // reader skips ("Skip blank lines",
                        // jinaga/dist/http/fetch.js), so a client sees the
                        // same messages whether or not heartbeats are on.
                        const heartbeat = streamConfig.heartbeatIntervalMs > 0
                            ? setInterval(() => {
                                if (streamClosed) {
                                    return;
                                }
                                try {
                                    res.write("\n", error => {
                                        if (error) {
                                            clientDisconnected = true;
                                            endStream("client disconnect");
                                        }
                                    });
                                } catch (error) {
                                    clientDisconnected = true;
                                    endStream("client disconnect");
                                }
                            }, streamConfig.heartbeatIntervalMs)
                            : null;

                        let messageCount = 0;

                        response
                            .next(data => {
                                messageCount++;
                                const writeStart = Date.now();

                                if (clientDisconnected) {
                                    Trace.warn(`[HttpConnection:${connectionId}] Attempted to write to disconnected client - Message #${messageCount}`);
                                    return;
                                }

                                try {
                                    const jsonData = JSON.stringify(data) + "\n\n";
                                    res.write(jsonData);
                                    const writeDuration = Date.now() - writeStart;

                                    if (writeDuration > 50) {
                                        Trace.warn(`[HttpConnection:${connectionId}] SLOW write operation - Duration: ${writeDuration}ms`);
                                    }
                                } catch (error) {
                                    Trace.error(`[HttpConnection:${connectionId}] ERROR writing message #${messageCount}: ${error}`);
                                }
                            })
                            .done(() => {
                                clearTimeout(timeout);
                                if (heartbeat) {
                                    clearInterval(heartbeat);
                                }
                                streamClosed = true;

                                Trace.info(`[HttpConnection:${connectionId}] Stream ended - Messages sent: ${messageCount}, Duration: ${Date.now() - openedAt}ms, Reason: ${closedBy ?? "done"}`);

                                try {
                                    if (!clientDisconnected) {
                                        res.socket?.end();
                                    }
                                } catch (error) {
                                    Trace.error(`[HttpConnection:${connectionId}] ERROR ending socket: ${error}`);
                                }
                            });
                    }
                })
                .catch(error => {
                    Trace.error(`[HttpConnection:${connectionId}] ERROR in stream method: ${error}`);
                    handleError(error, req, res, next);
                });
        }
        else {
            getMethod(user, req.params, req.query)
                .then(response => {
                    if (!response) {
                        sendRouteMiss(res);
                        next();
                    }
                    else {
                        res.type("json");
                        res.send(JSON.stringify(response));
                        next();
                    }
                })
                .catch(error => {
                    Trace.error(`[HttpConnection:${connectionId}] ERROR in get method: ${error}`);
                    handleError(error, req, res, next);
                });
        }
    };
}

/**
 * Where the challenge for the response's own server is kept.
 *
 * The handler factories in this file are module-level and shared by every
 * `HttpRouter`, so they hold no configuration of their own. The router carries
 * its challenge on each response instead, which is what lets one function send
 * every 401 (Constitution, Article 4) without the challenge being threaded
 * through each of them.
 */
const authenticationChallengeKey = "jinagaAuthenticationChallenge";

/** Carry this router's challenge on every response it answers. */
function carryAuthenticationChallenge(challenge: string): Handler {
    return (req, res, next) => {
        res.locals[authenticationChallengeKey] = challenge;
        next();
    };
}

/**
 * The one place this server answers 401.
 *
 * It sets the status and the `WWW-Authenticate` header together, so no route
 * can send one without the other: RFC 9110 §15.5.2 requires the header on every
 * 401, and before #324 no 401 this server sent carried one. The caller sends
 * the body, which differs by route and which #254 decides.
 */
function respondUnauthenticated(res: Response): Response {
    return res.status(401).set("WWW-Authenticate", challengeOf(res));
}

function challengeOf(res: Response): string {
    const challenge = res.locals[authenticationChallengeKey];
    // Every route of a router sits behind `carryAuthenticationChallenge`, so a
    // response that reached a handler carries the challenge its server was
    // configured with. A response that somehow did not is a wiring error, and a
    // 401 with the default challenge is still a well-formed answer, where a 401
    // with no challenge at all is the defect this closes.
    return typeof challenge === "string" ? challenge : authenticationChallenge();
}

function getAuthenticate<U>(method: ((req: RequestUser, params?: { [key: string]: string }) => Promise<U>)): Handler {
    return (req, res, next) => {
        const user = <RequestUser>(req as any).user;
        if (!user) {
            // The body `res.sendStatus(401)` used to send, now sent beside the
            // challenge that every 401 carries (#324).
            respondUnauthenticated(res).type("text").send("Unauthorized");
        }
        else {
            method(user, req.params)
                .then(response => {
                    res.type("json");
                    res.send(JSON.stringify(response));
                    next();
                })
                .catch(error => handleError(error, req, res, next));
        }
    };
}

function post<T, U>(
    parse: (input: any) => T,
    method: (user: RequestUser, message: T, params?: { [key: string]: string }) => Promise<U>,
    output: (result: U, res: Response, accepts: (type: string) => string | false) => void
): Handler {
    return (req, res, next) => {
        const user = <RequestUser>(req as any).user;
        const parsed = parseRequestInput(() => parse(req.body), req, res, next);
        if (!parsed.ok) {
            return;
        }
        const message = parsed.value;
        if (!message) {
            handleError(new Invalid(`${MISSING_BODY} ${describeContentType(req)}`), req, res, next);
            return;
        }
        method(user, message, req.params)
            .then(response => {
                if (!response) {
                    res.sendStatus(404);
                    next();
                }
                else {
                    output(response, res, (type) => req.accepts(type));
                    next();
                }
            })
        .catch(error => handleError(error, req, res, next));
    };
}

function postCreate<T>(
    parse: (request: Request) => T,
    method: (user: RequestUser, message: T) => Promise<void>
): Handler {
    return (req, res, next) => {
        const user = <RequestUser>(req as any).user;
        const parsed = parseRequestInput(() => parse(req), req, res, next);
        if (!parsed.ok) {
            return;
        }
        method(user, parsed.value)
            .then(_ => {
                res.sendStatus(201);
                next();
            })
            .catch(error => handleError(error, req, res, next));
    };
}

function postStringCreate(method: (user: RequestUser, message: string) => Promise<void>): Handler {
    return (req, res, next) => {
        const user = <RequestUser>(req as any).user;
        const parsed = parseRequestInput(() => parseTextBody(req), req, res, next);
        if (!parsed.ok) {
            return;
        }
        method(user, parsed.value)
            .then(_ => {
                res.sendStatus(201);
                next();
            })
            .catch(error => handleError(error, req, res, next));
    };
}

function postReadWithStreaming(
    method: (user: RequestUser, message: string, acceptType: string) => Promise<{
        resultStream: ResultStream<any>,
        csvMetadata?: CsvMetadata
    }>
): Handler {
    return (req, res, next) => {
        const user = <RequestUser>(req as any).user;
        const parsed = parseRequestInput(() => parseTextBody(req), req, res, next);
        if (!parsed.ok) {
            return;
        }

        // Check if Accept header explicitly prefers a specific format
        const acceptHeader = req.get('Accept');
        let acceptType: string = 'text/plain'; // Default for backward compatibility

        if (acceptHeader && acceptHeader !== '*/*') {
            // Only use req.accepts() when there's a specific preference
            const preferredType = req.accepts(['text/csv', 'application/x-ndjson', 'application/json', 'text/plain']);
            acceptType = preferredType ? String(preferredType) : 'text/plain';
        }

        method(user, parsed.value, acceptType)
            .then(({resultStream, csvMetadata}) => {
                outputReadResults(resultStream, res, acceptType, csvMetadata);
                next();
            })
            .catch(error => handleError(error, req, res, next));
    };
}

/**
 * The path the content routes live under, relative to wherever a host mounts
 * the handler. Stated here, once, because two parties have to agree on it: the
 * router that mounts the routes, and the host that must keep its body parsers
 * off them. A host that spelled it out itself would need editing whenever this
 * library moved the route, which is the coupling Constitution Article 8 names.
 * {@link exceptContentRoutes} derives the host's half from this.
 */
const contentRoutePrefix = "/content";

/** The route, as both `put` and `setOptions` address it. */
const contentRoute = `${contentRoutePrefix}/:factType/:factHash`;

/**
 * What distinguishes the read from the upload, in the path alone.
 *
 * Stated once because two parties read it: the route, and
 * {@link exceptContentRoutes}, which has only the path to tell a route that
 * streams its body from one that does not. A literal in either would drift
 * from the other the moment the read moved.
 */
const contentReadSuffix = "/read";

/** The read, as both `post` and `setOptions` address it (#283). */
const contentReadRoute = `${contentRoute}${contentReadSuffix}`;

function escapeForRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A path pattern that matches every request except the content upload, for a
 * host that mounts this handler at `mountPath`.
 *
 * Mount body parsers behind it:
 *
 * ```ts
 * app.use(exceptContentRoutes("/jinaga"), express.json());
 * app.use(exceptContentRoutes("/jinaga"), express.text());
 * app.use("/jinaga", handler);
 * ```
 *
 * The upload reads the request stream itself, so a parser in front of it
 * consumes the bytes before the route sees them and the write is refused as a
 * hash mismatch. The route does not try to recover a body that has already
 * been read, so keeping the parsers off it is the host's part.
 *
 * **The content read is not excluded** (#283). Its body is not an object's
 * bytes: it is a proof, in the same `text/plain` format `POST /feeds` takes,
 * and one format means one parser and one limit rather than two
 * (Constitution, Article 4). Excluding it would leave `express.text()` off a
 * route whose body only `express.text()` reads, and every content read would
 * answer 400 under exactly the host setup this function exists to produce.
 * The upload's exclusion is unchanged, so a host needs no edit.
 *
 * **The pattern ignores case**, because Express matches routes
 * case-insensitively by default. `PUT /JINAGA/CONTENT/...` reaches the content
 * route, so it has to miss the parsers too; a case-sensitive exclusion lets
 * exactly that request through to a consumed body. It also takes any run of
 * slashes after the mount path, for the same reason: Express routes
 * `/jinaga//content/...` to the content route too.
 */
export function exceptContentRoutes(mountPath: string): RegExp {
    // A mount path of "/" or "" leaves the routes at the root, and a trailing
    // slash would otherwise double up with the prefix's leading one.
    const mounted = mountPath.endsWith("/") ? mountPath.slice(0, -1) : mountPath;
    // Express reaches the content route through `/jinaga//content/...` as
    // well as `/jinaga/content/...`, so the exclusion takes any run of
    // slashes between the mount path and the prefix.
    const prefix = escapeForRegExp(contentRoutePrefix.replace(/^\//, ""));
    // The inner lookahead is what readmits the read. Express matches a `use`
    // pattern against the pathname alone, with no query string, so anchoring
    // the suffix at the end of the string reads the whole of what Express
    // routed. A path that merely contains the suffix elsewhere is still
    // excluded, which is the safe way round: an upload's hash is
    // percent-encoded, so it cannot hold a literal `/` and cannot end in this
    // suffix by accident.
    const read = escapeForRegExp(contentReadSuffix);
    return new RegExp(
        `^(?!${escapeForRegExp(mounted)}/+${prefix}/(?!.*${read}$))`, "i");
}

/**
 * `PUT /content/:factType/:factHash`.
 *
 * The route translates and nothing else (Constitution, Article 6): it reads
 * the identity the authentication layer attached, names the content key from
 * the path, gives {@link ContentService.write} the body to read, and turns the
 * code that comes back into a status. The order in which a write reaches its
 * answer is stated once, in the service, and no check here precedes, follows
 * or duplicates it. An absent identity is not screened out either: it reaches
 * the service as `null`, which is the `unauthenticated` answer RW-1 states.
 *
 * The body is never parsed. It reaches the service as a stream, so no body
 * parser buffers the upload and no Express limit applies to it. The only bound
 * is the fact's declared `maxBytes`, which the object store enforces as the
 * bytes arrive (#275).
 *
 * `factHash` arrives percent-encoded, because a content key's hash is base64
 * and may hold `/` or `+`. Express matches the route against the encoded path,
 * so an encoded `/` does not split a segment, and decodes the parameter after
 * it matches.
 *
 * Every answer is traced, by {@link traceContentWrite}. That is the operator's
 * only record of a refused upload (NF-3), because the code otherwise goes to
 * the client and nowhere else.
 */
function putContent(service: ContentService): Handler {
    return (req, res, next) => {
        const user = serializeUserIdentity(<RequestUser>(req as any).user);
        const key: FactReference = {
            type: req.params.factType,
            hash: req.params.factHash
        };
        // The request stream *is* the socket. Wherever the service stops
        // reading short of the end — a refusal that takes no bytes at all, or
        // a limit that stops at `maxBytes` (#275) — it ends its iteration over
        // the stream, and ending iteration over an `IncomingMessage` destroys
        // it and the socket with it. The client would then see a reset instead
        // of the code that refused it, which is the one thing it needs.
        //
        // So the service reads a pass-through rather than the request. `pipe`
        // does not carry its destination's destruction back to its source, so
        // the socket outlives the refusal and the response still goes out. It
        // adds no buffer beyond one high-water mark and leaves backpressure
        // reaching the client, so the declared limit is still what bounds the
        // upload and nothing here buffers the body.
        const body = new PassThrough();
        req.pipe(body);
        // A client that disconnects mid-upload leaves `req` closed without
        // ever emitting `end`, and `pipe` does not carry that to its
        // destination: the pass-through would stay open, and the staging read
        // would wait on it forever with its temporary file and descriptor
        // still held. Destroying the pass-through is what ends that read, and
        // the object store's own catch then abandons the write and removes the
        // temp file (#275).
        //
        // Destroyed without an error, so there is no `error` event to go
        // unhandled once the write has already returned — which is the case
        // whenever the service stopped reading early and destroyed the
        // pass-through itself, and a second destroy is then a no-op. The read
        // sees a premature close either way.
        req.on("close", () => {
            if (!req.readableEnded) {
                body.destroy();
            }
        });
        service.write(user, key, body)
            .then(response => {
                // Where the request did not reach its end, bytes of the
                // upload are still to come and nothing will read them: the
                // write either refused before it staged anything or stopped at
                // the limit. Ask for the connection to close, so the remainder
                // is neither drained nor left to a keep-alive that would read
                // it as the start of the next request.
                //
                // The condition is the stream's own state, not a list of
                // codes. It has to be: a small upload can arrive off the
                // socket in full before the write stops reading it, and then
                // nothing is outstanding and the connection is still good,
                // whichever code refused it. Which codes answer before the
                // body is read is the service's order to state in any case,
                // and a list here would go stale the moment it moved.
                //
                // Nothing is destroyed. The response has to reach the client,
                // and Node closes the socket once it has gone.
                if (!req.readableEnded) {
                    res.set("Connection", "close");
                }
                traceContentWrite(user, key, response.code);
                // `unauthenticated` is the one code that answers 401, and the
                // status it maps to is what decides the challenge, so the route
                // reads the status rather than naming the code again (#324).
                const status = statusOf(response.code);
                const answer = status === 401
                    ? respondUnauthenticated(res)
                    : res.status(status);
                answer.json({ code: response.code });
                next();
            })
            .catch(error => {
                // The same question the success path asks, of the same stream,
                // for the same reason: a write that rejected before reading the
                // body — a staging directory that cannot be created, a full
                // disk — leaves the upload outstanding, and a keep-alive
                // connection would read its remainder as the start of the next
                // request. Only the answer differs, and `handleError` picks it.
                if (!req.readableEnded) {
                    res.set("Connection", "close");
                }
                handleError(error, req, res, next);
            });
    };
}

/**
 * A field as it may appear inside a one-line log message.
 *
 * A content key arrives percent-decoded off the request path, so a caller can
 * put a newline in it: `PUT /content/Content.Document%0Acontent%20write:...`
 * decodes to a type carrying a line break, and the trace line would then end
 * mid-field with the rest of the caller's text beginning a line of its own.
 * Every line this server writes about a refused upload would then sit beside
 * lines the refused caller wrote, saying whatever they liked — `code=stored`
 * among them. A record that the subject of the record can forge is not one.
 *
 * So every control character becomes a visible escape of its code point, and
 * the escape character itself is escaped first, which keeps the mapping
 * injective: no two fields render alike, and a reader can recover the original
 * (Constitution, Article 4). Printable text is left exactly as it is, so an
 * ordinary line reads as it always did.
 */
function lineSafe(value: string): string {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, character =>
            `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * The line a content request writes: who asked, which key, and what they were
 * told (NF-3).
 *
 * One form for both routes, named once and spent by each (Constitution,
 * Article 2), so an operator greps `user=` once and a field added to the line
 * reaches the read and the write together. The verb is the only thing that
 * differs, and it is the caller's to say because it is the route's own name
 * for itself rather than anything the request carries.
 *
 * **Neither the object's bytes nor the proof's text is ever part of the
 * line.** Nothing but the identity, the key and the code reaches it, and none
 * of those is derived from the body. The key is the fact's own reference from
 * the path, which a write answers about rather than reads and a read names
 * rather than parses.
 *
 * `anonymous` stands for a caller with no identity, spelled as the stream log
 * lines above spell it, so one grep over a log finds both.
 *
 * Every field is escaped by {@link lineSafe}, because the key comes off the
 * request path and a caller who could end this line could write the next one
 * themselves.
 */
function contentTraceLine(
    verb: "read" | "write",
    user: UserIdentity | null,
    key: FactReference,
    code: string
): string {
    return `content ${verb}: user=${lineSafe(user?.id || "anonymous")} ` +
        `key=${lineSafe(key.type)}/${lineSafe(key.hash)} code=${lineSafe(code)}`;
}

/**
 * One line per content write (NF-3).
 *
 * The outcome decides the level, so an operator reading at `warn` sees every
 * upload that was refused or failed and none that succeeded. The codes that
 * say the object is in hand are named here; every other code is a refusal of
 * some kind, so the level follows from the pair rather than from a second list
 * that would have to be extended alongside `ResponseCode`.
 */
function traceContentWrite(user: UserIdentity | null, key: FactReference, code: string): void {
    const line = contentTraceLine("write", user, key, code);
    if (code === "stored" || code === "already_stored") {
        Trace.info(line);
    } else {
        Trace.warn(line);
    }
}

/**
 * One line per refused content read, and none for a read that is served
 * (NF-3, #341).
 *
 * A read that answers `ok` says only that a reader the rules admit was given
 * what they proved they could have, which an operator already expects of every
 * served read. Every other code is a refusal of some kind, and those are what
 * a probe looks like from the outside, so they are what goes in the log — at
 * the same level the write's refusals arrive at, so one read of a log at
 * `warn` covers the upload and the read together.
 *
 * Unlike the write, there is no level for a success here, because there is no
 * line for one. `ok` is the one code the read route does not log, and it is
 * named rather than derived from the status: the status is this function's
 * caller's translation of the code, and the code is what the service decided
 * (Constitution, Article 6).
 */
function traceContentRead(user: UserIdentity | null, key: FactReference, code: string): void {
    if (code === "ok") {
        return;
    }
    Trace.warn(contentTraceLine("read", user, key, code));
}

/**
 * The range a `Range` header asks for, or `undefined` where it asks for
 * nothing this route resolves.
 *
 * One `bytes` range is resolved: `bytes=a-b`, and the open-ended `bytes=a-`
 * whose end the object supplies. A suffix range, several ranges, a unit other
 * than bytes and a malformed value are all left unresolved, and the whole
 * object is served with 200 - which RFC 9110 S14.2 leaves a server free to do
 * for any `Range` it does not honour. Neither a suffix range nor a multipart
 * answer is in #283, and a range this object cannot satisfy is not refused
 * here either: `ContentService.read` resolves it against the object, which is
 * the only thing that says where the object ends.
 */
function requestedRange(header: string | undefined): RangeRequest | undefined {
    const match = /^bytes=(\d+)-(\d*)$/.exec((header ?? "").trim());
    if (match === null) {
        return undefined;
    }
    const start = Number(match[1]);
    const end = match[2] === "" ? undefined : Number(match[2]);
    // A run of digits can denote a number no integer arithmetic can bound. It
    // asks for no run of bytes this server can serve, so it is unresolved
    // rather than clamped to something the reader did not ask for.
    if (!Number.isSafeInteger(start) || (end !== undefined && !Number.isSafeInteger(end))) {
        return undefined;
    }
    return { start, end };
}

/**
 * `POST /content/:factType/:factHash/read`.
 *
 * The route translates and nothing else (Constitution, Article 6), exactly as
 * {@link putContent} does: it names the content key from the path, parses the
 * proof from the body, hands both to {@link ContentService.read}, and turns
 * the code that comes back into a status. The order in which a read reaches
 * its answer - RR-1 before the rules, and `forbidden` before the index is
 * consulted, so a refused reader cannot tell a stored object from a missing
 * one (RR-5, SEC-5) - is stated once, in the service. An absent identity is
 * not screened out here: it reaches the service as `null`, and which answer a
 * reader with no token gets is the rules' to give (jinaga-spec#118).
 *
 * `factHash` arrives percent-encoded, because a content key's hash is base64
 * and may hold `/` or `+`. Express matches the route against the encoded path,
 * so an encoded `/` does not split a segment, and decodes the parameter after
 * it matches.
 *
 * Every refusal is a JSON `{ code }` and carries nothing else, so the two
 * `forbidden` answers - one for a stored object and one for a fact that holds
 * none - are the same bytes. The headers below are set on an answer that
 * carries the object and on no other.
 *
 * Every refusal also writes one line to the log, through
 * {@link traceContentRead}: on `main` a refused read reached the client and
 * nothing else, so an operator had no record that a reader had been turned
 * away, nor of a caller working through keys one at a time (NF-3, #341).
 */
function postContentRead(
    service: ContentService,
    knownFactsOf: (user: RequestUser | null) => Promise<Declaration>,
    proofOf: (knownFacts: Declaration, input: string) => Proof
): Handler {
    return (req, res, next) => {
        const requestUser = <RequestUser | undefined>(req as any).user;
        const key: FactReference = {
            type: req.params.factType,
            hash: req.params.factHash
        };
        const range = requestedRange(req.get("Range"));

        (async () => {
            // Resolved before the parse, and outside the `catch` below. It
            // reaches the keystore, and a keystore that cannot answer is this
            // server failing rather than the reader asking badly: inside, an
            // outage would be reported to every reader as a 400 about their
            // own proof.
            const knownFacts = await knownFactsOf(requestUser ?? null);

            let proof: Proof | undefined;
            try {
                proof = proofOf(knownFacts, parseTextBody(req));
            } catch (error) {
                // A body this server cannot parse reaches the service as no
                // proof at all, and the service answers it: RR-1 is the first
                // question a read asks, so a body that is not a proof is a
                // bad request whoever sent it. It is not returned either: the
                // body of a content answer is the code, and a message on one
                // of the two 400s would make a second shape for one meaning.
                //
                // The parser's message is not traced, because it quotes the
                // text it stopped at — `Expected '(' but found '...'` — and
                // the proof's text is the one thing a read must never write
                // to a log (NF-3, #341). What an operator gets instead is the
                // `content read:` line below, which names the key and
                // `bad_request`, and the kind of the error here, which says a
                // parse failed without saying what failed to parse. The path
                // is the request target as it arrived, still percent-encoded,
                // so a caller cannot end this line from inside the key.
                Trace.warn(
                    `A content read body did not parse as a proof ` +
                    `(${error instanceof Error ? error.name : typeof error}) ` +
                    `(Path: ${req.path})`);
                proof = undefined;
            }

            const user = serializeUserIdentity(requestUser ?? null);
            const response = await service.read(user, key, proof, range);
            // Before the answer is sent, so a line is written whether or not
            // the reader is still there to receive it. `ok` writes none.
            traceContentRead(user, key, response.code);
            if (response.code !== "ok") {
                // As the upload does: the status decides the challenge, so
                // the one place that sends a 401 sends this one too (#324).
                const status = statusOf(response.code);
                const answer = status === 401
                    ? respondUnauthenticated(res)
                    : res.status(status);
                answer.json({ code: response.code });
                next();
                return;
            }

            // The object is named by its content hash and immutable under that
            // name, so the hash is the entity tag rather than something
            // derived from the response (RR-8). Quoted, because an entity tag
            // is a quoted string and a content hash is base64.
            res.set("ETag", `"${response.hash}"`);
            // Node's own setter, because Express's `res.type` and `res.set`
            // both append a charset to a type they recognize as text. These
            // are an object's bytes, and the fact's declaration said what they
            // are; a charset this server invented would say more than the
            // declaration does.
            res.setHeader("Content-Type", response.mediaType ?? "application/octet-stream");
            // RR-8. What a reader may have is decided per request, from rules
            // and a proof that can both change, so no shared cache may answer
            // for this server and no store may keep the bytes.
            res.set("Cache-Control", "private, no-store");
            // RR-9.
            res.set("Accept-Ranges", "bytes");
            if (response.range === undefined) {
                res.status(200);
                res.set("Content-Length", `${response.size}`);
            } else {
                res.status(206);
                res.set("Content-Range",
                    `bytes ${response.range.start}-${response.range.end}/${response.size}`);
                res.set("Content-Length", `${response.range.end - response.range.start + 1}`);
            }

            // Send the status and the headers before the first byte arrives.
            // An object is opened lazily, so a `pipe` alone writes nothing
            // until the filesystem answers, and until something is written
            // the response is still one a later handler could replace.
            res.flushHeaders();

            // The headers are out, so a failure from here on cannot be
            // reported as a status. Destroying the response ends the transfer
            // short of the length just promised, which is what tells the
            // reader the bytes are incomplete.
            response.content.on("error", error => {
                Trace.error(
                    `Reading the object of ${key.type} ${key.hash} failed: ` +
                    `${formatErrorWithStack(error)}`);
                res.destroy(error instanceof Error ? error : new Error(String(error)));
            });
            // `pipe` does not carry its destination's end back to its source,
            // so a reader that disconnects mid-object would leave the object
            // open with nothing to read it.
            res.on("close", () => response.content.destroy());
            response.content.pipe(res);
            // No `next()` on this path, as the feed stream's handler takes no
            // next either. The response is still being written, and the stack
            // below ends in Express's own handler for a request nothing
            // answered: it would overwrite a status that has not been flushed,
            // or tear down the socket once it has.
        })().catch(error => handleError(error, req, res, next));
    };
}

/**
 * The bucket a content request spends a token from.
 *
 * An identity is a provider and an id, and two providers may each issue the
 * same id, so a bucket is named by both rather than by the id alone. A caller
 * with no identity has none to name, so everyone sharing a remote address
 * shares a bucket: `req.ip` is the address Express resolves under the host's
 * own `trust proxy` setting, which is where a host behind a proxy states it
 * once instead of again here.
 *
 * The parts are encoded rather than joined with a separator, so the mapping
 * from caller to bucket is injective (Constitution, Article 4). Joining on a
 * character an id may itself contain would not be: a provider `a` issuing the
 * id `b:c` and a provider `a:b` issuing the id `c` both read as `user:a:b:c`,
 * and two distinct callers would then spend from one bucket, which is exactly
 * the per-caller limit failing. Encoding also keeps the identity namespace
 * clear of the address one, so no identity ever lands in the bucket an
 * address holds.
 */
function contentRateLimitKey(user: UserIdentity | null, req: Request): string {
    return user === null
        ? JSON.stringify(["ip", req.ip ?? "unknown"])
        : JSON.stringify(["user", user.provider, user.id]);
}

/**
 * Refuses a content request whose caller has spent their tokens, before the
 * request reaches the service (NF-3).
 *
 * One handler for the upload and the read, mounted from one
 * {@link ContentRateLimiter}, so a caller's content requests spend from one
 * bucket however they are spelled (#341). A second limiter would be a second
 * answer to how fast one caller may make content requests, and the
 * configuration has one axis (Constitution, Article 1); a bucket per route
 * would also leave a prober the whole of the other route's rate.
 *
 * It answers **before** {@link ContentService.write} or
 * {@link ContentService.read} runs, so a throttled request reveals nothing
 * about the key: not whether this replica holds the fact, not whether the fact
 * bears content, and not whether its object is already stored. That is also
 * why it decides nothing about authorization — the order in which a content
 * request reaches its answer stays in the service (Constitution, Article 6),
 * and the limiter sits ahead of all of it.
 *
 * The 429 carries `Retry-After` and no `{ code }` body. jinaga-spec's `Code`
 * has no rate-limit code, so there is none to send, and inventing one here
 * would put a second vocabulary beside the one the service answers in.
 *
 * `Connection: close` under the same rule the write's other early answers use:
 * a request refused before its body was read leaves the upload outstanding,
 * and a keep-alive connection would read the remainder as the start of the
 * next request. A read whose proof a host's parser has already read is past
 * that, and `readableEnded` is what says so, so the header goes on the
 * requests that have a remainder rather than on a route.
 *
 * Mounted only where a limit is configured, so an unlimited server runs no
 * limiter rather than one that admits everything.
 */
function limitContentRate(limiter: ContentRateLimiter): Handler {
    return (req, res, next) => {
        const user = serializeUserIdentity(<RequestUser>(req as any).user);
        const retryAfter = limiter.take(contentRateLimitKey(user, req));
        if (retryAfter === undefined) {
            next();
            return;
        }
        if (!req.readableEnded) {
            res.set("Connection", "close");
        }
        res.set("Retry-After", String(retryAfter));
        res.status(429).end();
    };
}

// The facts a registered feed starts from, in the order its specification
// declares its givens, which is the order the storage layer expects.
function startReferences(feedDefinition: FeedObject): FactReference[] {
    return feedDefinition.feed.given.map(g => feedDefinition.namedStart[g.label.name]);
}

function serializeUserIdentity(user: RequestUser | null): UserIdentity | null {
    if (!user) {
        return null;
    }
    return {
        provider: user.provider,
        id: user.id
    };
}

// The graph content type attaches the line reader straight to the request
// stream, so none of Express's body parsers — and none of their limits — sit in
// front of it. The reader's own bound is the only thing standing between a
// client that sends a body with no newline and the server's memory (issue
// #169). Passing no limit leaves the reader's default in one place rather than
// restating it here.
function inputSaveMessage(req: Request, maxLineBytes: number | undefined): GraphSource {
    if (req.is('application/x-jinaga-graph-v1')) {
        // Convert the request into a function that reads one line at a time.
        const readLine = createLineReader(req, { maxLineBytes });

        return new GraphDeserializer(readLine);
    }
    else {
        return {
            read: async (onEnvelopes) => {
                const message = parseSaveMessage(req.body);
                if (!message) {
                    throw new Invalid(MISSING_JSON_BODY);
                }
                await onEnvelopes(message.facts.map(fact => ({
                    fact: fact,
                    signatures: []
                })));
            }
        };
    }
}

function outputGraph(result: FactEnvelope[], res: Response, accepts: (type: string) => string | false) {
    if (accepts("application/x-jinaga-graph-v1")) {
        res.type("application/x-jinaga-graph-v1");
        const serializer = new GraphSerializer(
            (chunk: string) => res.write(chunk)
        );
        serializer.serialize(result);
        res.end();
    }
    else {
        res.type("json");
        const loadResponse: LoadResponse = {
            facts: result.map(r => r.fact)
        };
        res.send(JSON.stringify(loadResponse));
    }
}

function outputFeeds(result: FeedsResponse, res: Response, accepts: (type: string) => string | false) {
    res.type("json");
    res.send(JSON.stringify(result));
}

// An Error carries its stack, and a template literal drops it: interpolation
// calls toString(), which yields only the name and the message. `console.error`
// used to receive the Error as a second argument and render the stack itself,
// so moving to `Trace.error`, which takes one value, is what put the formatting
// here. V8's `stack` already opens with the name and message, so it is the
// whole of what the two-argument call used to show.
//
// Not exported from `src/index.ts`, so this is internal to the package.
export function formatErrorWithStack(error: unknown): string {
    return error instanceof Error && error.stack ? error.stack : String(error);
}

function outputReadResults(
    result: ResultStream<any>, 
    res: Response, 
    acceptType: string,
    csvMetadata?: CsvMetadata
) {
    // Use streaming output formatter
    outputReadResultsStreaming(result, res, acceptType, csvMetadata)
        .catch(error => {
            Trace.error(`Error in outputReadResults: ${formatErrorWithStack(error)}`);
            if (!res.headersSent) {
                // Without an explicit type, res.send of a string makes Express
                // infer text/html and label an error body as markup.
                res.type("text").status(500).send('Internal server error');
            }
        });
}

export interface RequestUser {
    provider: string;
    id: string;
    profile: ProfileMessage;
}

export class HttpRouter {
    handler: Handler;

    constructor(
        private factManager: FactManager,
        private authorization: Authorization & SubscriptionAuthorizer & CreationAuthorizer,
        private feedCache: FeedCache,
        private allowedOrigin: string | string[] | ((origin: string, callback: (err: Error | null, allow?: boolean) => void) => void),
        private feedStreamConfig: Partial<FeedStreamSessionConfig> = {},
        private maxSaveLineBytes?: number,
        // Accounting for what each feed instance costs to read. The router
        // owns it so that the polling handler and every streaming session
        // report into one set of totals; `traceFeedUsage` reports them.
        public readonly feedUsage: FeedAccounting = new FeedAccounting(),
        // The content logic, where this server is configured to hold objects.
        // Absent, the content routes are not mounted at all, so a `PUT` to one
        // is Express's own 404 and not a content answer.
        //
        // Last, after `feedUsage`, because this class is exported from
        // `src/index.ts`: inserting a parameter ahead of an optional one that
        // consumers already pass would silently bind their `FeedAccounting`
        // to this and leave `feedUsage` on its default.
        private contentService?: ContentService,
        /**
         * How fast one caller may make content requests (NF-3), where this
         * server is configured with a limit. Absent, content requests are not
         * limited: no limiter is mounted at all, so there is no unlimited
         * state of a bucket to represent (Constitution, Article 1).
         *
         * After `contentService`, for the reason stated on it.
         */
        private contentRateLimiter?: ContentRateLimiter,
        /**
         * The realm every `WWW-Authenticate` challenge names, defaulting to
         * `jinaga`, and the URL of this deployment's RFC 9728
         * protected-resource metadata document, absent by default
         * (jinaga-spec#205).
         *
         * After `contentRateLimiter`, for the reason stated on
         * `contentService`.
         */
        authenticationRealm?: string,
        resourceMetadataUrl?: string
    ) {
        const router = Router();
        const applyAllowOrigin = this.applyAllowOrigin.bind(this);
        // Ahead of every route, so each response carries the challenge that
        // `respondUnauthenticated` sends. Built here rather than per response,
        // and a value no quoted-string can hold throws from this constructor
        // rather than at the first refusal.
        router.use(carryAuthenticationChallenge(
            authenticationChallenge(authenticationRealm, resourceMetadataUrl)));
        router.get('/login', applyAllowOrigin, getAuthenticate(user => this.login(user)));
        router.post('/load', applyAllowOrigin, post(
            parseLoadMessage,
            (user, loadMessage) => this.load(user, loadMessage),
            outputGraph
        ));
        router.post('/save', applyAllowOrigin, postCreate(
            request => inputSaveMessage(request, this.maxSaveLineBytes),
            (user, graphSource) => this.save(user, graphSource)
        ));

        router.post('/read', applyAllowOrigin, postReadWithStreaming((user, input: string, acceptType: string) =>
            this.readWithStreaming(
                user,
                input,
                acceptType === 'text/csv' ? preProcessForCsv : preProcessForOther
            )
        ));
        router.post('/write', applyAllowOrigin, postStringCreate((user, input: string) => this.write(user, input)));
        router.post('/feeds', applyAllowOrigin, post(
            parseString,
            (user, input: string, accepts) => this.feeds(user, input),
            outputFeeds
        ));
        router.get('/feeds/:hash', applyAllowOrigin, getOrStream<FeedResponse>(
            (user, params, query) => this.feed(user, params, query),
            (user, params, query) => this.streamFeed(user, params, query),
            // Resolved here rather than in the handler, so the defaults a
            // deployment does not override are read from the one place that
            // states them, `defaultFeedStreamSessionConfig`, exactly as the
            // session reads the limits it takes from the same object.
            { ...defaultFeedStreamSessionConfig, ...this.feedStreamConfig }));
        // Mounted only where this server holds objects. A server configured
        // without them answers exactly as it did before (#282), and #283
        // mounts its read route on the same service.
        //
        // The `OPTIONS` response is registered here rather than with the
        // others below, so that the one condition governs both: the route and
        // the answer that describes it appear and disappear together. This
        // route is CORS-enabled like every other, and `setOptions` is the only
        // thing that emits `Access-Control-Allow-Methods` and
        // `-Allow-Headers`, so without it a browser upload carrying an
        // `Authorization` header is refused at the preflight and never
        // reaches the service.
        if (this.contentService) {
            // The limiter goes between the CORS header and the handler, so a
            // throttled request still carries `Access-Control-Allow-Origin` —
            // a browser cannot read a 429 it is not allowed to see — and still
            // answers before the service runs. The `OPTIONS` preflights below
            // are deliberately not limited: they carry no identity to spend a
            // token for, and refusing one would stop the upload or read they
            // describe from ever being sent.
            const limit: Handler[] = this.contentRateLimiter
                ? [limitContentRate(this.contentRateLimiter)]
                : [];
            router.put(contentRoute, applyAllowOrigin, ...limit, putContent(this.contentService));
            this.setOptions(router, contentRoute)
                .intendedForPut()
                .returningContent();
            // The same limiter instance, in the same place in the chain, so a
            // caller's reads and uploads spend from the one bucket their
            // identity names and a server with no limit configured mounts no
            // limiter on either route (#341).
            router.post(contentReadRoute, applyAllowOrigin, ...limit, postContentRead(
                this.contentService,
                user => this.getKnownFacts(user),
                (knownFacts, input) => this.proofOf(knownFacts, input)));
            // The read takes its proof as `text/plain` and answers with
            // content, which is what `/feeds` and `/read` do, so it describes
            // itself the same way. It needs the preflight for the same reason
            // the upload does: a reader carrying an `Authorization` header is
            // refused before the request is ever made without it.
            this.setOptions(router, contentReadRoute)
                .intendedForPost('text/plain')
                .returningContent();
        }

        // Respond to OPTIONS requests to describe the methods and content types
        // that are supported.
        this.setOptions(router, '/login')
            .intendedForGet()
            .returningContent();
        this.setOptions(router, '/load')
            .intendedForPost('application/json')
            .returningContent();
        this.setOptions(router, '/save')
            .intendedForPost('application/json', 'application/x-jinaga-graph-v1')
            .returningNoContent();
        this.setOptions(router, '/read')
            .intendedForPost('text/plain')
            .returningContent();
        this.setOptions(router, '/write')
            .intendedForPost('text/plain')
            .returningNoContent();
        this.setOptions(router, '/feeds')
            .intendedForPost('text/plain')
            .returningContent();
        this.setOptions(router, '/feeds/:hash')
            .intendedForGet()
            .returningContent();

        this.handler = router;
    }

    private login(user: RequestUser) {
        return Trace.dependency("login", user.provider, async () => {
            const userFact = await this.authorization.getOrCreateUserFact({
                provider: user.provider,
                id: user.id
            });
            return {
                userFact: userFact,
                profile: user.profile
            };
        });
    }

    private load(user: RequestUser, loadMessage: LoadMessage): Promise<FactEnvelope[]> {
        return Trace.dependency("load", "", async () => {
            const userIdentity = serializeUserIdentity(user);
            const result = await this.authorization.load(userIdentity, loadMessage.references);
            return result;
        });
    }

    private save(user: RequestUser | null, graphSource: GraphSource): Promise<void> {
        return Trace.dependency("save", "", async () => {
            const userIdentity = serializeUserIdentity(user);
            // Signatures are verified per flush as they stream in, but the
            // envelopes are accumulated and authorized as a single batch.
            // Otherwise, a graph body that flushes in chunks (GraphDeserializer
            // flushes every 20 facts) would authorize each chunk independently,
            // and a fact whose rule needs a predecessor from an earlier chunk
            // would fail with "The fact <type>:<hash> is not defined." (issue #175).
            const allEnvelopes: FactEnvelope[] = [];
            await graphSource.read(async (envelopes) => {
                if (!verifyEnvelopes(envelopes)) {
                    // A signature is part of the content being saved, not a
                    // credential for the request: whether it verifies depends
                    // only on the bytes sent, never on who sent them, on the
                    // rules, or on what the store holds. No token and no
                    // change of state could make this request succeed, so the
                    // body is simply wrong and the answer is 400, not the 403
                    // this server reserves for a fact the authorization rules
                    // refuse (issue #355).
                    throw new Invalid("The signatures on the facts are invalid.");
                }
                allEnvelopes.push(...envelopes);
            });
            try {
                await this.authorization.save(userIdentity, allEnvelopes);
            } catch (error) {
                throw toSaveAuthorizationError(error, allEnvelopes);
            }
        });
    }

    /**
     * Read with streaming support.
     * Uses readStream if available on the authorization object, otherwise falls back to read().
     * 
     * When CSV format is requested, validates that the specification contains only flat projections.
     */
    private async readWithStreaming(
        user: RequestUser | null, 
        input: string,
        preProcess: (specification: Specification) => CsvMetadata | undefined
    ): Promise<{
        resultStream: ResultStream<any>,
        csvMetadata?: CsvMetadata
    }> {
        return Trace.dependency("readWithStreaming", "", async () => {
            const knownFacts = await this.getKnownFacts(user);
            const parser = new SpecificationParser(input);
            parser.skipWhitespace();
            const declaration = parser.parseDeclaration(knownFacts);
            const specification = parser.parseSpecification();
            parser.expectEnd();

            var failures: string[] = this.factManager.testSpecificationForCompliance(specification);
            if (failures.length > 0) {
                throw new Invalid(failures.join("\n"));
            }

            const csvMetadata = preProcess(specification);

            const userIdentity = serializeUserIdentity(user);
            const start = this.selectStart(specification, declaration);
            const results = await this.authorization.read(userIdentity, start, specification);
            const extracted = extractResults(results);
            Trace.counter("facts_read", extracted.count);
            const resultStream = arrayToResultStream(extracted.result);

            return {
                resultStream,
                csvMetadata
            };
        });
    }

    private write(user: RequestUser | null, input: string): Promise<void> {
        return Trace.dependency("write", "", async () => {
            const knownFacts = await this.getKnownFacts(user);
            const parser = new SpecificationParser(input);
            parser.skipWhitespace();
            var declaration = parser.parseDeclaration(knownFacts);
            parser.expectEnd();

            const factRecords: FactRecord[] = [];
            for (const value of declaration) {
                if (!value.declared.fact) {
                    throw new Invalid("References are not allowed while saving.");
                }
                factRecords.push(value.declared.fact);
            }

            const userIdentity = serializeUserIdentity(user);
            const envelopes: FactEnvelope[] = factRecords
                .map(fact => ({
                    fact: fact,
                    signatures: []
                }));
            try {
                await this.authorization.save(userIdentity, envelopes);
            } catch (error) {
                // /write reaches the same authorization path as /save, so it
                // needs the same translation of predecessor-resolution
                // failures into a diagnosable 4xx (issue #182 finding 2).
                throw toSaveAuthorizationError(error, envelopes);
            }
        });
    }

    private feeds(user: RequestUser | null, input: string): Promise<FeedsResponse> {
        return Trace.dependency("feeds", "", async () => {
            const knownFacts = await this.getKnownFacts(user);
            const parser = new SpecificationParser(input);
            parser.skipWhitespace();
            const declaration = parser.parseDeclaration(knownFacts);
            const specification = parser.parseSpecification();
            // The whole body is the request. Text after the specification used
            // to be ignored here, so a body carrying two specifications
            // registered the feeds of the first and reported nothing, while
            // `/read`, `/write` and the content read route all refused the
            // same body. One body, one meaning (Constitution, Article 4), and
            // the refusal is the parser's own, as on those routes. Trailing
            // whitespace is not text: `expectEnd()` skips it, so a client that
            // ends its body with a newline is unaffected (issue #322).
            parser.expectEnd();
            const start = this.selectStart(specification, declaration);

            // Verify that the specification is compliant with purge conditions
            var failures: string[] = this.factManager.testSpecificationForCompliance(specification);
            if (failures.length > 0) {
                throw new Invalid(failures.join("\n"));
            }

            const namedStart = specification.given.reduce((map, g, index) => ({
                ...map,
                [g.label.name]: start[index]
            }), {} as ReferencesByName);

            // Accept the subscription whatever the rules say about it today,
            // and report what they say. Even when no rule applies at all, the
            // per-page check inside streamFeed / feed answers "denied" and
            // keeps the stream alive, so the client can be served the moment a
            // rule names it. Failing /feeds here would force the client onto a
            // re-subscribe poll loop.
            //
            // The subscription registers the specification's own feeds. The
            // reader is not part of them, and nothing about this decision
            // reaches the page read: every page of every feed is read through
            // `feedWithDistribution`, which checks that page for the reader
            // who asks for it (issue #333).
            const userIdentity = serializeUserIdentity(user);
            const distribution = await this.authorization.decideDistribution(userIdentity, specification, namedStart);
            if (distribution.decision === "denied") {
                // Structured, dashboard-observable signal that a feed was
                // registered without an applicable distribution rule (issue
                // #168 S3). The metric name is stable so a backend sees
                // bounded cardinality; the denial code (a fixed 4-value enum)
                // is the measurement dimension, so authoring errors
                // (no-matching-rule / spec-more-restrictive-than-rule) are
                // distinguishable from auth states (principal-excluded /
                // not-authenticated) in CI and dashboards without grepping
                // logs. The human-readable line is retained for correlation.
                Trace.metric("distribution.unmatched", { [distribution.code]: 1 });
                Trace.warn(`/feeds accepting spec without applicable distribution rule (${distribution.code}): ${distribution.reason}`);
            }

            // Classify the spec's distribution decision once; it applies to
            // every feed hash the spec produces (issue #168 S1). Registration
            // and keep-alive are unchanged — reactive and denied feeds are
            // still accepted and served exactly as before; this only reports
            // the decision.
            //
            // S2: the decision is recomputed on every POST /feeds — it is NOT
            // cached by feed hash — so a repeated request always returns the
            // correct *per-user* decision. A feed hash is shared across users,
            // since it excludes the requester's identity: the same hash is
            // `authorized` for a permitted user and `denied` for another, and
            // a `reactive` decision becomes `authorized` once a rule names the
            // reader. Caching the FeedDecision by hash would leak one user's
            // decision to another. addFeeds stays idempotent on the hash; only
            // the classification is per-request.
            const feedHashes = this.feedCache.addFeeds(buildFeeds(specification), namedStart);
            const decisions: FeedDecision[] = feedHashes.map(hash => ({
                feed: hash,
                decision: distribution.decision,
                ...(distribution.code !== undefined ? { code: distribution.code } : {}),
                reason: distribution.reason
            }));

            return {
                feeds: feedHashes,
                decisions
            }
        });
    }

    private async queryFeed(
        feedHash: string,
        userIdentity: UserIdentity | null,
        feedDefinition: FeedObject,
        bookmark: string
    ): Promise<FeedResult> {
        const specification = feedDefinition.feed;
        const start = startReferences(feedDefinition);
        // Both paths through this function are reads of the same feed
        // instance, and both cost query time whether they end in a page, an
        // empty page or a denial, so the read is accounted for in `finally`.
        const keys = feedKeys(feedDefinition);
        const startedAt = Date.now();
        try {
            // One path, for every reader of every feed. A "denied" result
            // means the streaming / polling caller serves an empty page and
            // keeps the subscription alive.
            return await this.authorization.feedWithDistribution(userIdentity, specification, start, bookmark);
        }
        finally {
            this.feedUsage.recordRead(keys, bookmark, Date.now() - startedAt);
        }
    }

    private feed(user: RequestUser | null, params: { [key: string]: string }, query: qs.ParsedQs): Promise<FeedResponse | null> {
        return Trace.dependency("feed", params["hash"], async () => {
            const feedHash = params["hash"];
            if (!feedHash) {
                // No hash in the route at all — a wrong URL, not a feed lookup.
                return null;
            }

            const feedDefinition = await this.feedCache.getFeed(feedHash);
            if (!feedDefinition) {
                // Known route, but the feed hash is unknown or expired. Signal
                // this distinctly (issue #168 S4) so the client can re-register
                // via POST /feeds instead of treating it as a routing error.
                throw new FeedNotFound(feedHash);
            }

            const bookmark = query["b"] as string ?? "";

            const userIdentity = serializeUserIdentity(user);
            const result = await this.queryFeed(feedHash, userIdentity, feedDefinition, bookmark);
            if (result.type === "denied") {
                // The subscription has been accepted; treat poll-time
                // distribution failures as an empty page so the client
                // can keep polling and pick up results when an
                // authorizing fact arrives.
                return { references: [], bookmark } as FeedResponse;
            }
            // Return distinct fact references from all the tuples.
            const references = result.feed.tuples.flatMap(t => t.facts).filter((value, index, self) =>
                self.findIndex(f => f.hash === value.hash && f.type === value.type) === index
            );
            const response: FeedResponse = {
                references,
                bookmark: result.feed.bookmark
            };
            return response;
        });
    }

    private async streamFeed(user: RequestUser | null, params: { [key: string]: string }, query: qs.ParsedQs): Promise<Stream<FeedResponse> | null> {
        const connectionId = Math.random().toString(36).substring(2, 10);

        const feedHash = params["hash"];
        if (!feedHash) {
            // No hash in the route at all — a wrong URL, not a feed lookup.
            return null;
        }

        const feedDefinition = await this.feedCache.getFeed(feedHash);
        if (!feedDefinition) {
            // Known route, but the feed hash is unknown or expired. Signal
            // this distinctly (issue #168 S4) so the client can re-register
            // via POST /feeds instead of treating it as a routing error.
            throw new FeedNotFound(feedHash);
        }

        const bookmark = query["b"] as string ?? "";

        const userIdentity = serializeUserIdentity(user);
        const start = startReferences(feedDefinition);
        const givenHash = computeObjectHash(feedDefinition.namedStart);

        const stream = new Stream<FeedResponse>();

        // The session serializes every fetch and stream operation through a
        // single bookmark-driven query cycle. Inverse and anchor observers
        // only enqueue references onto a waitlist and wake the cycle; they
        // never fetch or stream directly. This removes the race between
        // listener callbacks and bookmark mutation, guarantees tuple
        // completeness, and ensures no update is lost between pages.
        const session = new FeedStreamSession(
            // One dependency per cycle of the session's query loop, named
            // apart from the polling path's `feed` so the two are
            // distinguishable in a trace. Issue #189: the streaming path ran
            // this query on every wake and recorded nothing, which is why
            // #187's stampede left no record of when or where. The wrapper
            // goes here rather than inside `queryFeed`, because the polling
            // handler already wraps its own call and would otherwise record
            // each poll twice.
            (b: string) => Trace.dependency("feedStream", feedHash,
                () => this.queryFeed(feedHash, userIdentity, feedDefinition, b)),
            this.factManager,
            feedDefinition,
            start,
            givenHash,
            stream,
            bookmark,
            connectionId,
            this.feedStreamConfig,
            this.feedUsage,
            // What can change this reader's standing under the rules, so a
            // refused page is retried when it does (issue #333).
            this.authorization.distributionUserFactTypes()
        );

        stream.done(() => session.dispose());
        session.start();

        return stream;
    }

    private async getKnownFacts(user: RequestUser | null): Promise<Declaration> {
        if (user) {
            const userFact = await this.authorization.getOrCreateUserFact({
                provider: user.provider,
                id: user.id
            });
            return [
                {
                    name: "me",
                    declared: {
                        fact: userFact,
                        reference: {
                            type: userFact.type,
                            hash: userFact.hash
                        }
                    }
                }
            ];
        }
        else {
            return [];
        }
    }

    /**
     * The proof a content read carries, parsed from the text format
     * `POST /feeds` already takes: a declaration of the facts, then the
     * specification, with the givens chosen from the declaration by name.
     *
     * One format serves both (Constitution, Article 4). A client that can
     * subscribe to a feed can prove a content read with the same text, so
     * there is not a second way to say the same thing, and the parser's own
     * refusals - a duplicate name, a disconnected specification - are the
     * refusals here too.
     *
     * Only parsing happens here, and it reads nothing but `input`, so
     * everything it throws is about the text a reader sent. Whether the proof
     * is one this replicator can reason about is RR-1, and whether the rules
     * return the key through it is RR-3 and RR-4; `ContentService` asks both,
     * and neither is restated. A given bound to a fact of another type is one
     * of those questions: the store holds no such given, so jinaga-spec answers
     * it 403 (`given-not-held`), and `bindGivens` does not refuse it here.
     *
     * The whole body has to be the proof. A proof decides what a reader may
     * have, so text after it that nothing reads would let a reader believe
     * they had narrowed what they asked for while the specification that ran
     * was the one before it. `/read`, `/write` and `POST /feeds` all end their
     * input the same way; `POST /feeds` was the one route that did not, which
     * was a leniency of that route rather than a property of the format, and
     * issue #322 removed it.
     */
    private proofOf(knownFacts: Declaration, input: string): Proof {
        const parser = new SpecificationParser(input);
        parser.skipWhitespace();
        const declaration = parser.parseDeclaration(knownFacts);
        const specification = parser.parseSpecification();
        parser.expectEnd();
        return {
            specification,
            givens: this.bindGivens(specification, declaration)
        };
    }

    /**
     * The start facts of a request to `/read` or `/feeds`: the fact its
     * declaration binds to each given, which has to be of the given's type.
     *
     * A declaration may name a fact of any type under a given's name, which is
     * the one thing about the binding a request can get wrong, so it is refused
     * here, once for both routes. `/read` had no such check and passed the
     * mistyped reference to the store, which refuses it on Postgres with an
     * error the router classifies as neither `Invalid` nor `Forbidden` and so
     * answers 500, and answers rather than refuses on `MemoryStore`. `/feeds`
     * compared the types itself. {@link holdsLabel} is now the one statement of
     * the rule (issue #347). The content read asks it too, in the service,
     * where the answer is 403 rather than 400.
     */
    private selectStart(specification: Specification, declaration: Declaration): FactReference[] {
        const start = this.bindGivens(specification, declaration);
        specification.given.forEach(({ label }, i) => {
            if (!holdsLabel(start[i], label)) {
                throw new Invalid(`The type of start fact ${label.name} (${start[i].type}) does not match the type of input ${label.name} (${label.type})`);
            }
        });
        return start;
    }

    /**
     * The fact a declaration binds to each given of a specification, in the
     * order the specification declares them.
     *
     * One fact per given, found by the given's own name, so a request can
     * neither miss a start fact nor carry a surplus one. There is no count to
     * check afterwards, because no declaration can produce a count that differs
     * (Constitution, Article 3).
     */
    private bindGivens(specification: Specification, declaration: Declaration): FactReference[] {
        return specification.given.map(input => {
            const declaredFact = declaration.find(d => d.name === input.label.name);
            if (!declaredFact) {
                throw new Invalid(`No fact named ${input.label.name} was declared`);
            }
            return declaredFact.declared.reference;
        });
    }

    private setOptions(router: Router, path: string): OptionsConfiguration {
        const addOptions = (allowedMethods: string[], allowedHeaders: string[], exposedHeaders: string[], allowedTypes: string[]) => {
            router.options(path, this.applyAllowOrigin.bind(this), (req: Request, res: Response) => {
                res.set('Allow', allowedMethods.join(', '));
                res.set('Access-Control-Allow-Methods', allowedMethods.join(', '));
                res.set('Access-Control-Allow-Headers', allowedHeaders.join(', '));
                res.set('Access-Control-Expose-Headers', exposedHeaders.join(', '));
                if (allowedTypes.length > 0) {
                    res.set('Accept-Post', allowedTypes.join(', '));
                }
                res.status(204).send();
            });
        }

        return {
            intendedForGet: () => {
                addOptions(['GET', 'OPTIONS'], ['Accept', 'Authorization'], [], []);
                return {
                    returningContent: () => { },
                    returningNoContent: () => { }
                };
            },
            intendedForPut: (...contentTypes: string[]) => {
                return {
                    // A content upload carries bytes and reads back a JSON
                    // `{ code }`, so it needs the same headers a POST that
                    // returns content does.
                    returningContent: () => {
                        addOptions(
                            ['PUT', 'OPTIONS'],
                            ['Content-Type', 'Accept', 'Authorization'],
                            [],
                            contentTypes);
                    }
                };
            },
            intendedForPost: (...contentTypes: string[]) => {
                return {
                    returningContent: () => {
                        addOptions(
                            ['POST', 'OPTIONS'],
                            ['Content-Type', 'Accept', 'Authorization'],
                            ['Accept-Post'],
                            contentTypes);
                    },
                    returningNoContent: () => {
                        addOptions(
                            ['POST', 'OPTIONS'],
                            ['Content-Type', 'Authorization'],
                            ['Accept-Post'],
                            contentTypes);
                    }
                };
            }
        };
    }

    private applyAllowOrigin(req: Request, res: Response, next: NextFunction) {
        // Specify the allowed origins.
        let requestOrigin = req.get('Origin');

        if (typeof this.allowedOrigin === 'string') {
            // If allowedOrigin is a string, use it as the value of the Access-Control-Allow-Origin header
            res.set('Access-Control-Allow-Origin', this.allowedOrigin);
            next();
        } else if (Array.isArray(this.allowedOrigin)) {
            // If allowedOrigin is an array, check if the request's origin is in the array
            if (requestOrigin && this.allowedOrigin.includes(requestOrigin)) {
                res.set('Access-Control-Allow-Origin', requestOrigin);
            }
            next();
        } else if (typeof this.allowedOrigin === 'function' && requestOrigin) {
            // If allowedOrigin is a function, call it with the request's origin
            this.allowedOrigin(requestOrigin, (err, allow) => {
                if (err) {
                    next(err);
                } else if (allow) {
                    res.set('Access-Control-Allow-Origin', requestOrigin);
                }
                next();
            });
        } else {
            next();
        }
    }
}

function preProcessForCsv(specification: Specification): CsvMetadata | undefined {
    const csvMetadata = validateSpecificationForCsv(specification);

    if (!csvMetadata.isValid) {
        throw new Invalid(
            `Specification is not compatible with CSV format:\n\n` +
            csvMetadata.errors.join('\n\n') +
            `\n\nHint: CSV requires flat projections with single-valued fields. ` +
            `Avoid nested specifications.`
        );
    }
    return csvMetadata;
}

function preProcessForOther(specification: Specification): CsvMetadata | undefined {
    // For non-CSV formats, no special preprocessing is needed.
    return undefined;
}

function parseString(input: any): string {
    if (typeof input !== 'string') {
        throw new Invalid("Expected a string. Check the content type of the request.");
    }
    return input;
}

function extractResults(obj: any): { result: any, count: number } {
    if (Array.isArray(obj)) {
        const projectedResults: ProjectedResult[] = obj;
        const results = projectedResults.map(r => extractResults(r.result));
        const count = results.reduce((acc, res) => acc + res.count + 1, 0);
        return { result: results.map(r => r.result), count };
    }
    else if (obj instanceof Date) {
        // Preserve Date objects as-is
        return { result: obj, count: 0 };
    }
    else if (obj !== null && typeof obj === "object") {
        const keys = Object.keys(obj);
        const results = keys.reduce((acc, key) => {
            const extracted = extractResults(obj[key]);
            acc.result[key] = extracted.result;
            acc.count += extracted.count;
            return acc;
        }, { result: {} as any, count: 0 });
        return results;
    }
    else {
        return { result: obj, count: 0 };
    }
}

// A known/expired feed hash missed the feed cache. Distinct from a route
// miss (wrong URL) so clients can tell "unknown/expired feed hash" — which is
// recoverable by re-registering via POST /feeds — from "wrong URL" (issue
// #168 S4). handleError maps this to a 404 with a machine-readable body.
export class FeedNotFound extends Error {
    constructor(public readonly feedHash: string) {
        super(`Feed not found: ${feedHash}`);
        this.name = "FeedNotFound";
    }
}

// Both message shapes below are matched by prose, because jinaga reports a
// missing predecessor as a plain Error. That is fragile: an upstream wording
// change silently turns these back into 500s (issue #182 finding 5). The
// end-to-end cases in test/http/errorStatusMappingSpec.ts drive the real
// AuthorizationEngine so that drift fails the build.
//
// jinaga 6.11.3 landed the typed errors of jinaga.js#234, so the topological
// sort's failure is now an instanceof check below. One prose pattern remains:
// specification-runner still reports its missing fact as a plain Error.

// Authorization rule evaluation reports a missing predecessor as a plain
// Error of this shape (specification-runner.ts in jinaga, still untyped as of
// 6.11.3). It surfaces when the client's save request didn't include the full
// closure of facts a rule needs to walk. Map it to a diagnosable 4xx instead
// of an opaque 500 (issue #175).
const FACT_NOT_DEFINED_PATTERN = /^The fact (\S+):(\S+) is not defined\.$/;

function toSaveAuthorizationError(error: any, envelopes: FactEnvelope[]): any {
    if (!(error instanceof Error)) {
        return error;
    }

    const describeBatch = () => {
        const factTypesInBatch = Array.from(new Set(envelopes.map(e => e.fact.type))).join(", ");
        return `${envelopes.length} fact(s) in the request (types: ${factTypesInBatch})`;
    };

    // The batch named a predecessor that is in neither the batch nor storage,
    // so the topological sort could never reach the facts that depend on it.
    // A client data problem, not a server fault (issue #182 finding 1).
    if (error instanceof PredecessorNotResolvedError) {
        const missing = error.missingPredecessors.map(r => `${r.type}:${r.hash}`);
        const unresolved = error.unresolvedFacts.map(r => `${r.type}:${r.hash}`);
        Trace.warn(
            `Save authorization could not resolve ${missing.length} predecessor(s) [${missing.join(", ")}] ` +
            `needed by ${unresolved.length} fact(s) [${unresolved.join(", ")}] among ${describeBatch()}.`
        );
        const advice = `Send the full closure of predecessors together, or commit the predecessors first.`;
        if (missing.length === 1) {
            return new Invalid(
                `The fact ${missing[0]} is named as a predecessor, but it was not found in storage ` +
                `and was not included in the request. ${advice}`
            );
        }
        if (missing.length > 1) {
            return new Invalid(
                `${missing.length} facts are named as predecessors, but they were not found in storage ` +
                `and were not included in the request: ${missing.join(", ")}. ${advice}`
            );
        }
        // The engine could not attribute the failure to specific references.
        return new Invalid(
            `${unresolved.length} fact(s) could not be authorized because one or more predecessors ` +
            `were not found in storage and were not included in the request. ${advice}`
        );
    }

    const notDefined = FACT_NOT_DEFINED_PATTERN.exec(error.message);
    if (notDefined) {
        const [, factType, factHash] = notDefined;
        Trace.warn(
            `Save authorization could not resolve predecessor ${factType}:${factHash} ` +
            `among ${describeBatch()}.`
        );
        return new Invalid(
            `The fact ${factType}:${factHash} is required to authorize this save but was not included in the request. ` +
            `Ensure the full closure of predecessors needed by your authorization rules is sent together.`
        );
    }

    return error;
}

// post() serves both a JSON route (/load) and a text route (/feeds), so its
// message names no particular parser; the single-content-type entry points
// keep the specific hint they have always given.
const MISSING_BODY = 'The request body is empty or could not be read. Ensure that the body parser for this Content-Type is registered.';
// A host that registers no parser gets a body it cannot read; a host that
// registers one over the content routes gets the opposite problem, because
// those routes read the request stream themselves and a parser would have
// consumed it first (#282). Both ends of that are the host's to fix, so both
// are named here.
const MISSING_JSON_BODY = 'Ensure that you have called app.use(express.json()), and that it does not cover the content routes, which read their own body.';
const MISSING_TEXT_BODY = 'Expected Content-Type text/plain. Ensure that you have called app.use(express.text()), and that it does not cover the content routes, which read their own body.';

// A request body that fails to parse is a client error. Both this module's
// parseString and jinaga's message parsers signal that by throwing
// synchronously from the handler, where Express hands it to its default error
// handler and reports 500. Classify parse failures as Invalid so handleError
// renders a 400 (issue #182 finding 3).
function toInvalidInput(error: any): Invalid {
    if (error instanceof Invalid) {
        return error;
    }
    return new Invalid(error instanceof Error ? error.message : String(error));
}

// /read and /write accept text/plain only, so every unreadable body there has
// the same cause and deserves the same actionable hint. Checking req.body here
// rather than deferring to parseString keeps a missing body parser — the common
// misconfiguration — from being reported with parseString's generic
// content-type message.
function parseTextBody(req: Request): string {
    const body = req.body;
    if (typeof body !== 'string' || !body) {
        throw new Invalid(`${MISSING_TEXT_BODY} ${describeContentType(req)}`);
    }
    return body;
}

// Naming what arrived turns "check your setup" into something the caller can
// act on without guessing which end is misconfigured. The value is echoed from
// the request, so cap it: a real content type is short, and the body should
// not grow with whatever the caller chose to send.
const MAX_ECHOED_CONTENT_TYPE = 80;

function describeContentType(req: Request): string {
    const contentType = req.get('Content-Type');
    if (!contentType) {
        return `No Content-Type header was received.`;
    }
    const echoed = contentType.length > MAX_ECHOED_CONTENT_TYPE
        ? `${contentType.substring(0, MAX_ECHOED_CONTENT_TYPE)}…`
        : contentType;
    return `Received Content-Type: ${echoed}.`;
}

function parseRequestInput<T>(
    parse: () => T,
    req: Request,
    res: Response,
    next: NextFunction
): { ok: true, value: T } | { ok: false } {
    try {
        return { ok: true, value: parse() };
    } catch (error) {
        handleError(toInvalidInput(error), req, res, next);
        return { ok: false };
    }
}

// A route miss (no :hash in the URL) is a 404 just like a feed-cache miss,
// but for a different reason. Send a machine-readable body so a client can
// always tell "wrong URL" from "re-subscribe via POST /feeds" (issue #182
// finding 6); handleError sends "feed_not_found" for the latter.
function sendRouteMiss(res: Response) {
    res.type("text");
    res.status(404).send("not_found");
}

// These bodies are diagnostics, not markup, but they quote client-supplied
// text: a Content-Type header, a fact type named in a parse failure. The
// response is text/plain and marked nosniff, yet that is the content type
// saying so — neutralize the characters that could start markup here, at the
// one place every error body is written, so the guarantee does not rest on a
// header a proxy or a later edit could change. Quotes are left alone: they
// only matter inside a tag, which escaping '<' already prevents, and messages
// quote identifiers routinely.
const HTML_META_CHARACTERS: { [character: string]: string } = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;"
};

function sanitizeErrorBody(message: string): string {
    return message.replace(/[&<>]/g, character => HTML_META_CHARACTERS[character]);
}

function handleError(error: any, req: Request, res: Response, next: NextFunction) {
    const requestPath = req.path;
    // Error bodies are plain text built partly from client-supplied input, so
    // stop a browser from sniffing one as markup.
    res.set("X-Content-Type-Options", "nosniff");
    if (error instanceof FeedNotFound) {
        Trace.warn(`Feed not found: ${error.feedHash} (Path: ${requestPath})`);
        res.type("text");
        res.status(404).send("feed_not_found");
    } else if (error instanceof Unauthenticated) {
        // Refused for want of a token, which is a different answer from
        // `Forbidden` and the only one that asks the client to authenticate
        // (#324). No 403 below carries a challenge.
        Trace.warn(`Unauthenticated: ${error.message} (Path: ${requestPath})`);
        res.type("text");
        respondUnauthenticated(res).send(sanitizeErrorBody(error.message));
    } else if (error instanceof Forbidden) {
        Trace.warn(`Forbidden: ${error.message} (Path: ${requestPath})`);
        res.type("text");
        res.status(403).send(sanitizeErrorBody(error.message));
    } else if (error instanceof Invalid) {
        Trace.warn(`Invalid: ${error.message} (Path: ${requestPath})`);
        res.type("text");
        res.status(400).send(sanitizeErrorBody(error.message));
    } else if (error instanceof PayloadTooLarge) {
        // The request was refused for its size, not its content, so the
        // message names the limit and nothing the client sent.
        Trace.warn(`Payload too large: ${error.message} (Path: ${requestPath})`);
        res.type("text");
        res.status(413).send(sanitizeErrorBody(error.message));
    } else {
        // Classification above is an allow-list, so anything reaching here is
        // unclassified — including genuine internal failures whose message can
        // name internal hosts or credentials. Keep the detail in the trace and
        // send a generic body to the caller (issue #182 finding 4).
        Trace.error(`Error: ${error.message} (Path: ${requestPath})`);
        res.type("text");
        res.status(500).send("Internal server error");
    }
    next();
}

interface OptionsConfiguration {
    intendedForGet(): ResponseConfiguration;
    intendedForPut(...contentTypes: string[]): ContentResponseConfiguration;
    intendedForPost(...contentTypes: string[]): ResponseConfiguration;
}

interface ContentResponseConfiguration {
    returningContent(): void;
}

interface ResponseConfiguration {
    returningContent(): void;
    returningNoContent(): void;
}
