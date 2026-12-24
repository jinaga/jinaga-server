// One pass that appends each list in turn. Concatenating in a reduce copied
// everything gathered so far at every step, which cost the square of the
// length of the result.
function safeFlatten<U>(results: U[][]): U[] {
  const flat: U[] = [];
  for (const result of results) {
    if (result) {
      for (const element of result) {
        flat.push(element);
      }
    }
  }
  return flat;
}

export function flatten<T, U>(collection: T[], selector: (element: T) => U[]) {
    if (collection.length === 0) {
        return [];
    }
    else {
        return safeFlatten(collection.map(selector));
    }
}

export function distinct<T>(value: T, index: number, self: T[]) { 
    return self.indexOf(value) === index;
}