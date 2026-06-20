/**
 * Sega Master System / Game Gear internal "TMR SEGA" header parsing — pure, no
 * DOM. Drives the post-dump SUMMARY screen for both the `sms` and `gg` system
 * IDs (one 8-bit cartridge bus, one header format).
 *
 * The only header is a 16-byte block embedded IN the ROM, mirrored at one of
 * three fixed boundaries depending on the dump size / mapper convention. It
 * carries a BCD product code, a version + region nibble, a ROM-size nibble, and
 * a stored 16-bit checksum. The checksum range varies with the size nibble and
 * excludes the header bytes; only the export SMS BIOS actually enforces it, so
 * GG / Japanese carts routinely ship a wrong value — surface it, don't gate on
 * it.
 *
 * Format reference (offsets, region / size nibbles, checksum range):
 *   https://www.smspower.org/Development/ROMHeader
 */

/** "TMR SEGA" signature bytes. */
const TMR_SEGA_SIGNATURE = [0x54, 0x4d, 0x52, 0x20, 0x53, 0x45, 0x47, 0x41];

/** Candidate header offsets, largest first (essentially all carts use $7FF0). */
const HEADER_OFFSETS = [0x7ff0, 0x3ff0, 0x1ff0];

const HEADER_BYTES = 16;
const STORED_CHECKSUM_OFFSET = 0x0a; // u16 LE
const PRODUCT_LOW_OFFSET = 0x0c;
const PRODUCT_MID_OFFSET = 0x0d;
const PRODUCT_HIGH_SIZE_OFFSET = 0x0e; // low nibble = product high digit, high nibble = ROM size code
const REGION_VERSION_OFFSET = 0x0f; // high nibble = region, low nibble = version
const LOW_NIBBLE_MASK = 0x0f;

/** Region nibble values from the Sega header docs. */
const REGION_SMS_JAPAN = 0x3;
const REGION_SMS_EXPORT = 0x4;
const REGION_GG_JAPAN = 0x5;
const REGION_GG_EXPORT = 0x6;
const REGION_GG_INTERNATIONAL = 0x7;

/** ROM-size codes used in the high nibble of byte $7FFE. */
const SIZE_CODE_256KB = 0x0;
const SIZE_CODE_512KB = 0x1;
const SIZE_CODE_1MB = 0x2;
const SIZE_CODE_8KB = 0xa;
const SIZE_CODE_16KB = 0xb;
const SIZE_CODE_32KB = 0xc;
const SIZE_CODE_48KB = 0xd;
const SIZE_CODE_64KB = 0xe;
const SIZE_CODE_128KB = 0xf;

/** Byte length declared by each ROM-size code (null = reserved/unknown). */
const SIZE_CODE_BYTES: Record<number, number> = {
  [SIZE_CODE_8KB]: 8 * 1024,
  [SIZE_CODE_16KB]: 16 * 1024,
  [SIZE_CODE_32KB]: 32 * 1024,
  [SIZE_CODE_48KB]: 48 * 1024,
  [SIZE_CODE_64KB]: 64 * 1024,
  [SIZE_CODE_128KB]: 128 * 1024,
  [SIZE_CODE_256KB]: 256 * 1024,
  [SIZE_CODE_512KB]: 512 * 1024,
  [SIZE_CODE_1MB]: 1024 * 1024,
};

/** Region nibble -> human-readable description (console qualifier in parens). */
const REGION_DESCRIPTIONS: Record<number, string> = {
  [REGION_SMS_JAPAN]: "Japan (SMS)",
  [REGION_SMS_EXPORT]: "Export (SMS)",
  [REGION_GG_JAPAN]: "Japan (GG)",
  [REGION_GG_EXPORT]: "Export (GG)",
  [REGION_GG_INTERNATIONAL]: "International (GG)",
};

export type SmsConsole = "Sega Master System" | "Sega Game Gear";

export interface SmsHeaderInfo {
  /** Console type, derived from the region nibble (GG regions -> Game Gear). */
  console: SmsConsole;
  /** Product code decoded from packed BCD across bytes $0C..$0E. */
  productCode: number;
  /** Version: low nibble of byte $7FFF. */
  version: number;
  /** Region nibble: high nibble of byte $7FFF. */
  regionCode: number;
  /** Human-readable region (e.g. "Export (SMS)"). */
  regionDescription: string;
  /** ROM-size code: high nibble of byte $7FFE. */
  romSizeCode: number;
  /** Declared ROM size in bytes, or null when the size code is reserved. */
  romSizeBytes: number | null;
  /** File offset where the "TMR SEGA" signature was found. */
  headerOffset: number;
  /** Total dumped file size in bytes. */
  fileSize: number;
  /** Stored 16-bit LE checksum at headerOffset+$0A. */
  storedChecksum: number;
  /** Checksum recomputed over the size-code's range (header gap excluded). */
  calculatedChecksum: number;
  /** Stored checksum matches the recomputed one. */
  checksumValid: boolean;
  /** The found header offset differs from the one the size code expects. */
  sizeHeaderMismatch: boolean;
}

function signatureMatches(data: Uint8Array, offset: number): boolean {
  if (offset + HEADER_BYTES > data.length) return false;
  return TMR_SEGA_SIGNATURE.every((b, i) => data[offset + i] === b);
}

/**
 * BCD-decode the packed product code: bytes $0C/$0D each hold two decimal digits
 * (tens in the high nibble) and the low nibble of byte $0E holds the most
 * significant digit.
 */
function decodeProductCode(header: Uint8Array): number {
  const bcd = (b: number) => (b >> 4) * 10 + (b & LOW_NIBBLE_MASK);
  const low = bcd(header[PRODUCT_LOW_OFFSET]);
  const mid = bcd(header[PRODUCT_MID_OFFSET]);
  const high = header[PRODUCT_HIGH_SIZE_OFFSET] & LOW_NIBBLE_MASK;
  return high * 10000 + mid * 100 + low;
}

/**
 * Header offset the size code expects:
 *  - 8 KB (0xA) -> $1FF0
 *  - 16 KB (0xB) -> $3FF0
 *  - 32 KB and larger -> $7FF0
 */
function expectedHeaderOffset(romSizeCode: number): number {
  if (romSizeCode === SIZE_CODE_8KB) return 0x1ff0;
  if (romSizeCode === SIZE_CODE_16KB) return 0x3ff0;
  return 0x7ff0;
}

function sumRange(data: Uint8Array, start: number, end: number): number {
  let sum = 0;
  const stop = Math.min(end, data.length);
  for (let i = Math.min(start, data.length); i < stop; i++) {
    sum = (sum + data[i]) & 0xffff;
  }
  return sum;
}

/**
 * Recompute the Sega 16-bit byte-sum checksum. The range is always
 * [0, headerOffset) — which excludes the 16 header bytes — plus an extra upper
 * region [$8000, end) whose end is named by the ROM-size code (64 KB and up).
 * Sub-64 KB codes are fully covered by the first range.
 */
export function calculateChecksum(
  data: Uint8Array,
  headerOffset: number,
  romSizeCode: number,
): number {
  let checksum = sumRange(data, 0, headerOffset);
  const upperEnd: Record<number, number> = {
    [SIZE_CODE_64KB]: 0x10000,
    [SIZE_CODE_128KB]: 0x20000,
    [SIZE_CODE_256KB]: 0x40000,
    [SIZE_CODE_512KB]: 0x80000,
    [SIZE_CODE_1MB]: 0x100000,
  };
  const end = upperEnd[romSizeCode];
  if (end != null) {
    checksum = (checksum + sumRange(data, 0x8000, end)) & 0xffff;
  }
  return checksum;
}

/**
 * Locate and parse the "TMR SEGA" header. Tries $7FF0, then the small-ROM
 * mirrors $3FF0 / $1FF0, accepting on signature match alone — the checksum is
 * NOT a precondition (GG / JP carts routinely ship a wrong one). Returns null
 * when no candidate carries the signature.
 */
export function parseSmsHeader(data: Uint8Array): SmsHeaderInfo | null {
  const headerOffset = HEADER_OFFSETS.find((o) => signatureMatches(data, o));
  if (headerOffset == null) return null;

  // Indexed from the block start so the named field offsets read the same as
  // the on-disk layout.
  const header = data.subarray(headerOffset, headerOffset + HEADER_BYTES);

  const storedChecksum =
    header[STORED_CHECKSUM_OFFSET] | (header[STORED_CHECKSUM_OFFSET + 1] << 8);
  const productCode = decodeProductCode(header);
  const romSizeCode = header[PRODUCT_HIGH_SIZE_OFFSET] >> 4;
  const regionByte = header[REGION_VERSION_OFFSET];
  const regionCode = regionByte >> 4;
  const version = regionByte & LOW_NIBBLE_MASK;

  const isGameGear =
    regionCode === REGION_GG_JAPAN ||
    regionCode === REGION_GG_EXPORT ||
    regionCode === REGION_GG_INTERNATIONAL;

  const calculatedChecksum = calculateChecksum(data, headerOffset, romSizeCode);

  return {
    console: isGameGear ? "Sega Game Gear" : "Sega Master System",
    productCode,
    version,
    regionCode,
    regionDescription: REGION_DESCRIPTIONS[regionCode] ?? "Unknown",
    romSizeCode,
    romSizeBytes: SIZE_CODE_BYTES[romSizeCode] ?? null,
    headerOffset,
    fileSize: data.length,
    storedChecksum,
    calculatedChecksum,
    checksumValid: calculatedChecksum === storedChecksum,
    sizeHeaderMismatch: expectedHeaderOffset(romSizeCode) !== headerOffset,
  };
}
