import type { CartridgeInfo } from "@/lib/types";

// References:
//   GBA cartridge header:
//     https://problemkaputt.de/gbatek.htm#gbacartridgeheader

// GBA cartridge header offsets
export const GBA_HEADER = {
  ENTRY_POINT: 0x00,
  LOGO: 0x04,
  TITLE: 0xa0, // 12 bytes
  GAME_CODE: 0xac, // 4 bytes
  FIXED_96H: 0xb2,
  UNIT_CODE: 0xb3,
  DEVICE_TYPE: 0xb4,
  VERSION: 0xbc,
  CHECKSUM: 0xbd,
} as const;

const HEADER_SIZE = 0xc0;
const TITLE_LEN = 12;
const GAME_CODE_LEN = 4;
const FIXED_VALUE = 0x96;
// The header checksum folds 0xE7 - b over [0xA0..0xBD); equivalently
// -(sum(0xA0..=0xBC) + 0x19), which is the form the verifier below uses.
const CHECKSUM_SEED = 0x19;
const CHECKSUM_START = 0xa0;
const CHECKSUM_END = 0xbc; // inclusive — the byte just below CHECKSUM

/**
 * Region inferred from the 4th game-code character, the standard Nintendo
 * destination letter. Unmapped letters resolve to "Unknown".
 */
export const GBA_REGION_BY_GAME_CODE: Record<string, string> = {
  J: "Japan",
  E: "North America",
  P: "Europe",
  D: "Germany",
  F: "France",
  I: "Italy",
  S: "Spain",
  H: "Netherlands",
  K: "Korea",
  A: "Asia",
  O: "Global",
};

export interface GBAHeaderInfo {
  title: string;
  gameCode: string;
  /** Region resolved from the 4th game-code character. */
  region: string;
  version: number;
  headerChecksum: number;
  /** The checksum recomputed over the covered header bytes. */
  computedChecksum: number;
  headerChecksumValid: boolean;
}

function decodeAscii(data: Uint8Array, start: number, len: number): string {
  return new TextDecoder("ascii")
    .decode(data.slice(start, start + len))
    .replace(/[^\x20-\x7e]/g, "");
}

/** Region from a game code's 4th destination character (undefined if blank). */
export function regionFromGameCode(gameCode: string): string {
  const dest = gameCode[3];
  return (dest && GBA_REGION_BY_GAME_CODE[dest]) ?? "Unknown";
}

/**
 * Recompute the GBA header checksum: fold 0xE7 - b over [0xA0..0xBD), which
 * equals -(sum(0xA0..=0xBC) + 0x19) & 0xFF.
 */
export function gbaHeaderChecksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = CHECKSUM_START; i <= CHECKSUM_END; i++) {
    sum = (sum + data[i]) & 0xff;
  }
  return -(sum + CHECKSUM_SEED) & 0xff;
}

/**
 * True when the buffer carries a structurally valid GBA header: the 0x96 fixed
 * byte at 0xB2 and a self-consistent header checksum. Used to avoid summarizing
 * noise as a header.
 */
export function isGBARom(data: Uint8Array): boolean {
  if (data.length < HEADER_SIZE || data[GBA_HEADER.FIXED_96H] !== FIXED_VALUE) {
    return false;
  }
  return gbaHeaderChecksum(data) === data[GBA_HEADER.CHECKSUM];
}

export function parseGBAHeader(data: Uint8Array): GBAHeaderInfo | null {
  if (data.length < HEADER_SIZE) return null;

  const title = decodeAscii(data, GBA_HEADER.TITLE, TITLE_LEN);
  const gameCode = decodeAscii(data, GBA_HEADER.GAME_CODE, GAME_CODE_LEN);
  const version = data[GBA_HEADER.VERSION];
  const computedChecksum = gbaHeaderChecksum(data);
  const headerChecksum = data[GBA_HEADER.CHECKSUM];

  return {
    title,
    gameCode,
    region: regionFromGameCode(gameCode),
    version,
    headerChecksum,
    computedChecksum,
    headerChecksumValid: computedChecksum === headerChecksum,
  };
}

export function gbaHeaderToCartridgeInfo(header: GBAHeaderInfo): CartridgeInfo {
  return {
    title: header.title,
    mapper: { id: 0, name: "None" },
    meta: {
      gameCode: header.gameCode,
      region: header.region,
      version: header.version,
      headerChecksumValid: header.headerChecksumValid,
    },
  };
}
