// Splits recognised speech into sentences for display.
const ABBREVIATION = /(?:^|[\s("'“])(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|etc|e\.g|i\.e|[A-HJ-Z])\.$/;

export function sentences(text) {
  const out = []; let from = 0;
  for (const m of text.matchAll(/[.?!…]+["'”’)]*(?=\s+["'“‘(]*[\p{Lu}\p{N}])/gu)) {
    const end = m.index + m[0].length, piece = text.slice(from, end).trim();
    if (ABBREVIATION.test(piece)) continue;
    out.push(piece); from = end;
  }
  const rest = text.slice(from).trim();
  if (rest) out.push(rest);
  return out;
}

/** True when `next` is the rest of the sentence that `previous` started. */
export const continues = (previous, next) => !/[.?!…]["'”’)]*$/.test(previous) || /^\p{Ll}/u.test(next);
