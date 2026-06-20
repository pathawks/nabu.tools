/**
 * Nintendo 64 internal-header parsing, byte-order normalization, CIC-chip
 * detection, and boot-block CRC computation. Pure functions, no DOM.
 *
 * Unlike SNES there is no whole-ROM internal checksum, but the header CRC1/CRC2
 * (0x10/0x14) cover the IPL3 boot block + first 1 MB and are reproducible: the
 * console's CIC (copy-protection) chip seeds an HLE checksum that the boot ROM
 * recomputes and compares. We mirror that algorithm here, so a clean dump whose
 * recomputed CRC1/CRC2 equal the stored pair is internally consistent (the same
 * check the real boot ROM performs). The seed depends on the CIC variant, which
 * is fingerprinted from a byte of the IPL3.
 *
 * References:
 *   N64 ROM header / cartridge format: https://n64brew.dev/wiki/ROM_Header
 *   N64 CIC chips and boot checksums:   https://n64brew.dev/wiki/CIC-NUS
 *   N64 ROM byte ordering:              https://n64brew.dev/wiki/ROM_Header#Byte_Swap
 */

export type N64ByteOrder = "z64" | "v64" | "n64";

export interface N64Header {
  /** Detected source byte order of the input (canonical big-endian is z64). */
  byteOrder: N64ByteOrder;
  /** Internal image name (0x20, 20 bytes, Shift-JIS, trailing space/zero trimmed). */
  title: string;
  /** Conventional 4-char game serial: cart-ID pair (0x3C-0x3D) + region (0x3E). */
  gameCode: string;
  /** Raw country/region byte (0x3E). */
  countryCode: number;
  /** Resolved region label for the country byte. */
  region: string;
  /** Media-format byte (0x3B, ASCII) and its resolved label. */
  mediaCode: string;
  mediaFormat: string;
  /** ROM revision / version (0x3F). */
  revision: number;
  /** Stored CRC1 (0x10) and CRC2 (0x14), big-endian. */
  crc1: number;
  crc2: number;
  /** CRC1/CRC2 recomputed from the IPL3 + boot region via the CIC algorithm. */
  calculatedCrc1: number;
  calculatedCrc2: number;
  /** Detected CIC selector byte (0x29B of the boot block) and its variant name. */
  cicSelector: number;
  cic: string;
  /** Recomputed CRC pair matches the stored pair (boot-ROM self-check). */
  checksumValid: boolean;
}

// Header magic words (read big-endian from offset 0).
const MAGIC_BIG_ENDIAN = 0x80371240; // z64, No-Intro canonical
const MAGIC_LITTLE_ENDIAN = 0x40123780; // n64, 32-bit word-swapped
const MAGIC_BYTE_SWAPPED = 0x37804012; // v64, 16-bit byte-swapped

const FORMAT_MAGIC_LEN = 4;
const CRC1_OFFSET = 0x10;
const CRC2_OFFSET = 0x14;
const TITLE_START = 0x20;
const TITLE_END = 0x34;
const MEDIA_OFFSET = 0x3b;
const CART_ID_START = 0x3c;
const COUNTRY_CODE_OFFSET = 0x3e;
const REVISION_OFFSET = 0x3f;
const HEADER_LEN = 0x40;

// CIC fingerprinting + boot-block CRC computation.
const CRC_MIN_ROM_SIZE = 0x1000;
const CIC_SELECTOR_OFFSET = 0x29b;
const CIC_6105_SELECTOR = 0x1c;
const CIC_6103_SELECTOR = 0x8d;
const CIC_6106_SELECTOR = 0x9e;
const CIC_6105_SEED = 0xdf26f436;
const CIC_6103_SEED = 0xa3886759;
const CIC_6106_SEED = 0x1fea617a;
const CIC_DEFAULT_SEED = 0xf8ca4ddc;
const CRC_DATA_START = 0x1000;
const CRC_DATA_LEN = 0x100000;
const CIC_6105_TABLE_BASE = 0x0750;

const REGION_NAMES: Record<number, string> = {
  0x37: "Beta",
  0x41: "Asia (NTSC)",
  0x42: "Brazil",
  0x43: "China",
  0x44: "Germany",
  0x45: "North America",
  0x46: "France",
  0x47: "Gateway 64 (NTSC)",
  0x48: "Netherlands",
  0x49: "Italy",
  0x4a: "Japan",
  0x4b: "Korea",
  0x4c: "Gateway 64 (PAL)",
  0x4e: "Canada",
  0x50: "Europe (basic spec.)",
  0x53: "Spain",
  0x55: "Australia",
  0x57: "Scandinavia",
  0x58: "Europe",
  0x59: "Europe",
};

const MEDIA_FORMATS: Record<string, string> = {
  N: "Cartridge",
  D: "64DD disk",
  C: "Cartridge part of expandable game",
  E: "64DD expansion for cart",
  Z: "Aleck64 cart",
};

const CIC_NAMES: Record<number, string> = {
  [CIC_6105_SELECTOR]: "CIC-NUS-6105",
  [CIC_6103_SELECTOR]: "CIC-NUS-6103",
  [CIC_6106_SELECTOR]: "CIC-NUS-6106",
};

export function regionName(code: number): string {
  return REGION_NAMES[code] ?? `Unknown (0x${code.toString(16).toUpperCase()})`;
}

export function mediaFormat(code: string): string {
  return MEDIA_FORMATS[code] ?? "Unknown";
}

export function cicName(selector: number): string {
  return CIC_NAMES[selector] ?? "CIC-NUS-6102/7101";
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

function add32(a: number, b: number): number {
  return (a + b) >>> 0;
}

function mul32(a: number, b: number): number {
  return Math.imul(a, b) >>> 0;
}

/** Rotate-left a 32-bit value (matches Rust u32::rotate_left). */
function rotl32(v: number, bits: number): number {
  const n = bits & 0x1f;
  return n === 0 ? v >>> 0 : ((v << n) | (v >>> (32 - n))) >>> 0;
}

/** Identify byte order from the offset-0 magic, or null if unrecognized. */
export function detectByteOrder(data: Uint8Array): N64ByteOrder | null {
  if (data.length < FORMAT_MAGIC_LEN) return null;
  switch (be32(data, 0)) {
    case MAGIC_BIG_ENDIAN:
      return "z64";
    case MAGIC_LITTLE_ENDIAN:
      return "n64";
    case MAGIC_BYTE_SWAPPED:
      return "v64";
    default:
      return null;
  }
}

/** Swap each adjacent pair of bytes across the buffer (v64 -> z64). */
function swap16(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  const n = data.length & ~1;
  for (let i = 0; i < n; i += 2) {
    out[i] = data[i + 1];
    out[i + 1] = data[i];
  }
  if (n !== data.length) out[n] = data[n];
  return out;
}

/** Reverse each 4-byte word across the buffer (n64 -> z64). */
function swap32(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  const n = data.length & ~3;
  for (let i = 0; i < n; i += 4) {
    out[i] = data[i + 3];
    out[i + 1] = data[i + 2];
    out[i + 2] = data[i + 1];
    out[i + 3] = data[i];
  }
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

const SJIS = new TextDecoder("shift-jis", { fatal: false });

/**
 * Decode the 20-byte internal image name. The field is conventionally ASCII but
 * Japanese carts use Shift-JIS; nabu has a built-in shift-jis TextDecoder (as
 * used by the PS1 memory-card parser), so we decode through it (it subsumes
 * ASCII) and trim NUL/space padding from both ends.
 */
function decodeTitle(data: Uint8Array): string {
  return SJIS.decode(data)
    .replace(/[\s\0]+$/, "")
    .replace(/^[\s\0]+/, "");
}

function asciiChar(b: number): string {
  return b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "?";
}

/**
 * Recompute the boot-block CRC1/CRC2 the way the N64 boot ROM does. The CIC
 * variant (fingerprinted from a byte of IPL3) selects the seed; CRC-6105 also
 * folds in a rolling table read from the IPL3 itself. Operates on the 1 MB
 * region from 0x1000. Returns null if the buffer is too small to cover it.
 */
export function calculateCrc(
  data: Uint8Array,
): { crc1: number; crc2: number; selector: number } | null {
  if (data.length < CRC_MIN_ROM_SIZE) return null;

  const selector = data[CIC_SELECTOR_OFFSET];
  const seed =
    selector === CIC_6105_SELECTOR
      ? CIC_6105_SEED
      : selector === CIC_6103_SELECTOR
        ? CIC_6103_SEED
        : selector === CIC_6106_SELECTOR
          ? CIC_6106_SEED
          : CIC_DEFAULT_SEED;

  let t1 = seed;
  let t2 = seed;
  let t3 = seed;
  let t4 = seed;
  let t5 = seed;
  let t6 = seed;

  const end = Math.min(data.length, CRC_DATA_START + CRC_DATA_LEN) & ~3;
  for (let i = CRC_DATA_START; i + 4 <= end; i += 4) {
    const d = be32(data, i);
    const r = rotl32(d, d & 0x1f);

    if (selector === CIC_6105_SELECTOR) {
      const tableIndex = CIC_6105_TABLE_BASE + (i & 0xff);
      t1 = add32(t1, (be32(data, tableIndex) ^ d) >>> 0);
    } else {
      t1 = add32(t1, (add32(t5, r) ^ d) >>> 0);
    }
    t2 = (t2 ^ (t2 > d >>> 0 ? r : (add32(t6, d) ^ d) >>> 0)) >>> 0;
    t3 = (t3 ^ d) >>> 0;
    // t4 += 1 when t6 + d overflows 32 bits (Rust checked_add is None).
    t4 = add32(t4, t6 + d > 0xffffffff ? 1 : 0);
    t5 = add32(t5, r);
    t6 = add32(t6, d);
  }

  let crc1: number;
  let crc2: number;
  if (selector === CIC_6106_SELECTOR) {
    crc1 = add32(mul32(t6, t4), t3);
    crc2 = add32(mul32(t5, t2), t1);
  } else if (selector === CIC_6103_SELECTOR) {
    crc1 = add32((t6 ^ t4) >>> 0, t3);
    crc2 = add32((t5 ^ t2) >>> 0, t1);
  } else {
    crc1 = (t6 ^ t4 ^ t3) >>> 0;
    crc2 = (t5 ^ t2 ^ t1) >>> 0;
  }

  return { crc1, crc2, selector };
}

/**
 * Parse the 64-byte internal header. Detects byte order, normalizes the whole
 * buffer to big-endian (the boot-block CRC needs the full 1 MB region, not just
 * the 64-byte window), then reads the fields and recomputes CRC1/CRC2. Returns
 * null if the offset-0 magic is not a recognizable N64 ordering or the buffer
 * is shorter than the header.
 */
export function parseN64Header(input: Uint8Array): N64Header | null {
  const norm = normalizeByteOrder(input);
  if (!norm || norm.data.length < HEADER_LEN) return null;
  const data = norm.data;

  const crc1 = be32(data, CRC1_OFFSET);
  const crc2 = be32(data, CRC2_OFFSET);
  const computed = calculateCrc(data);
  const calculatedCrc1 = computed?.crc1 ?? 0;
  const calculatedCrc2 = computed?.crc2 ?? 0;
  const cicSelector = computed?.selector ?? 0;

  const gameCode =
    asciiChar(data[CART_ID_START]) +
    asciiChar(data[CART_ID_START + 1]) +
    asciiChar(data[COUNTRY_CODE_OFFSET]);
  const mediaCode = asciiChar(data[MEDIA_OFFSET]);
  const countryCode = data[COUNTRY_CODE_OFFSET];

  return {
    byteOrder: norm.byteOrder,
    title: decodeTitle(data.subarray(TITLE_START, TITLE_END)),
    gameCode,
    countryCode,
    region: regionName(countryCode),
    mediaCode,
    mediaFormat: mediaFormat(mediaCode),
    revision: data[REVISION_OFFSET],
    crc1,
    crc2,
    calculatedCrc1,
    calculatedCrc2,
    cicSelector,
    cic: cicName(cicSelector),
    checksumValid:
      computed !== null && calculatedCrc1 === crc1 && calculatedCrc2 === crc2,
  };
}
