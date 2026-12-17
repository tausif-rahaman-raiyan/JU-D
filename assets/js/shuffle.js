/**
 * Deterministic seeded PRNG (Mulberry32) and Fisher-Yates shuffle so every attempt's
 * question and option order is cryptographically seeded once and identically replayable.
 */
import { OPTION_KEYS } from "./utils.js";

/** Returns a random non-zero 32-bit unsigned integer seed. */
export function generateSeed() {
  const buf = new Uint32Array(1);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(buf);
  } else {
    buf[0] = Math.floor(Math.random() * 0xffffffff);
  }
  return (buf[0] >>> 0) || 0x9e3779b9;
}

/**
 * Mulberry32 deterministic PRNG returning values in [0, 1).
 * @param {number} seed
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit string hash for deriving per-question option seeds. */
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Returns a shuffled shallow copy of items using a deterministic seed.
 * @template T
 * @param {readonly T[]} items
 * @param {number} seed
 * @returns {T[]}
 */
export function seededShuffle(items, seed) {
  const copy = Array.from(items);
  const rand = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Builds the deterministic question order and per-question displayed option order.
 * @param {Array<{ id: string|number }>} questions
 * @param {number} seed
 * @param {boolean} [shuffleQuestions=true]
 * @param {boolean} [shuffleOptions=true]
 * @returns {{ order: string[], optionMap: Record<string, string[]> }}
 */
export function buildAttemptOrder(questions, seed, shuffleQuestions = true, shuffleOptions = true) {
  const baseIds = questions.map((q) => String(q.id));
  const order = shuffleQuestions ? seededShuffle(baseIds, seed) : [...baseIds];
  const optionMap = {};
  for (const qid of order) {
    if (shuffleOptions) {
      const optSeed = (seed ^ hashString(qid)) >>> 0;
      optionMap[qid] = seededShuffle(OPTION_KEYS, optSeed);
    } else {
      optionMap[qid] = [...OPTION_KEYS];
    }
  }
  return { order, optionMap };
}
