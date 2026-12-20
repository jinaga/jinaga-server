/**
 * The authentication challenge this server sends on a 401.
 *
 * RFC 9110 §15.5.2 requires a `WWW-Authenticate` header on every 401, and RFC
 * 6750 §3 requires a Bearer challenge to carry at least one parameter. The form
 * is decided in jinaga-spec#205: every 401 carries `Bearer realm="<realm>"`,
 * and a deployment that publishes RFC 9728 protected-resource metadata adds
 * `resource_metadata="<url>"`.
 *
 * The challenge is built here and nowhere else, so no route can send a 401 with
 * a different one (Constitution, Article 4). The two settings behind it are the
 * only degrees of freedom a deployment has over it, and everything else about
 * the header is derived from them (Article 2).
 */

/**
 * The realm a deployment that names none authenticates against. Stated once
 * here, so the default is not spelled a second time at the places that send a
 * challenge.
 */
export const defaultAuthenticationRealm = "jinaga";

/**
 * The challenge for a deployment's realm and, where it publishes one, its
 * protected-resource metadata document.
 *
 * Throws a `RangeError` for a value that cannot appear in an HTTP
 * quoted-string, so a deployment configured with one fails at startup rather
 * than sending a malformed header at the first refusal.
 */
export function authenticationChallenge(
    realm: string = defaultAuthenticationRealm,
    resourceMetadataUrl?: string
): string {
    const parameters = [`realm=${quoted("authenticationRealm", realm)}`];
    if (resourceMetadataUrl !== undefined) {
        parameters.push(`resource_metadata=${quoted("resourceMetadataUrl", resourceMetadataUrl)}`);
    }
    return `${authenticationScheme} ${parameters.join(", ")}`;
}

/**
 * The scheme a challenge names, which is what jinaga-spec's vectors state in
 * their `wwwAuthenticate` field (jinaga-spec#205). Read from the challenge
 * rather than restated, so a comparison against it cannot pass while the header
 * the server sends names something else.
 */
export function schemeOfChallenge(challenge: string): string {
    return challenge.split(" ", 1)[0];
}

const authenticationScheme = "Bearer";

/**
 * A parameter value as an RFC 9110 §5.6.4 quoted-string.
 *
 * `qdtype` admits HTAB, SP and the visible characters, and a quoted-pair
 * escapes `"` and `\`. Nothing escapes a control character, so a value holding
 * one has no spelling in this grammar at all: it is refused rather than
 * stripped, because stripping would send a realm the deployment did not
 * configure.
 */
function quoted(setting: string, value: string): string {
    const control = /[\x00-\x08\x0a-\x1f\x7f]/.exec(value);
    if (control !== null) {
        const codePoint = control[0].charCodeAt(0).toString(16).padStart(2, "0");
        throw new RangeError(
            `${setting} holds the control character U+00${codePoint.toUpperCase()}, ` +
            "which cannot appear in an HTTP quoted-string (RFC 9110 §5.6.4), " +
            "so no WWW-Authenticate challenge can carry it.");
    }
    return `"${value.replace(/[\\"]/g, character => `\\${character}`)}"`;
}
