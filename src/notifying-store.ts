import {
    FactEnvelope,
    FactFeed,
    FactReference,
    ObservableSourceImpl,
    ProjectedResult,
    Specification,
    Storage
} from "jinaga";

/**
 * The server's observable source: the listeners of its observers and of its
 * feed streams. It hears every save to the server's store once, from
 * {@link NotifyingStore}, whatever made the save: a fact manager (the
 * server's own, or one `withSession` builds), authentication storing a
 * user's or a device's fact, a fork storing what it loaded upstream.
 *
 * A fact manager also notifies its source after each save it makes, and
 * every one of those saves has already reached this source through the
 * store, so that call is dropped here. Every fact manager that uses this
 * source saves through the notifying store, so dropping it loses nothing.
 */
export class StoreObservableSource extends ObservableSourceImpl {
    async notify(_saved: FactEnvelope[]): Promise<void> {
    }

    /** Called by the store once a save has committed, with the facts it added. */
    saved(added: FactEnvelope[]): Promise<void> {
        return super.notify(added);
    }
}

/**
 * The server's store, notifying its observable source of the facts each save
 * adds. The notification follows the inner store's save, so it comes after
 * the save has committed and, for a store that keeps feed logs, after the
 * logs hold the save's tuples; and before the save returns, so a caller that
 * awaits a save has had its listeners run, as a fact manager's save does.
 */
export class NotifyingStore implements Storage {
    readonly readAsIfSaved?: (staged: FactEnvelope[], start: FactReference[], specification: Specification) => Promise<ProjectedResult[]>;

    constructor(private readonly inner: Storage, private readonly source: StoreObservableSource) {
        const readAsIfSaved = inner.readAsIfSaved;
        if (readAsIfSaved) {
            this.readAsIfSaved = (staged, start, specification) => readAsIfSaved.call(inner, staged, start, specification);
        }
    }

    async save(envelopes: FactEnvelope[]): Promise<FactEnvelope[]> {
        const added = await this.inner.save(envelopes);
        if (added.length > 0) {
            await this.source.saved(added);
        }
        return added;
    }

    close(): Promise<void> {
        return this.inner.close();
    }

    read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        return this.inner.read(start, specification);
    }

    feed(feed: Specification, start: FactReference[], bookmark: string): Promise<FactFeed> {
        return this.inner.feed(feed, start, bookmark);
    }

    whichExist(references: FactReference[]): Promise<FactReference[]> {
        return this.inner.whichExist(references);
    }

    load(references: FactReference[]): Promise<FactEnvelope[]> {
        return this.inner.load(references);
    }

    purge(purgeConditions: Specification[]): Promise<number> {
        return this.inner.purge(purgeConditions);
    }

    purgeDescendants(purgeRoot: FactReference, triggers: FactReference[]): Promise<number> {
        return this.inner.purgeDescendants(purgeRoot, triggers);
    }

    loadBookmark(feed: string): Promise<string> {
        return this.inner.loadBookmark(feed);
    }

    saveBookmark(feed: string, bookmark: string): Promise<void> {
        return this.inner.saveBookmark(feed, bookmark);
    }

    getMruDate(specificationHash: string): Promise<Date | null> {
        return this.inner.getMruDate(specificationHash);
    }

    setMruDate(specificationHash: string, mruDate: Date): Promise<void> {
        return this.inner.setMruDate(specificationHash, mruDate);
    }
}
