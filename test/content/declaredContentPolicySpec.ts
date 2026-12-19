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
// The declaration is the one in #281, in the grammar jinaga 7.0.0 states it:
// a document names its object by its `contentHash` field, may carry 1024
// bytes, and says its media type in its `mediaType` field, which admits the
// two types the `in` list names. `Content.Group` is declared nowhere, so it
// stands for every type that bears no content.

const declarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaType field mediaType in "text/plain", "text/markdown"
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
        // MD-3. The `in` list admits `text/plain` and `text/markdown`, so a
        // document claiming `image/png` is not content-bearing: its write
        // answers 422 at RW-3 rather than storing an object under a media type
        // nobody declared.
        const png = record(
            "Content.Document",
            { contentHash: document.fields.contentHash, mediaType: "image/png" },
            {});

        expect(policy.contentHash(png)).toBeUndefined();
    });

    it("finds content on a document carrying the other media type the list admits", () => {
        // The companion to the refusal above: the `in` list is a set of two,
        // and the second entry is admitted, so `image/png` is refused for being
        // outside the list rather than for being the second thing the fact
        // could say.
        const markdown = record(
            "Content.Document",
            { contentHash: document.fields.contentHash, mediaType: "text/markdown" },
            {});

        expect(policy.contentHash(markdown)).toBe(document.fields.contentHash);
        expect(policy.mediaType(markdown)).toBe("text/markdown");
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

    it("serves an object generically when its declaration names no media type", () => {
        // A declaration with no `mediaType` clause says the object is generic,
        // and a replica serves it without claiming to know what is in it. Every
        // fact of that type is still content-bearing, whatever field it happens
        // to carry: MD-3 bounds what a fact may say about its media type only
        // where the declaration names a field for it to say it in.
        const generic = new DeclaredContentPolicy(RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
    }
}
`).contentDeclarations);

        expect(generic.mediaType(document)).toBe("application/octet-stream");
        expect(generic.contentHash(document)).toBe(document.fields.contentHash);
        expect(generic.contentHash(record("Content.Document", { contentHash: "abc", mediaType: "image/png" }, {})))
            .toBe("abc");
    });

    it("serves every object of a type that declares a constant media type as that type", () => {
        // The constant form states that every object of the type has one media
        // type, so the fact says nothing about it and nothing it carries can
        // make it not content-bearing.
        const pdf = new DeclaredContentPolicy(RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaType "application/pdf"
    }
}
`).contentDeclarations);

        expect(pdf.mediaType(document)).toBe("application/pdf");
        expect(pdf.mediaType(record("Content.Document", { contentHash: "abc", mediaType: "image/png" }, {})))
            .toBe("application/pdf");
        expect(pdf.contentHash(record("Content.Document", { contentHash: "abc", mediaType: "image/png" }, {})))
            .toBe("abc");
    });
});

function record(type: string, fields: {}, predecessors: PredecessorCollection): FactRecord {
    return { type, hash: computeHash(fields, predecessors), predecessors, fields };
}
