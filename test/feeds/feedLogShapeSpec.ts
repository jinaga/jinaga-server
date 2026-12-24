import { buildFeeds, Specification, SpecificationParser } from "jinaga";
import { analyzeShape } from "../../src/postgres/feed-log";

function parse(input: string): Specification {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

function shapeOf(feed: Specification) {
    return analyzeShape(feed, "");
}

describe("feed log shapes", () => {
    const postsWithTitles = parse(`(site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
            !E { d: Blog.Post.Deleted [ d->post: Blog.Post = post ] }
        ]
        title: Blog.Post.Title [ title->post: Blog.Post = post ]
    } => { post = post title = title }`);

    it("logs each feed buildFeeds makes of a negative condition", () => {
        const feeds = buildFeeds(postsWithTitles);
        for (const feed of feeds) {
            expect(shapeOf(feed).refusal).toBeNull();
        }
    });

    it("keeps an excluding feed's log with a remove inverse on the excluding fact", () => {
        const excluding = buildFeeds(postsWithTitles)
            .find(feed => feed.matches.some(m => m.conditions.some(c => c.type === "existential")))!;
        const shape = shapeOf(excluding);
        expect(shape.inverses.filter(i => i.operation === "remove").map(i => i.pinType))
            .toEqual(["Blog.Post.Deleted"]);
        expect(shape.inverses.filter(i => i.operation === "add").map(i => i.pinType))
            .toEqual(["Blog.Post.Title"]);
        expect(shape.factTypes.sort()).toEqual(["Blog.Post.Deleted", "Blog.Post.Title"]);
    });

    it("leaves a feed with a positive existential condition to the fallback", () => {
        const feed = parse(`(site: Blog.Site) {
            post: Blog.Post [
                post->site: Blog.Site = site
                E { t: Blog.Post.Title [ t->post: Blog.Post = post ] }
            ]
        }`);
        expect(shapeOf(feed).refusal).toMatch(/positive existential/);
    });

    it("leaves a feed with a nested negation to the fallback", () => {
        const feed = parse(`(site: Blog.Site) {
            post: Blog.Post [
                post->site: Blog.Site = site
                !E { d: Blog.Post.Deleted [
                    d->post: Blog.Post = post
                    !E { r: Blog.Post.Restored [ r->deleted: Blog.Post.Deleted = d ] }
                ] }
            ]
        }`);
        expect(shapeOf(feed).refusal).toMatch(/nested existential/);
    });
});
