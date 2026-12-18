import { ContentDeclaration, ContentDeclarations, FactRecord } from "jinaga";

import { ContentPolicy } from "./content-service";

/**
 * The three members of {@link ContentPolicy} that come from the content
 * declarations the server is configured with (MD-1 to MD-3).
 *
 * A declaration says which field of a fact type carries the content hash, how
 * large its object may be, and which media types it may have. That is the
 * whole of what a replica needs to know about a content-bearing type, and it
 * is stated once: in the application's model, or in the `content` section of
 * a policy file, both of which reach this server as a `ContentDeclarations`
 * (Constitution, Article 2). Nothing here is a second copy of it, and nothing
 * about an object is stored beside the fact that names it — every answer below
 * is derived from the fact and its one declaration.
 *
 * `mayCreate` and the three questions of the read rule are not here. They come
 * from the configured authorization and distribution rules, which
 * {@link ConfiguredContentPolicy} answers from.
 */
export class DeclaredContentPolicy implements Pick<ContentPolicy, "contentHash" | "maxBytes" | "mediaType"> {
    constructor(
        private readonly declarations: ContentDeclarations
    ) { }

    /**
     * The content hash this fact names its object by, or `undefined` when the
     * fact is not content-bearing (MD-1).
     *
     * A fact is content-bearing when its type is declared, the declared hash
     * field holds a string, and — where the type declares a media type field —
     * the fact's media type is one the declaration admits (MD-3). A fact that
     * fails any of those has no object and never will, so `ContentService`
     * answers its write 422 at RW-3, after `forbidden`, and the order that
     * keeps a refused writer from telling a content-bearing fact from one that
     * is not (SEC-3, SEC-5) is unchanged.
     */
    contentHash(fact: FactRecord): string | undefined {
        const declaration = this.declarationOf(fact);
        if (declaration === undefined) {
            return undefined;
        }
        const hash = fact.fields[declaration.hashField];
        return typeof hash === "string" ? hash : undefined;
    }

    /**
     * The largest object a fact of this type may carry, in bytes (MD-2).
     *
     * The declared limit, passed through. jinaga's `ContentDeclarations`
     * constructor has already refused a declaration whose `maxBytes` is not an
     * integer of at least 1, so there is no zero to interpret here and no
     * second check to keep in step with that one.
     *
     * The limit belongs to the type rather than to the fact, so this answers
     * for any fact of a declared type. `ContentService` asks it only of a
     * content-bearing fact, which is the only kind with an object for a limit
     * to bound. A fact whose type is not declared has no limit at all, and
     * reaching here with one is a break in this replica's own invariants
     * rather than a question about a request, so it is reported as a fault.
     */
    maxBytes(fact: FactRecord): number {
        const declaration = this.declarations.get(fact.type);
        if (declaration === undefined) {
            throw new Error(
                `The size limit of ${fact.type} ${fact.hash} was asked for, but ` +
                `no content declaration names that type, so it carries no object.`);
        }
        return declaration.maxBytes;
    }

    /**
     * The media type of this fact's object, or `undefined` when its type
     * declares no media type field, or the field holds no string.
     *
     * A declaration need not name a field: a type whose objects are all of one
     * media type carries no such field, and this answers `undefined` for it.
     * The value is read from the fact rather than from the declaration's
     * `mediaTypes`, which bounds what a fact may say and does not say it.
     */
    mediaType(fact: FactRecord): string | undefined {
        const declaration = this.declarations.get(fact.type);
        if (declaration === undefined || declaration.mediaTypeField === undefined) {
            return undefined;
        }
        const mediaType = fact.fields[declaration.mediaTypeField];
        return typeof mediaType === "string" ? mediaType : undefined;
    }

    /**
     * The declaration under which this fact bears content, or `undefined` when
     * it bears none.
     *
     * Where the type declares a media type field, a fact whose media type the
     * declaration does not admit is not content-bearing (MD-3). The media type
     * it is judged on is the one {@link mediaType} reads, so the field is read
     * in one place.
     */
    private declarationOf(fact: FactRecord): ContentDeclaration | undefined {
        const declaration = this.declarations.get(fact.type);
        if (declaration === undefined || declaration.mediaTypeField === undefined) {
            return declaration;
        }
        const mediaType = this.mediaType(fact);
        return mediaType !== undefined && declaration.mediaTypes.includes(mediaType)
            ? declaration
            : undefined;
    }
}
