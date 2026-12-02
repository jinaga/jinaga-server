import { FactRecord, PredecessorCollection, RuleSet, computeHash } from "jinaga";

import { DeclaredContentPolicy } from "../../src/content/declared-content-policy";

// `DeclaredContentPolicy` answers MD-1 to MD-3 from the content declarations
// the server is configured with. Those declarations reach a replicator as the
// `content` section of a policy file, so the tests below parse one rather than
// constructing the declaration objects by hand: what they exercise is then the
// grammar a `.policy` file carries and jinaga's own parse of it, and a
// disagreement between that parse and this policy's reading of a declaration
// shows up here rather than at the first upload.
//
// The declaration is the one in #281: a document names its object by its
// `contentHash` field, may carry 1024 bytes of `text/plain`, and says its media
// type in its `mediaType` field. `Content.Group` is declared nowhere, so it
// stands for every type that bears no content.

const declarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaTypes "text/plain"
        mediaType mediaType
    }
}
`).contentDeclarations;

const policy = new DeclaredContentPolicy(declarations);

const group = record("Content.Group", { name: "Readers" }, {});

const document = record(
    "Content.Document",
    { contentHash: "sxpnmOZSOD6ih4rO3yRZBJbzZSTGTKQSnShR7UyXrpOvTA6MwTAJtD2Mcmqqy9UlfpOFkUBcEXqOW8+uz+NRRw==", mediaType: "text/plain" },
    { group: [{ type: group.type, hash: group.hash }] });

describe("DeclaredContentPolicy", () => {
    it("names a document's object by the declared hash field", () => {
        expect(policy.contentHash(document)).toBe(document.fields.contentHash);
    });

    it("limits a document's object to the declared size", () => {
        expect(policy.maxBytes(document)).toBe(1024);
    });

    it("reads a document's media type from the declared field", () => {
        expect(policy.mediaType(document)).toBe("text/plain");
    });

    it("finds no content on a type that declares none", () => {
        // MD-1. Nothing declares `Content.Group`, so a group bears no object
        // and never will, whatever fields it happens to carry.
        expect(policy.contentHash(record("Content.Group", { contentHash: "pretending" }, {}))).toBeUndefined();
        expect(policy.mediaType(record("Content.Group", { mediaType: "text/plain" }, {}))).toBeUndefined();
    });

    it("finds no content on a document whose media type the declaration does not admit", () => {
        // MD-3. The declaration admits `text/plain` alone, so a document
        // claiming `image/png` is not content-bearing: its write answers 422 at
        // RW-3 rather than storing an object under a media type nobody declared.
        const png = record(
            "Content.Document",
            { contentHash: document.fields.contentHash, mediaType: "image/png" },
            {});

        expect(policy.contentHash(png)).toBeUndefined();
    });

    it("finds no content on a document that omits a declared field", () => {
        // The hash field and the media type field are both read from the fact,
        // so a fact missing either is not content-bearing. A fact whose field
        // holds something other than a string is the same case: a content hash
        // is a string or it is nothing.
        expect(policy.contentHash(record("Content.Document", { mediaType: "text/plain" }, {}))).toBeUndefined();
        expect(policy.contentHash(record("Content.Document", { contentHash: document.fields.contentHash }, {}))).toBeUndefined();
        expect(policy.contentHash(record("Content.Document", { contentHash: 17, mediaType: "text/plain" }, {}))).toBeUndefined();
    });

    it("reports a size limit asked of an undeclared type as a fault", () => {
        // `ContentService` asks for a limit only once `contentHash` has given
        // it a hash, so an undeclared type cannot reach here through the
        // service. Reaching it anyway is a break in this replica's invariants,
        // and answering with a number would admit an object under a limit
        // nobody declared.
        expect(() => policy.maxBytes(group)).toThrow(/Content\.Group/);
    });

    it("says nothing about a media type its declaration does not name a field for", () => {
        // A type whose objects are all of one media type declares no field for
        // it. Every fact of that type is still content-bearing: MD-3 bounds
        // what a fact may say about its media type, and a fact that says
        // nothing is not contradicting it.
        const silent = new DeclaredContentPolicy(RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaTypes "text/plain"
    }
}
`).contentDeclarations);

        expect(silent.mediaType(document)).toBeUndefined();
        expect(silent.contentHash(document)).toBe(document.fields.contentHash);
        expect(silent.contentHash(record("Content.Document", { contentHash: "abc", mediaType: "image/png" }, {})))
            .toBe("abc");
    });
});

function record(type: string, fields: {}, predecessors: PredecessorCollection): FactRecord {
    return { type, hash: computeHash(fields, predecessors), predecessors, fields };
}
