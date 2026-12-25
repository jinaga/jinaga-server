/**
 * A request whose body exceeded a limit this server imposes, independently of
 * whether the body is well formed. `handleError` in `router.ts` maps it to
 * `413 Payload Too Large` and sends `message` as the body, so a message names
 * the limit that was passed rather than describing the content.
 *
 * This lives apart from the route that first needed it because the save and
 * read paths bound different things and both answer with the same status.
 */
export class PayloadTooLarge extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PayloadTooLarge";
        // Restore the prototype chain so `instanceof` survives the ES5 target
        // that `tsc` compiles Error subclasses down to.
        Object.setPrototypeOf(this, PayloadTooLarge.prototype);
    }
}

/**
 * A request refused for want of an identity, where an identity is what would
 * lift the refusal. `handleError` in `router.ts` maps it to `401 Unauthorized`
 * and sends `message` as the body, together with the authentication challenge
 * RFC 9110 §15.5.2 requires on a 401.
 *
 * This is the refusal a token can lift. A refusal of the request's *shape*, or
 * of the named reader a rule does not admit, is the same to every reader and no
 * token changes it: that stays `Forbidden` and answers 403 (#324).
 *
 * It lives beside `PayloadTooLarge` rather than with the route that first
 * needed it, because the read path and the content routes both reach this
 * status and neither owns it.
 */
export class Unauthenticated extends Error {
    constructor(message: string) {
        super(message);
        this.name = "Unauthenticated";
        // Restore the prototype chain so `instanceof` survives the ES5 target
        // that `tsc` compiles Error subclasses down to.
        Object.setPrototypeOf(this, Unauthenticated.prototype);
    }
}
