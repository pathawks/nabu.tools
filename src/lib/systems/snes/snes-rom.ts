/**
 * SNES/SFC internal-header parsing, over-dump trimming, and checksum.
 * Shared by the SNES SystemHandler (validation/summary) and the Retrode 2
 * over-dump trimmer. Pure functions, no DOM dependencies.
 *
 * Algorithm verified against a real 24 Mbit (3 MB) cart over-dumped to 4 MB:
 * the trailing 1 MB byte-mirrors the 3rd MB, and the SNES non-power-of-two
 * checksum (sum(low 2MB) + 2·sum(high 1MB)) over the trimmed 3 MB equals the
 * stored header checksum — so the trim is gated on that checksum, never on
 * shape alone.
 */

export type SnesMap = "lorom" | "hirom" | "exhirom";

export interface SnesHeader {
  /** File offset of the header window (the CPU $FFC0 base). */
  offset: number;
  map: SnesMap;
  mapMode: number; // $FFD5
  cartType: number; // $FFD6
  romSizeCode: number; // $FFD7
  ramSizeCode: number; // $FFD8
  region: number; // $FFD9
  revision: number; // $FFDB (version / mask-ROM revision)
  title: string;
  checksum: number; // stored $FFDE..$FFDF
  complement: number; // stored $FFDC..$FFDD
  /** checksum + complement == 0xFFFF. */
  checksumValid: boolean;
}

const HEADER_CANDIDATES: { offset: number; map: SnesMap; nibble: number[] }[] =
  [
    { offset: 0x7fc0, map: "lorom", nibble: [0, 2] },
    { offset: 0xffc0, map: "hirom", nibble: [1] },
    { offset: 0x40ffc0, map: "exhirom", nibble: [5] },
  ];

/** Real SNES cart sizes in bytes (ascending), incl. non-power-of-two carts. */
export const SNES_SIZE_LADDER = [
  0x40000, // 256 KB
  0x80000, // 512 KB
  0xc0000, // 768 KB
  0x100000, // 1 MB
  0x180000, // 1.5 MB
  0x200000, // 2 MB
  0x280000, // 2.5 MB
  0x300000, // 3 MB
  0x400000, // 4 MB
  0x500000, // 5 MB
  0x600000, // 6 MB
  0x800000, // 8 MB
];

/** Strip a 512-byte SWC/SMC/FIG copier header if present. */
export function stripCopierHeader(data: Uint8Array): Uint8Array {
  return data.length % 0x8000 === 512 ? data.subarray(512) : data;
}

function sumBytes(data: Uint8Array, start: number, end: number): number {
  let s = 0;
  for (let i = start; i < end; i++) s += data[i];
  return s;
}

/**
 * SNES 16-bit checksum with power-of-two mirror normalization. For a
 * power-of-two ROM it's a plain byte sum; for a non-power-of-two ROM the
 * high remainder is weighted to model address-space mirroring (e.g. 3 MB =
 * sum(2 MB) + 2·sum(1 MB)).
 */
export function snesChecksum(data: Uint8Array): number {
  const n = data.length;
  if (n === 0) return 0;
  let lp = 1;
  while (lp * 2 <= n) lp *= 2;
  if (lp === n) return sumBytes(data, 0, n) & 0xffff;
  const lr = n - lp;
  // Non-clean layouts (lr doesn't divide lp) fall back to a naive sum.
  if (lp % lr !== 0) return sumBytes(data, 0, n) & 0xffff;
  const factor = lp / lr;
  return (sumBytes(data, 0, lp) + factor * sumBytes(data, lp, n)) & 0xffff;
}

function decodeTitle(data: Uint8Array, base: number): string {
  let s = "";
  for (let i = 0; i < 21; i++) {
    const b = data[base + i];
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : " ";
  }
  return s.replace(/\s+$/, "");
}

function printableFraction(data: Uint8Array, base: number): number {
  let printable = 0;
  let realChars = 0; // genuine ASCII, not 0x00 padding
  for (let i = 0; i < 21; i++) {
    const b = data[base + i];
    if (b >= 0x20 && b < 0x7f) {
      printable++;
      realChars++;
    } else if (b === 0x00) {
      printable++; // a title may be 0x00-padded
    }
  }
  // An all-padding window (e.g. a blank/0x00-filled region) is not a title:
  // require at least one real character before the padding counts, so an
  // all-zero buffer can't score the printable bonus and masquerade as a header.
  return realChars > 0 ? printable / 21 : 0;
}

/** Locate and score the internal header; returns the best candidate or null. */
export function detectHeader(data: Uint8Array): SnesHeader | null {
  let best: SnesHeader | null = null;
  let bestScore = -1;
  for (const cand of HEADER_CANDIDATES) {
    const base = cand.offset;
    if (base + 0x40 > data.length) continue;
    const checksum = data[base + 0x1e] | (data[base + 0x1f] << 8);
    const complement = data[base + 0x1c] | (data[base + 0x1d] << 8);
    const mapMode = data[base + 0x15];
    const checksumValid = ((checksum + complement) & 0xffff) === 0xffff;
    const reset = data[base + 0x3c] | (data[base + 0x3d] << 8);

    let score = 0;
    if (checksumValid) score += 4;
    if (cand.nibble.includes(mapMode & 0x0f)) score += 2;
    if (printableFraction(data, base) >= 0.75) score += 1;
    if (reset >= 0x8000) score += 1;

    if (score > bestScore) {
      bestScore = score;
      best = {
        offset: base,
        map: cand.map,
        mapMode,
        cartType: data[base + 0x16],
        romSizeCode: data[base + 0x17],
        ramSizeCode: data[base + 0x18],
        region: data[base + 0x19],
        revision: data[base + 0x1b],
        title: decodeTitle(data, base),
        checksum,
        complement,
        checksumValid,
      };
    }
  }
  // Require a minimal score so we don't "detect" a header in noise.
  return best && bestScore >= 3 ? best : null;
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

/** The tail [L:end] is a byte-exact mirror of the equal-length block before L. */
function isTailMirror(data: Uint8Array, L: number): boolean {
  const t = data.length - L;
  if (t <= 0 || t > L) return false;
  return regionsEqual(data, L, L - t, t);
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

/**
 * Trim a Retrode over-dump to the real ROM size. Returns the smallest ladder
 * length whose tail is a provable mirror/fill of earlier data AND whose
 * recomputed internal checksum matches the stored header checksum. If nothing
 * qualifies (no valid header, unusual checksum, or already-correct size) the
 * input is returned unchanged — No-Intro verification is the backstop.
 */
export function trimSnes(input: Uint8Array): {
  data: Uint8Array;
  note?: string;
} {
  const data = stripCopierHeader(input);
  const strippedNote =
    data.length !== input.length
      ? "stripped 512-byte copier header"
      : undefined;
  const passthrough = strippedNote
    ? { data, note: strippedNote }
    : { data: input };

  const header = detectHeader(data);
  if (!header || !header.checksumValid) return passthrough;

  const D = data.length;
  const stored = header.checksum;
  for (const L of SNES_SIZE_LADDER) {
    if (L >= D) break; // ladder is ascending
    if (!isTailMirror(data, L) && !isTailFill(data, L)) continue;
    if (snesChecksum(data.subarray(0, L)) !== stored) continue;
    const mb = (L / (1024 * 1024)).toFixed(L % (1024 * 1024) === 0 ? 0 : 1);
    const hex = stored.toString(16).toUpperCase().padStart(4, "0");
    const note =
      (strippedNote ? `${strippedNote}; ` : "") +
      `over-dump trimmed to ${mb} MB (header checksum 0x${hex})`;
    return { data: data.subarray(0, L), note };
  }
  return passthrough;
}

const REGION_NAMES: Record<number, string> = {
  0x00: "Japan",
  0x01: "USA",
  0x02: "Europe",
  0x03: "Sweden/Scandinavia",
  0x06: "France",
  0x07: "Netherlands",
  0x08: "Spain",
  0x09: "Germany",
  0x0a: "Italy",
  0x0b: "China",
  0x0d: "Korea",
  0x0f: "Canada",
  0x10: "Brazil",
  0x11: "Australia",
};

export function regionName(code: number): string {
  return REGION_NAMES[code] ?? `Region 0x${code.toString(16).toUpperCase()}`;
}

// Map-mode byte ($FFD5) layout: low nibble selects the memory map, bit 4 is the
// FastROM/SlowROM access-speed flag.
const MAP_MODE_MASK = 0x0f;
const MAP_MODE_FASTROM_BIT = 0x10;

const MAP_MODE_NAMES: Record<number, string> = {
  0x00: "LoROM",
  0x01: "HiROM",
  0x02: "SA-1 ROM",
  0x03: "ExLoROM",
  0x05: "ExHiROM",
};

/** Human name for the memory map selected by the low nibble of $FFD5. */
export function mapModeName(mapMode: number): string {
  const mode = mapMode & MAP_MODE_MASK;
  return MAP_MODE_NAMES[mode] ?? `Mode 0x${mode.toString(16).toUpperCase()}`;
}

export type RomSpeed = "FastROM" | "SlowROM";

/** Access speed encoded by bit 4 of $FFD5: set = FastROM (3.58 MHz). */
export function romSpeed(mapMode: number): RomSpeed {
  return mapMode & MAP_MODE_FASTROM_BIT ? "FastROM" : "SlowROM";
}

const CART_TYPE_NAMES: Record<number, string> = {
  0x00: "ROM Only",
  0x01: "ROM + RAM",
  0x02: "ROM + RAM + Battery",
  0x03: "ROM + Enhancement Chip",
  0x13: "ROM + Super FX",
  0x1a: "ROM + SA-1",
  0x1b: "ROM + SA-1 + RAM",
};

/** Human name for the cartridge-hardware byte at $FFD6. */
export function cartTypeName(cartType: number): string {
  const name = CART_TYPE_NAMES[cartType];
  return name
    ? `${name} (0x${cartType.toString(16).toUpperCase().padStart(2, "0")})`
    : `Unknown (0x${cartType.toString(16).toUpperCase().padStart(2, "0")})`;
}

// SNES size encoding: a code byte N maps to 0x400 << N bytes (1 KiB base unit).
const SIZE_CODE_UNIT = 0x400;

/** Decode a ROM/RAM size code byte ($FFD7 / $FFD8) to a byte count. */
export function decodeSizeCode(code: number): number {
  return SIZE_CODE_UNIT << code;
}

/**
 * Format a byte count as a binary-prefixed size string (KiB / MiB), matching
 * the size labels RetroSpector prints. A code of 0 (no RAM) yields "None".
 */
export function formatSize(bytes: number): string {
  if (bytes <= 0) return "None";
  const MIB = 1024 * 1024;
  const KIB = 1024;
  if (bytes >= MIB) {
    const mib = bytes / MIB;
    return `${Number.isInteger(mib) ? mib : mib.toFixed(2)} MiB`;
  }
  const kib = bytes / KIB;
  return `${Number.isInteger(kib) ? kib : kib.toFixed(2)} KiB`;
}
