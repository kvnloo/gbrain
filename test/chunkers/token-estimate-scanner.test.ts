/**
 * countAscii splits ASCII text into cl100k pre-tokens with a code-unit scanner
 * (asciiPretokenEnd) instead of a sticky regex, and memoizes pre-token counts
 * in an open-addressed table probed straight from the text. The scanner must
 * end every pre-token exactly where the regex does, at every position of
 * every input; the table must give the whole-text encode count through
 * collisions, probing and clears.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { __testing, cl100kAvailable, estimateTokens } from '../../src/core/chunkers/token-estimate.ts';

afterEach(() => __testing.setPieceCounting(true));

// cl100k's pre-tokenizer restricted to ASCII: the reference the scanner mirrors.
const ASCII_PRETOKEN =
  /'(?:[sS]|[tT]|[rR][eE]|[vV][eE]|[mM]|[lL][lL]|[dD])|[^\r\nA-Za-z0-9]?[A-Za-z]+|[0-9]{1,3}| ?[^\t\n\v\f\r A-Za-z0-9]+[\r\n]*|[\t\n\v\f\r ]*[\r\n]+|[\t\n\v\f\r ]+(?![^\t\n\v\f\r ])|[\t\n\v\f\r ]+/y;

function regexEnd(text: string, at: number): number {
  ASCII_PRETOKEN.lastIndex = at;
  return at + ASCII_PRETOKEN.exec(text)![0].length;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Weighted toward the characters every alternative branches on.
const ALPHABET = [
  ..."aZsStTrReEvVlLmMdDxq'''0123456789",
  ' ', ' ', ' ', '\t', '\n', '\n', '\r', '\v', '\f',
  ...'.,-_!?#`*()[]{}<>/\\"',
  'é', '’', '中', '\u{1F600}', ' ',
];

function randomText(next: () => number, maxLen: number): string {
  const len = Math.floor(next() * maxLen);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[Math.floor(next() * ALPHABET.length)];
  return out;
}

describe('asciiPretokenEnd', () => {
  test('ends every pre-token where the cl100k ASCII pattern does', () => {
    const edges = [
      "it's", "IT'S", "we're", "they'VE", "you'll", "I'd", "x'", "'", "''s", "'q",
      'a  b', 'a \n b', ' \t\n\r\n x', '   ', '\n\n', '1234567', '12ab', ' !!\r\n', '!a', '\ta', ' éx',
    ];
    const next = rng(0x5eed);
    const texts = [...edges, ...Array.from({ length: 20_000 }, () => randomText(next, 48))];
    let positions = 0;
    for (const text of texts) {
      for (let at = 0; at < text.length; at++) {
        const want = regexEnd(text, at);
        const got = __testing.asciiPretokenEnd(text, at);
        if (got !== want) expect({ text, at, got }).toEqual({ text, at, got: want });
        positions++;
      }
    }
    expect(positions).toBeGreaterThan(400_000);
  });
});

describe.skipIf(!cl100kAvailable())('pre-token memo', () => {
  const whole = (text: string): number => {
    __testing.setPieceCounting(false);
    try {
      return estimateTokens(text);
    } finally {
      __testing.setPieceCounting(true);
    }
  };

  test('matches the whole-text encode through collisions, probing and clears', () => {
    // 70k distinct pre-tokens overflow the entry cap (a clear) and fill long
    // probe runs; the repeats then hit slots written after the clear.
    const words = Array.from({ length: 70_000 }, (_, i) => `w${i.toString(36)}q`);
    for (let start = 0; start < words.length; start += 5_000) {
      const text = words.slice(start, start + 5_000).join(' ');
      expect(estimateTokens(text)).toBe(whole(text));
      expect(estimateTokens(text)).toBe(whole(text));
    }
  });

  test('random ASCII text counts the same as one whole-text encode', () => {
    const next = rng(7);
    for (let i = 0; i < 2_000; i++) {
      const text = randomText(next, 200).replace(/[^\x00-\x7f]/g, 'z');
      expect(estimateTokens(text)).toBe(whole(text));
    }
  });
});
