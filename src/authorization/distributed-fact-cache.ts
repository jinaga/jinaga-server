import { FactReference } from "jinaga";

// How long a served fact keeps admitting the reader it was served to.
const lifetimeMilliseconds = 1000 * 60 * 5;

/**
 * Records which facts a feed page served, and to whom, so that `POST /load`
 * can answer only what a feed already delivered.
 *
 * The record is one entry per (fact, reader) pair rather than one per page.
 * A fact served to a reader is one thing however many pages carried it, so
 * `includesAll` reaches its answer by key instead of searching every page
 * served to everyone in the last five minutes (#402).
 *
 * Entries stay ordered by the time they were last served, because `add`
 * deletes a key before setting it again and a `Map` iterates in insertion
 * order. Removing the expired ones therefore stops at the first entry that is
 * still live.
 *
 * That order follows the wall clock, so stepping the clock backward between
 * two `add` calls leaves an entry whose time is earlier than the one before
 * it, and the expiry pass can stop before it reaches an entry that has
 * expired. `includesAll` therefore checks the time of each entry it looks up
 * rather than trusting the pass to have removed it. The expiry pass only
 * bounds how much the map holds, and after such a step it removes nothing
 * until the clock passes the point where the entries at the front expire.
 */
export class DistributedFactCache {
  // Key: `keyOf` of a fact and the reader it was served to, or no reader.
  // Value: the time it was last served, in milliseconds.
  private servedAt: Map<string, number> = new Map<string, number>();

  add(factReferences: FactReference[], userReference: FactReference | null): void {
    this.removeExpired();
    const now = Date.now();
    for (const reference of factReferences) {
      const key = keyOf(reference, userReference);
      // Delete before setting, so that a fact served again moves to the end
      // and the map stays in order of time.
      this.servedAt.delete(key);
      this.servedAt.set(key, now);
    }
  }

  includesAll(references: FactReference[], userFact: FactReference | null): boolean {
    this.removeExpired();
    return references.every(reference =>
      // A page served to no reader admits everyone, an anonymous caller
      // included; a page served to a reader admits that reader alone.
      this.isLive(keyOf(reference, null)) ||
      (userFact !== null && this.isLive(keyOf(reference, userFact))));
  }

  private isLive(key: string): boolean {
    const servedAt = this.servedAt.get(key);
    return servedAt !== undefined && servedAt > expiryCutoff();
  }

  private removeExpired(): void {
    const cutoff = expiryCutoff();
    for (const [key, servedAt] of this.servedAt) {
      if (servedAt > cutoff) {
        // Everything after this was served later still, barring a clock
        // stepped backward; see the note on the class.
        break;
      }
      this.servedAt.delete(key);
    }
  }
}

/** A fact served at this time or earlier no longer admits its reader. */
function expiryCutoff(): number {
  return Date.now() - lifetimeMilliseconds;
}

/**
 * Spells a fact and the reader it was served to as one key.
 *
 * A type name is any string, so the parts are not joined with a separator:
 * `JSON.stringify` of an array of them cannot spell two different pairs the
 * same way. A pair with no reader is a shorter array than one with a reader,
 * so the two can never collide either.
 */
function keyOf(reference: FactReference, userReference: FactReference | null): string {
  return JSON.stringify(userReference === null
    ? [reference.type, reference.hash]
    : [reference.type, reference.hash, userReference.type, userReference.hash]);
}
