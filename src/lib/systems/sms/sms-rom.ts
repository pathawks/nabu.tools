/**
 * Sega Master System / Game Gear internal-header parsing, over-dump trimming,
 * and the (advisory) Sega checksum. Shared by the SMS/GG SystemHandler
 * (validation/summary) and the Retrode 2 over-dump trimmer. Pure functions, no
 * DOM dependencies.
 *
 * The only "header" is an INTERNAL 16-byte "TMR SEGA" block embedded in the ROM
 * at $7FF0 (with mirrors at $3FF0/$1FF0 for tiny ROMs); there is no external
 * wrapper, so the No-Intro SHA-1/CRC32 is computed over the WHOLE trimmed ROM
 * (like SNES/GBA). The internal Sega checksum is enforced only by the export
 * SMS BIOS — GG and Japanese SMS carts routinely ship a wrong/absent value — so
 * it is ADVISORY only and never gates a trim. The real size arbiter is the
 * mirror/fill geometry snapped to the known SMS size ladder, confirmed
 * downstream by the No-Intro DAT.
 */

export interface SmsHeader {
  /** File offset of the "TMR SEGA" magic. */
  offset: number;
  /** Region nibble: high nibble of byte offset+0x0f. */
  region: number;
  /** Size code: low nibble of byte offset+0x0f. */
  sizeCode: number;
  /** Version: low nibble of byte offset+0x0e. */
  version: number;
  /** Stored 16-bit LE checksum at offset+0x0a. */
  checksum: number;
}

export interface SmsAltHeader {
  /** Page count (0x2000-byte pages). */
  numPages: number;
  /** Stored 16-bit LE checksum at $7FE6. */
  checksum: number;
  /** Stored 16-bit LE inverse checksum at $7FE8. */
  inverseChecksum: number;
}

/** "TMR SEGA" magic. */
const TMR_SEGA = [0x54, 0x4d, 0x52, 0x20, 0x53, 0x45, 0x47, 0x41];

/** Candidate header offsets, largest first (essentially all carts use $7FF0). */
const HEADER_OFFSETS = [0x7ff0, 0x3ff0, 0x1ff0];

/** Offset of the magic-less alternate header at $7FE0. */
const ALT_HEADER_OFFSET = 0x7fe0;

/**
 * Real SMS/GG cart sizes in bytes (ascending), including the genuine
 * non-power-of-two early-SMS carts (24 KB, 48 KB).
 */
export const SMS_SIZE_LADDER = [
  0x2000, // 8 KB
  0x4000, // 16 KB
  0x6000, // 24 KB
  0x8000, // 32 KB
  0xc000, // 48 KB
  0x10000, // 64 KB
  0x20000, // 128 KB
  0x40000, // 256 KB
  0x80000, // 512 KB
  0x100000, // 1 MB
];

/** Checksummed range named by the size-code low nibble of byte $7FFF. */
const SIZE_CODE_RANGE: Record<number, number> = {
  0xa: 0x2000, // 8 KB
  0xb: 0x4000, // 16 KB
  0xc: 0x8000, // 32 KB
  0xd: 0xc000, // 48 KB
  0xe: 0x10000, // 64 KB
  0xf: 0x20000, // 128 KB
  0x0: 0x40000, // 256 KB
  0x1: 0x80000, // 512 KB
  0x2: 0x100000, // 1 MB
};

function magicMatches(data: Uint8Array, offset: number): boolean {
  if (offset + 16 > data.length) return false;
  for (let i = 0; i < TMR_SEGA.length; i++) {
    if (data[offset + i] !== TMR_SEGA[i]) return false;
  }
  return true;
}

/**
 * Locate and parse the "TMR SEGA" header. Tries $7FF0, then $3FF0, then $1FF0
 * (the small-ROM mirrors), accepting on magic match alone — the checksum is NOT
 * required, since GG/JP carts routinely ship a wrong one. Returns null when no
 * candidate carries the magic (early/JP SMS and all carts using the magic-less
 * alternate header at $7FE0).
 */
export function detectHeader(data: Uint8Array): SmsHeader | null {
  for (const offset of HEADER_OFFSETS) {
    if (!magicMatches(data, offset)) continue;
    const flags = data[offset + 0x0f];
    return {
      offset,
      region: (flags >> 4) & 0x0f,
      sizeCode: flags & 0x0f,
      version: data[offset + 0x0e] & 0x0f,
      checksum: data[offset + 0x0a] | (data[offset + 0x0b] << 8),
    };
  }
  return null;
}

/**
 * Detect the magic-less alternate mapper header at $7FE0. The defining invariant
 * is (checksum + inverseChecksum) & 0xFFFF === 0; corroborated by a plausible
 * page count (8..32) to avoid false positives on a TMR-SEGA-less raw region.
 */
export function detectAltHeader(data: Uint8Array): SmsAltHeader | null {
  const base = ALT_HEADER_OFFSET;
  if (base + 16 > data.length) return null;
  const numPages = data[base + 0];
  const checksum = data[base + 6] | (data[base + 7] << 8);
  const inverseChecksum = data[base + 8] | (data[base + 9] << 8);
  if (((checksum + inverseChecksum) & 0xffff) !== 0) return null;
  if (numPages < 8 || numPages > 32) return null;
  return { numPages, checksum, inverseChecksum };
}

function sumBytes(data: Uint8Array, start: number, end: number): number {
  let s = 0;
  for (let i = start; i < end && i < data.length; i++) s += data[i];
  return s & 0xffff;
}

/**
 * Standard Sega 16-bit byte-sum checksum over the range named by the header's
 * size code, with the 16 header bytes $7FF0..$7FFF excluded (the low range ends
 * at $7FEF). For ranges >= 64 KB the low half [$0000-$7FEF] is summed and the
 * high half [$8000..size-1] is added — the header gap is what makes a naive
 * whole-file sum differ. ADVISORY ONLY: many GG/JP carts store a wrong value.
 */
export function smsChecksum(data: Uint8Array, sizeCode: number): number {
  const range = SIZE_CODE_RANGE[sizeCode];
  if (range == null) return 0;
  if (range <= 0x8000) {
    // Low range ends at $7FEF (or earlier for sub-32 KB ranges).
    const end = Math.min(range, 0x7ff0);
    return sumBytes(data, 0, end);
  }
  // >= 64 KB: low [$0000-$7FEF] + high [$8000..range-1] (header gap skipped).
  return (sumBytes(data, 0, 0x7ff0) + sumBytes(data, 0x8000, range)) & 0xffff;
}

/**
 * The tail [L:end] is a byte-exact mirror of the equal-length block before L.
 * Exact halving (t === L) IS accepted here — unlike N64. On the 8-bit Sega bus
 * a small ROM mirrored to fill a larger addressable space is the norm (the
 * mapper mirrors), and No-Intro catalogs the base size, so collapsing two
 * byte-identical 32 KB halves to a 32 KB cart is the correct, expected result.
 * (N64 refuses halving because, on its large ROMs, a genuine 2× duplication is
 * plausible; that risk doesn't apply to a header-gated SMS cart.)
 */
function isTailMirror(data: Uint8Array, L: number): boolean {
  const t = data.length - L;
  if (t <= 0 || t > L) return false;
  for (let i = 0; i < t; i++) {
    if (data[L + i] !== data[L - t + i]) return false;
  }
  return true;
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

/** One 8 KB page — the smallest fill run we treat as padding. */
const MIN_FILL_RUN = 0x2000;

/**
 * Trim a Retrode over-dump to the real ROM size. The Retrode rounds the cart up
 * to a power of two and never trims SMS/GG on-device, so the tail is either a
 * byte-exact MIRROR of earlier address space or constant 0x00/0xFF fill.
 *
 * Per the verdict: the decision is GEOMETRY-driven, snapped to the known SMS
 * size ladder — NOT gated on the internal Sega checksum (advisory, frequently
 * wrong on GG/JP) and NOT a whole-buffer periodicity test (which misses the
 * tail-block-mirror shape of non-power-of-two carts). Returns the smallest
 * ladder length whose tail is a provable mirror or fill of earlier data; the
 * No-Intro DAT is the downstream arbiter. If nothing qualifies, the input is
 * returned unchanged.
 */
export function trimSms(input: Uint8Array): { data: Uint8Array; note?: string } {
  // Only trim something that actually looks like an SMS/GG ROM. Geometry alone
  // is not enough (arbitrary/periodic data can self-mirror); require a real
  // header — TMR SEGA or the magic-less alternate at $7FE0 — exactly as the
  // verdict demands. A real Retrode dump always carries one; headerless data is
  // returned unchanged.
  if (!detectHeader(input) && !detectAltHeader(input)) {
    return { data: input };
  }
  const D = input.length;
  for (const L of SMS_SIZE_LADDER) {
    if (L >= D) break; // ladder is ascending
    const mirror = isTailMirror(input, L);
    const fill = !mirror && isTailFill(input, L) && D - L >= MIN_FILL_RUN;
    if (!mirror && !fill) continue;
    const kb = L / 1024;
    const how = mirror ? "tail mirror" : `0x${input[L].toString(16).toUpperCase().padStart(2, "0")} fill`;
    return { data: input.subarray(0, L), note: `over-dump trimmed to ${kb} KB (${how})` };
  }
  return { data: input };
}

/** Region nibble -> Master System vs Game Gear (drives extension/DAT). */
export type SmsSystem = "sms" | "gg";

/**
 * Classify a region nibble as Master System or Game Gear, or null when the
 * nibble is unknown/absent (the driver then falls back to the file extension).
 * $3=SMS Japan, $4=SMS Export; $5=GG Japan, $6=GG Export, $7=GG International.
 */
export function systemFromRegion(region: number): SmsSystem | null {
  if (region === 0x3 || region === 0x4) return "sms";
  if (region === 0x5 || region === 0x6 || region === 0x7) return "gg";
  return null;
}

const REGION_NAMES: Record<number, string> = {
  0x3: "SMS Japan",
  0x4: "SMS Export",
  0x5: "GG Japan",
  0x6: "GG Export",
  0x7: "GG International",
};

export function regionName(code: number): string {
  return REGION_NAMES[code] ?? `Region 0x${code.toString(16).toUpperCase()}`;
}
