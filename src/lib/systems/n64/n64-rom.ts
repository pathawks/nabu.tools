/**
 * Nintendo 64 internal-header parsing, byte-order normalization, and over-dump
 * trimming. Shared by the N64 SystemHandler (validation/summary) and the
 * Retrode 2 over-dump trimmer. Pure functions, no DOM dependencies.
 *
 * The defining N64 concern is BYTE ORDER: the same physical cart can present as
 * .z64 (big-endian, No-Intro canonical), .v64 (16-bit byte-swapped), or .n64
 * (32-bit word-swapped). The file extension is unreliable — the Retrode's
 * `[n64RomExt] z64` default only labels the FILENAME, it does not byte-swap the
 * data — so byte order is detected from the 4 magic bytes at offset 0 and
 * normalized to big-endian z64 BEFORE hashing, trimming, or No-Intro matching.
 *
 * Unlike SNES there is NO whole-ROM internal checksum to recompute. The header
 * CRC1/CRC2 (0x10/0x14) cover only the IPL3 boot block + first 1 MB and depend
 * on the cart's CIC variant; they are fixed-region and size-independent, so
 * they CANNOT confirm a trim length (an over-dump validates them just as
 * readily as the correct dump). Trimming is therefore shape-based (trailing
 * mirror/fill), and No-Intro SHA-1/CRC32 over the normalized image is the
 * authority. When a DAT is loaded its per-length hash probe must win over any
 * heuristic; the heuristic here is the DB-less fallback registered in the
 * synchronous Retrode trimmer.
 */

export type N64ByteOrder = "z64" | "v64" | "n64";

export interface N64Header {
  /** Detected source byte order of the input. */
  byteOrder: N64ByteOrder;
  /** Initial PC / boot entry point (0x08, big-endian). */
  bootAddress: number;
  /** CRC1 (0x10) and CRC2 (0x14) — fixed-region, advisory only. */
  crc1: number;
  crc2: number;
  /** Internal image name (0x20, 20 bytes ASCII, trailing space/zero trimmed). */
  name: string;
  /**
   * Conventional 4-char game code: media byte (0x3B) + cart ID (0x3C-0x3D) +
   * region (0x3E), e.g. "NXXE".
   */
  gameCode: string;
  /** Region/country byte (0x3E, ASCII). */
  regionCode: string;
  /** ROM version / revision (0x3F). */
  version: number;
}

/** Real N64 mask-ROM byte capacities (ascending). 6 MB / 12 MB are the
 * notable NON-power-of-two cases that defeat any "round to power of two". */
export const N64_SIZE_LADDER = [
  0x80000, //   512 KB (4 Mbit, rare)
  0x100000, //    1 MB (8 Mbit)
  0x200000, //    2 MB (16 Mbit)
  0x400000, //    4 MB (32 Mbit)
  0x600000, //    6 MB (48 Mbit)
  0x800000, //    8 MB (64 Mbit)
  0xc00000, //   12 MB (96 Mbit)
  0x1000000, //  16 MB (128 Mbit)
  0x2000000, //  32 MB (256 Mbit)
  0x4000000, //  64 MB (512 Mbit)
];

const Z64_MAGIC = [0x80, 0x37, 0x12, 0x40]; // big-endian, No-Intro canonical
const V64_MAGIC = [0x37, 0x80, 0x40, 0x12]; // 16-bit byte-swapped (Doctor V64)
const N64_MAGIC = [0x40, 0x12, 0x37, 0x80]; // 32-bit word-swapped / little-endian

function magicMatches(data: Uint8Array, magic: number[]): boolean {
  return (
    data.length >= 4 &&
    data[0] === magic[0] &&
    data[1] === magic[1] &&
    data[2] === magic[2] &&
    data[3] === magic[3]
  );
}

/** Identify the byte order from the offset-0 magic, or null if unrecognized. */
export function detectByteOrder(data: Uint8Array): N64ByteOrder | null {
  if (magicMatches(data, Z64_MAGIC)) return "z64";
  if (magicMatches(data, V64_MAGIC)) return "v64";
  if (magicMatches(data, N64_MAGIC)) return "n64";
  return null;
}

/** Swap each adjacent pair of bytes across the whole buffer (v64 -> z64). */
function swap16(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  const n = data.length & ~1;
  for (let i = 0; i < n; i += 2) {
    out[i] = data[i + 1];
    out[i + 1] = data[i];
  }
  // Carry any odd trailing byte verbatim (shouldn't happen on real dumps).
  if (n !== data.length) out[n] = data[n];
  return out;
}

/** Reverse each 4-byte word across the whole buffer (n64 -> z64). */
function swap32(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  const n = data.length & ~3;
  for (let i = 0; i < n; i += 4) {
    out[i] = data[i + 3];
    out[i + 1] = data[i + 2];
    out[i + 2] = data[i + 1];
    out[i + 3] = data[i];
  }
  // Carry any trailing remainder verbatim (shouldn't happen on real dumps).
  for (let i = n; i < data.length; i++) out[i] = data[i];
  return out;
}

/**
 * Normalize any of the three N64 byte orders to canonical big-endian (z64).
 * Returns the (possibly new) buffer plus the detected source order, or null if
 * the offset-0 magic matches none of the three known orderings.
 */
export function normalizeByteOrder(
  data: Uint8Array,
): { data: Uint8Array; byteOrder: N64ByteOrder } | null {
  const order = detectByteOrder(data);
  if (order === null) return null;
  if (order === "z64") return { data, byteOrder: "z64" };
  if (order === "v64") return { data: swap16(data), byteOrder: "v64" };
  return { data: swap32(data), byteOrder: "n64" };
}

function decodeName(data: Uint8Array, base: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) {
    const b = data[base + i];
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : " ";
  }
  return s.replace(/\s+$/, "");
}

function asciiChar(b: number): string {
  return b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "?";
}

function be32(data: Uint8Array, base: number): number {
  return (
    ((data[base] << 24) |
      (data[base + 1] << 16) |
      (data[base + 2] << 8) |
      data[base + 3]) >>>
    0
  );
}

/**
 * Parse the 64-byte internal header. Detects byte order and reads the fields
 * from a big-endian view. Only the 64-byte header window is normalized (not the
 * whole multi-MB buffer), so this is cheap to call on a raw v64/n64 dump.
 * Returns null if the offset-0 magic is not a recognizable N64 ordering or the
 * buffer is too short.
 */
export function detectHeader(input: Uint8Array): N64Header | null {
  const order = detectByteOrder(input);
  if (order === null || input.length < 0x40) return null;
  const window = input.subarray(0, 0x40);
  const data =
    order === "z64"
      ? window
      : order === "v64"
        ? swap16(window)
        : swap32(window);
  const gameCode =
    asciiChar(data[0x3b]) +
    asciiChar(data[0x3c]) +
    asciiChar(data[0x3d]) +
    asciiChar(data[0x3e]);
  return {
    byteOrder: order,
    bootAddress: be32(data, 0x08),
    crc1: be32(data, 0x10),
    crc2: be32(data, 0x14),
    name: decodeName(data, 0x20, 20),
    gameCode,
    regionCode: asciiChar(data[0x3e]),
    version: data[0x3f],
  };
}

/** The tail [L:end] is entirely 0x00 or entirely 0xFF. */
function isTailFill(data: Uint8Array, L: number): boolean {
  const end = data.length;
  if (end <= L) return false;
  const v = data[L];
  if (v !== 0x00 && v !== 0xff) return false;
  for (let i = L + 1; i < end; i++) if (data[i] !== v) return false;
  return true;
}

function regionsEqual(
  data: Uint8Array,
  aStart: number,
  bStart: number,
  len: number,
): boolean {
  for (let i = 0; i < len; i++) {
    if (data[aStart + i] !== data[bStart + i]) return false;
  }
  return true;
}

/**
 * The tail [L:end] is a byte-exact mirror of the equal-length block that
 * immediately precedes L. Catches the dominant Retrode partial over-dump shape
 * (e.g. 6 MB die in an 8 MB window, or 12 MB in 16 MB), which a whole-dump
 * clean-repeat test misses because the size is not an even divisor.
 *
 * The exact-halving case (tail length === kept length) is deliberately
 * REFUSED: a dump whose two halves are byte-identical is a clean two-fold
 * repetition that can be a legitimate duplicated-data ROM, not proof of an
 * over-dump (verdict CASE C). Collapsing it would silently halve a real cart;
 * the authoritative per-length No-Intro hash probe (async, DB-backed) is what
 * resolves that case, not this DB-less heuristic.
 */
function isTailMirror(data: Uint8Array, L: number): boolean {
  const t = data.length - L;
  if (t <= 0 || t >= L) return false; // partial tail only; never exact halving
  return regionsEqual(data, L, L - t, t);
}

/**
 * Trim a Retrode N64 over-dump to the true mask-ROM length. Normalizes byte
 * order to big-endian first (so mirror/fill detection sees real ROM bytes),
 * then returns the smallest known capacity whose trailing region is a provable
 * fill run or a mirror of the block before it. If the magic is unrecognized,
 * nothing shorter qualifies, or the dump is already a clean capacity with no
 * trailing redundancy, the (normalized) input is returned unchanged.
 *
 * Heuristic only — there is no internal checksum to gate the trim on (CRC1/CRC2
 * are fixed-region) and this synchronous trimmer has no No-Intro DB. It is
 * deliberately fail-safe: it keeps too much rather than too little, leaving the
 * authoritative per-length DAT hash probe to a later async verify stage. In
 * particular it does NOT collapse a clean whole-dump repetition (identical
 * halves can be a legitimate ROM, not an over-dump), so it only ever trims a
 * tail that mirrors the block before it or is uniform fill.
 *
 * Save type (EEPROM 4k/16k, SRAM, FlashRAM) is NOT in the header — see
 * saveDetection in the spec; left to a cart-ID database / user selection.
 */
export function trimN64(input: Uint8Array): { data: Uint8Array; note?: string } {
  const norm = normalizeByteOrder(input);
  if (!norm) return { data: input };
  const data = norm.data;
  const swapNote =
    norm.byteOrder !== "z64"
      ? `normalized ${norm.byteOrder} byte order to big-endian z64`
      : undefined;
  const passthrough = swapNote ? { data, note: swapNote } : { data };

  const D = data.length;
  for (const L of N64_SIZE_LADDER) {
    if (L >= D) break; // ladder is ascending
    if (!isTailFill(data, L) && !isTailMirror(data, L)) continue;
    const mb = (L / (1024 * 1024)).toFixed(L % (1024 * 1024) === 0 ? 0 : 1);
    const note =
      (swapNote ? `${swapNote}; ` : "") + `over-dump trimmed to ${mb} MB`;
    return { data: data.subarray(0, L), note };
  }
  return passthrough;
}

const REGION_NAMES: Record<string, string> = {
  E: "USA",
  J: "Japan",
  P: "Europe (PAL)",
  D: "Germany",
  F: "France",
  I: "Italy",
  S: "Spain",
  A: "Asia",
  U: "Australia",
  X: "Europe (alt)",
  Y: "Europe (alt)",
};

export function regionName(code: string): string {
  return REGION_NAMES[code] ?? `Region '${code}'`;
}
