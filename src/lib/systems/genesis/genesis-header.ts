/**
 * Sega Mega Drive / Genesis (and 32X) internal-header parsing and the stored
 * 16-bit checksum, faithful to the on-disk cartridge header at $100..$1FF.
 * Pure functions, no DOM dependencies — this is the rich descriptive parser
 * behind the post-dump summary, distinct from genesis-rom.ts (which owns
 * over-dump trimming and filename/title selection).
 *
 * References:
 *   Sega Mega Drive / Genesis ROM header format:
 *     https://segaretro.org/Sega_Mega_Drive/ROM_format
 *   Checksum algorithm:
 *     https://segaretro.org/Sega_Mega_Drive/Checksum
 *   Region codes and device support strings:
 *     https://plutiedev.com/rom-header#region
 *
 * The cart is 16-bit big-endian on the 68000 bus; a Retrode-class dumper writes
 * a PLAIN LINEAR big-endian .bin, so every multi-byte field below is big-endian
 * and the header sits at a fixed offset (no LoROM/HiROM candidate selection).
 */

// Sega cartridge header layout (0x100..0x1FF), shared by Mega Drive/Genesis
// and 32X.
const HEADER_MIN_BYTES = 0x200;
const CONSOLE_NAME_START = 0x100;
const CONSOLE_NAME_END = 0x110;
const COPYRIGHT_START = 0x110;
const COPYRIGHT_END = 0x120;
const DOMESTIC_TITLE_START = 0x120;
const DOMESTIC_TITLE_END = 0x150;
const OVERSEAS_TITLE_START = 0x150;
const OVERSEAS_TITLE_END = 0x180;
const STORED_CHECKSUM_START = 0x18e;
const DEVICE_SUPPORT_START = 0x190;
const DEVICE_SUPPORT_END = 0x1a0;
const ROM_SIZE_START = 0x1a4;
const REGIONS_START = 0x1f0;
const REGIONS_END = 0x1f4;

// The 16-bit word checksum sums from 0x200 (the byte after the header) to EOF.
const CHECKSUM_DATA_START = HEADER_MIN_BYTES;

// Console identity strings stored at 0x100..0x10F in the Sega header.
const CONSOLE_NAME_32X = "SEGA 32X        ";
const CONSOLE_NAME_MEGA_DRIVE = "SEGA MEGA DRIVE ";
const CONSOLE_NAME_GENESIS = "SEGA GENESIS    ";

export type SegaConsole = "genesis" | "32x";

const CONSOLE_LABELS: Record<SegaConsole, string> = {
  genesis: "Sega Genesis / Mega Drive",
  "32x": "Sega 32X",
};

/** Human label for the detected console variant. */
export function consoleLabel(console: SegaConsole): string {
  return CONSOLE_LABELS[console];
}

export interface SegaRomInfo {
  /** Which Sega console the header signature identifies. */
  console: SegaConsole;
  /** Domestic (Japanese) title field, $120-$14F, trimmed. */
  domesticTitle: string;
  /** Overseas (international) title field, $150-$17F, trimmed. */
  overseasTitle: string;
  /** Copyright / release string, $110-$11F, e.g. "(C)T-12 1993.SEP". */
  copyright: string;
  /** Device-support string, $190-$19F (which peripherals the game uses). */
  deviceSupport: string;
  /** Raw region code field, $1F0-$1F3, uppercased and NUL-trimmed. */
  regions: string;
  /** Human description of the region codes, e.g. "Japan, USA, Europe". */
  regionDescription: string;
  /** Stored 16-bit checksum word at $18E (big-endian). */
  storedChecksum: number;
  /** Recomputed 16-bit word-sum checksum over $200..end. */
  calculatedChecksum: number;
  /** True when the recomputed checksum equals the stored one. */
  checksumValid: boolean;
}

/**
 * Decode a fixed-width header text field to printable ASCII: non-printable
 * bytes become spaces, runs of whitespace collapse, and the result is trimmed.
 * (The format's overseas title, copyright, device-support and region fields are
 * ASCII; a domestic title may carry Shift-JIS, which collapses to spaces here.)
 */
function decodeField(data: Uint8Array, start: number, end: number): string {
  let s = "";
  for (let i = start; i < end; i++) {
    const b = data[i];
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : " ";
  }
  return s.replace(/\s+/g, " ").trim();
}

/** Raw 16-byte console-identity string at $100, exact (no trimming). */
function consoleName(data: Uint8Array): string {
  let s = "";
  for (let i = CONSOLE_NAME_START; i < CONSOLE_NAME_END; i++) {
    s += String.fromCharCode(data[i]);
  }
  return s;
}

/** True when the header signature marks a Mega Drive / Genesis cartridge. */
export function isGenesisRom(data: Uint8Array): boolean {
  if (data.length < HEADER_MIN_BYTES) return false;
  const name = consoleName(data);
  return name === CONSOLE_NAME_MEGA_DRIVE || name === CONSOLE_NAME_GENESIS;
}

/** True when the header signature marks a 32X cartridge. */
export function is32xRom(data: Uint8Array): boolean {
  if (data.length < HEADER_MIN_BYTES) return false;
  return consoleName(data) === CONSOLE_NAME_32X;
}

/**
 * Region-code field → human description. The field mixes letter codes (J/U/E)
 * and the older hex-bitmask codes (1/4/5/8/F); both are recognised.
 */
function describeRegions(regions: string): string {
  const has = (c: string) => regions.includes(c);
  if (has("J") && has("U") && has("E")) return "Japan, USA, Europe";
  if (has("J") && has("U")) return "Japan, USA";
  if (has("J") && has("E")) return "Japan, Europe";
  if (has("U") && has("E")) return "USA, Europe";
  if (has("J")) return "Japan";
  if (has("U")) return "USA";
  if (has("E")) return "Europe";
  if (has("1")) return "NTSC-J";
  if (has("4")) return "NTSC-U";
  if (has("5")) return "NTSC";
  if (has("8")) return "PAL";
  if (has("F")) return "All Consoles";
  return "Unknown";
}

/**
 * The internal $18E checksum: a uniform 16-bit big-endian word sum over
 * $200..end (the bytes after the 0x200-byte header), mod 0x10000. The cart
 * header and 68000 vectors ($000-$1FF) are excluded.
 *
 * When the header carries the ROM-end address ($1A4, inclusive) and it falls
 * within the buffer, the sum stops there — matching real hardware, which sums
 * only the populated mask ROM and ignores any over-dumped mirror/fill tail.
 */
export function segaChecksum(data: Uint8Array): number {
  let limit = data.length;
  if (data.length >= HEADER_MIN_BYTES) {
    const romEnd =
      ((data[ROM_SIZE_START] << 24) |
        (data[ROM_SIZE_START + 1] << 16) |
        (data[ROM_SIZE_START + 2] << 8) |
        data[ROM_SIZE_START + 3]) >>>
      0;
    const romSize = romEnd + 1;
    if (romSize >= CHECKSUM_DATA_START && romSize < limit) limit = romSize;
  }
  let sum = 0;
  for (let i = CHECKSUM_DATA_START; i + 1 < limit; i += 2) {
    sum += (data[i] << 8) | data[i + 1];
  }
  return sum & 0xffff;
}

/**
 * Parse the Sega cartridge header at the fixed offset $100. Returns null when
 * the console-identity field carries no recognised Sega signature, so we never
 * "detect" a header in noise, an interleaved file, or a header-less dump.
 */
export function parseSegaHeader(data: Uint8Array): SegaRomInfo | null {
  if (data.length < HEADER_MIN_BYTES) return null;
  const is32x = is32xRom(data);
  if (!isGenesisRom(data) && !is32x) return null;

  const copyright = decodeField(data, COPYRIGHT_START, COPYRIGHT_END);
  const regions = decodeField(data, REGIONS_START, REGIONS_END).toUpperCase();
  const storedChecksum =
    (data[STORED_CHECKSUM_START] << 8) | data[STORED_CHECKSUM_START + 1];
  const calculatedChecksum = segaChecksum(data);

  return {
    console: is32x ? "32x" : "genesis",
    domesticTitle: decodeField(data, DOMESTIC_TITLE_START, DOMESTIC_TITLE_END),
    overseasTitle: decodeField(data, OVERSEAS_TITLE_START, OVERSEAS_TITLE_END),
    copyright,
    deviceSupport: decodeField(data, DEVICE_SUPPORT_START, DEVICE_SUPPORT_END),
    regions,
    regionDescription: describeRegions(regions),
    storedChecksum,
    calculatedChecksum,
    checksumValid: storedChecksum === calculatedChecksum,
  };
}
