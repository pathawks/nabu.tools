import type {
  SystemHandler,
  VerificationDB,
  VerificationHashes,
  VerificationResult,
} from "@/lib/types";

/**
 * Device- and system-agnostic over-dump correction.
 *
 * Some readers (e.g. the Retrode) size a dump from the cartridge's header and
 * round up to a power of two, producing a file larger than the real ROM whose
 * tail is a mirror of earlier data or constant 0x00/0xFF fill. When a No-Intro
 * DAT is loaded we don't need any per-system cleverness to fix this: hash the
 * full dump, and if it doesn't match, hash progressively smaller geometric
 * prefixes and adopt the first that DOES match. No-Intro is the oracle.
 *
 * This composes with (does not replace) per-device heuristic trimmers: those
 * remain the best-effort path for unverified / homebrew / no-DAT dumps, where
 * there's no authoritative size to confirm against.
 */

/** Don't propose a trimmed size below this (smallest plausible cart). */
const MIN_SIZE = 0x8000; // 32 KB
/** A trailing constant-fill run must be at least this long to count. */
const MIN_FILL = 0x10000; // 64 KB

/** The tail [L:end] is a byte-exact mirror of the equal-length block before L. */
function isTailMirror(data: Uint8Array, L: number): boolean {
  const t = data.length - L;
  if (t <= 0 || t > L) return false;
  for (let i = 0; i < t; i++) {
    if (data[L + i] !== data[L - t + i]) return false;
  }
  return true;
}

/**
 * Plausible real-ROM sizes (< data.length) for an over-dump, derived purely
 * from geometry: a trailing 0x00/0xFF fill boundary, and mirror points where
 * the tail repeats the block immediately before it (covers both full
 * power-of-two mirrors and the fractional 3-in-4 / 6-in-8 shapes). Descending
 * so larger (closer-to-real) sizes are confirmed first.
 */
export function overdumpCandidates(data: Uint8Array): number[] {
  const D = data.length;
  if (D <= MIN_SIZE) return [];
  const out = new Set<number>();

  // Trailing constant-fill run.
  const last = data[D - 1];
  if (last === 0x00 || last === 0xff) {
    let i = D - 1;
    while (i >= 0 && data[i] === last) i--;
    const real = i + 1;
    if (D - real >= MIN_FILL && real >= MIN_SIZE) out.add(real);
  }

  // Mirror points: peel a power-of-two tail that mirrors the block before it.
  for (let tail = D >> 1; tail >= MIN_SIZE; tail >>= 1) {
    const L = D - tail;
    if (L >= MIN_SIZE && isTailMirror(data, L)) out.add(L);
  }

  return [...out].sort((a, b) => b - a);
}

export interface CorrectedDump {
  /** The content to hash/verify/emit — a prefix of the input when corrected. */
  content: Uint8Array;
  hashes: VerificationHashes;
  verification: VerificationResult;
  /** Original length when a smaller size was adopted (else undefined). */
  trimmedFrom?: number;
}

/**
 * Hash + verify `content`, applying No-Intro-confirmed over-dump correction.
 * Returns the full dump's result unless a strictly smaller geometric prefix
 * produces a No-Intro match, in which case that trimmed prefix is adopted.
 * A no-op when no DAT is loaded or the full dump already matches.
 */
export async function correctOverdump(
  content: Uint8Array,
  handler: Pick<SystemHandler, "computeHashes" | "verify" | "suggestTrim">,
  db: VerificationDB | null,
): Promise<CorrectedDump> {
  const hashes = await handler.computeHashes(content);
  const verification = await handler.verify(hashes, db, content);
  if (verification.matched || !db) return { content, hashes, verification };

  // Candidate sizes: the geometric set, PLUS the system's own heuristic trim
  // size when it offers one. The geometric set only reaches `1 − 1/2ⁿ` tail
  // fractions, so a non-power-of-two real size (e.g. a 10/20 Mbit cart) would
  // otherwise be invisible to this authoritative layer and left to the opt-in
  // heuristic — even with a DAT loaded. Feeding suggestTrim's size in lets the
  // DAT confirm it directly. (suggestTrim sizes are also ladder-aligned, which
  // sidesteps the byte-order-misalignment edge for normalized systems.)
  const suggested = handler.suggestTrim?.(content)?.size;
  const sizes = overdumpCandidates(content);
  if (
    suggested !== undefined &&
    suggested >= MIN_SIZE &&
    suggested < content.length &&
    !sizes.includes(suggested)
  ) {
    sizes.push(suggested);
    sizes.sort((a, b) => b - a); // keep descending: confirm larger sizes first
  }

  for (const len of sizes) {
    const cand = content.subarray(0, len);
    const candHashes = await handler.computeHashes(cand);
    const candVerification = await handler.verify(candHashes, db, cand);
    if (candVerification.matched) {
      return {
        content: cand,
        hashes: candHashes,
        verification: candVerification,
        trimmedFrom: content.length,
      };
    }
  }

  return { content, hashes, verification };
}
