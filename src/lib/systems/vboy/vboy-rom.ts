/**
 * Virtual Boy ROM internal-header parsing — pure, no DOM.
 *
 * Unlike most cart headers, the Virtual Boy header sits near the END of the
 * ROM image, at (file_size − 0x220). It is a 32-byte block:
 *
 *   +0x00  title          20 bytes, Shift-JIS, space/NUL padded
 *   +0x14  reserved        5 bytes, must be 0x00
 *   +0x19  maker code      2 bytes, ASCII uppercase alphanumeric
 *   +0x1B  game code       4 bytes, ASCII uppercase alphanumeric
 *          (the 4th byte is the region letter)
 *   +0x1F  version         1 byte
 *
 * There is no internal checksum, so structural validity is established by the
 * gate checks (power-of-two size in range, zeroed reserved field, valid
 * maker/game codes, a printable title) rather than a stored hash.
 *
 * Reference:
 *   https://planetvb.com/modules/dokuwiki/doku.php?id=info_at_the_end_of_the_rom
 */

const MIN_ROM_SIZE = 0x20000; // 128 KB
const MAX_ROM_SIZE = 0x200000; // 2 MB
const HEADER_FROM_END = 0x220;
const HEADER_SIZE = 32;

const TITLE_START = 0x00;
const TITLE_END = 0x14;
const RESERVED_START = 0x14;
const RESERVED_END = 0x19;
const MAKER_CODE_START = 0x19;
const MAKER_CODE_END = 0x1b;
const GAME_CODE_START = 0x1b;
const GAME_CODE_END = 0x1f;
const VERSION_OFFSET = 0x1f;

export interface VirtualBoyHeader {
  /** Decoded Shift-JIS title, trimmed of padding. */
  title: string;
  /** 4-char game code (e.g. "ZZZE"); 4th char is the region letter. */
  gameCode: string;
  /** Region letter — the 4th game-code byte (e.g. "E", "J", "P"). */
  regionCode: string;
  /** Human region name for `regionCode`. */
  region: string;
  /** 2-char maker code (e.g. "01"). */
  makerCode: string;
  /** Mask-ROM revision byte. */
  version: number;
}

function isAsciiUppercaseAlnum(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x30 && b <= 0x39); // A-Z, 0-9
}

const sjis = new TextDecoder("shift-jis", { fatal: false });

/**
 * Decode the 20-byte Shift-JIS title, trimming spaces and NULs from both ends.
 * Pure ASCII titles decode identically under Shift-JIS, so we don't special-case
 * UTF-8 the way the host tool does — the byte source is the cart, not a file.
 */
function decodeTitle(bytes: Uint8Array): string {
  return sjis
    .decode(bytes)
    .replace(/^[\s\0]+/, "")
    .replace(/[\s\0]+$/, "");
}

// Nintendo region letters (the 4th game-code byte). Matches the DAT region
// names so the parsed value can feed verification metadata directly.
const REGION_NAMES: Record<string, string> = {
  J: "Japan",
  E: "USA",
  P: "Europe",
  D: "Germany",
  F: "France",
  I: "Italy",
  S: "Spain",
  H: "Netherlands",
  K: "Korea",
  A: "Asia",
  O: "World",
};

export function vboyRegionName(regionCode: string): string {
  return REGION_NAMES[regionCode] ?? "Unknown";
}

const asciiCode = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => String.fromCharCode(b)).join("");

/**
 * Parse a Virtual Boy ROM image. Returns null when the bytes don't present a
 * valid header — wrong/non-power-of-two size, non-zero reserved field, invalid
 * maker/game codes, or an unprintable title — so noise never produces a result.
 */
export function parseVirtualBoyRom(data: Uint8Array): VirtualBoyHeader | null {
  const len = data.length;

  // File size must be a power of two in range 128 KB – 2 MB.
  if (len < MIN_ROM_SIZE || len > MAX_ROM_SIZE || (len & (len - 1)) !== 0) {
    return null;
  }

  const headerOffset = len - HEADER_FROM_END;
  if (headerOffset < 0 || headerOffset + HEADER_SIZE > len) return null;
  const header = data.subarray(headerOffset, headerOffset + HEADER_SIZE);

  // Reserved bytes (+0x14, 5 bytes) must all be zero.
  for (let i = RESERVED_START; i < RESERVED_END; i++) {
    if (header[i] !== 0) return null;
  }

  // Maker code (+0x19, 2 bytes) must be ASCII uppercase alphanumeric.
  if (
    !isAsciiUppercaseAlnum(header[MAKER_CODE_START]) ||
    !isAsciiUppercaseAlnum(header[MAKER_CODE_END - 1])
  ) {
    return null;
  }

  // Game code (+0x1B, 4 bytes) must be ASCII uppercase alphanumeric.
  for (let i = GAME_CODE_START; i < GAME_CODE_END; i++) {
    if (!isAsciiUppercaseAlnum(header[i])) return null;
  }

  // Title (+0x00, 20 bytes): require at least one printable ASCII or space
  // character (rejects an all-padding or all-control-byte field as noise).
  const title = decodeTitle(header.subarray(TITLE_START, TITLE_END));
  if (![...title].some((ch) => /[\x20-\x7e]/.test(ch))) return null;

  const gameCode = asciiCode(header.subarray(GAME_CODE_START, GAME_CODE_END));
  const makerCode = asciiCode(
    header.subarray(MAKER_CODE_START, MAKER_CODE_END),
  );
  const regionCode = gameCode.charAt(3);

  return {
    title,
    gameCode,
    regionCode,
    region: vboyRegionName(regionCode),
    makerCode,
    version: header[VERSION_OFFSET],
  };
}
