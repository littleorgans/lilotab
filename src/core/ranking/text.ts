// Text rules ranking shares with the match highlight, so a mark never disagrees with a match (C-SRCH-09, C-SRCH-30).

const PLAIN = /^[ -~]*$/; // printable ASCII folds in place

const foldNonAscii = (s: string): string => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// Explicit and locale free, so results match on every machine: compatibility decompose, drop marks, lower case.
export const normalize = (s: string): string => (PLAIN.test(s) ? s.toLowerCase() : foldNonAscii(s));

export const words = (query: string): string[] => normalize(query).split(/\s+/u).filter(Boolean);

const WORD_START = /[\p{L}\p{N}]/u;

// The first occurrence of word in text that starts a word of it, else -1.
export function wordStart(text: string, word: string, from = 0): number {
  for (let i = text.indexOf(word, from); i >= 0; i = text.indexOf(word, i + 1)) {
    if (i === 0) return i;
    const prev = text.charCodeAt(i - 1);
    if (
      prev < 128
        ? ((prev | 32) - 97) >>> 0 > 25 && (prev - 48) >>> 0 > 9
        : // A supplementary code point occupies two UTF-16 code units (C-SRCH-10).
          !WORD_START.test(text.slice((text.codePointAt(i - 2) ?? 0) > 0xffff ? i - 2 : i - 1, i))
    ) {
      return i;
    }
  }
  return -1;
}

// normalize, one code point at a time, with each normalized unit's source code point, so a match found in normalized
// text maps back to the characters it came from (C-SRCH-30). from and to are UTF-16 offsets into the source; a mark
// normalize drops joins the unit before it, so a mapped range never splits a character from its accent.
export interface Folded {
  text: string;
  from: readonly number[];
  to: readonly number[];
}

export function foldMap(s: string): Folded {
  let text = '';
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const point of s) {
    const end = at + point.length;
    const unit = point.charCodeAt(0) < 128 ? point.toLowerCase() : foldNonAscii(point);
    if (unit === '') for (let k = to.length - 1; k >= 0 && to[k] === at; k--) to[k] = end;
    for (let k = 0; k < unit.length; k++) {
      from.push(at);
      to.push(end);
    }
    text += unit;
    at = end;
  }
  return { text, from, to };
}
