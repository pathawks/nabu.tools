import { GB_HEADER, GB_CART_TYPES, GB_ROM_SIZES, GB_RAM_SIZES } from "./gb-constants";
import type { CartridgeInfo } from "@/lib/types";

// References:
//   Game Boy cartridge header:
//     https://gbdev.io/pandocs/The_Cartridge_Header.html

/** CGB-flag sentinels. */
const CGB_FLAG_DUAL_MODE = 0x80;
const CGB_FLAG_EXCLUSIVE = 0xc0;
const SGB_SUPPORTED = 0x03;

/** Destination code (0x14A) -> region label. */
const GB_REGIONS: Record<number, string> = {
  0x00: "Japan",
  0x01: "Non-Japanese",
};

export interface GBHeaderInfo {
  title: string;
  isCGB: boolean;
  /** CGB support phrasing: "No", dual-mode, or GBC-exclusive. */
  cgbSupport: string;
  isSGB: boolean;
  cartType: number;
  cartTypeName: string;
  mbc: string;
  hasRam: boolean;
  hasBattery: boolean;
  romSizeCode: number;
  romSize: number;
  ramSizeCode: number;
  ramSize: number;
  /** Destination code (0x14A). */
  destinationCode: number;
  region: string;
  /** Mask ROM version number (0x14C). */
  version: number;
  /** Stored header checksum (0x14D). */
  headerChecksum: number;
  /** Recomputed header checksum (fold of 0x134-0x14C). */
  computedHeaderChecksum: number;
  headerChecksumValid: boolean;
  /** Stored 16-bit big-endian global checksum (0x14E-0x14F). */
  globalChecksum: number;
  /** Recomputed global checksum: sum of all bytes except the two stored ones. */
  computedGlobalChecksum: number;
  globalChecksumValid: boolean;
}

/** GB header checksum: fold 0x134..0x14C with `acc = acc - byte - 1`. */
function computeHeaderChecksum(data: Uint8Array): number {
  return Array.from(data.subarray(GB_HEADER.TITLE, GB_HEADER.HEADER_CHECKSUM)).reduce(
    (acc, byte) => (acc - byte - 1) & 0xff,
    0,
  );
}

/**
 * GB global checksum: 16-bit sum of every ROM byte EXCEPT the two stored
 * checksum bytes at 0x14E/0x14F. Computed by subtracting those two stored
 * bytes from a full-buffer byte sum (mod 0x10000).
 */
function computeGlobalChecksum(data: Uint8Array): number {
  const total = data.reduce((acc, byte) => (acc + byte) & 0xffff, 0);
  const stored =
    (data[GB_HEADER.GLOBAL_CHECKSUM] + data[GB_HEADER.GLOBAL_CHECKSUM + 1]) & 0xffff;
  return (total - stored) & 0xffff;
}

export function parseGBHeader(data: Uint8Array): GBHeaderInfo | null {
  if (data.length < 0x150) return null;

  // Extract title (0x134-0x143, null-terminated ASCII)
  let titleEnd = GB_HEADER.TITLE;
  const titleMaxLen = 16;
  for (let i = 0; i < titleMaxLen; i++) {
    if (data[GB_HEADER.TITLE + i] === 0) break;
    titleEnd = GB_HEADER.TITLE + i + 1;
  }
  const title = new TextDecoder("ascii")
    .decode(data.slice(GB_HEADER.TITLE, titleEnd))
    .replace(/[^\x20-\x7e]/g, "");

  const cgbFlag = data[GB_HEADER.CGB_FLAG];
  const isCGB = cgbFlag === CGB_FLAG_DUAL_MODE || cgbFlag === CGB_FLAG_EXCLUSIVE;
  const cgbSupport =
    cgbFlag === CGB_FLAG_DUAL_MODE
      ? "Yes (Compatible with GB and GBC)"
      : cgbFlag === CGB_FLAG_EXCLUSIVE
        ? "Yes (GBC Exclusive)"
        : "No";

  const sgbFlag = data[GB_HEADER.SGB_FLAG];
  const isSGB = sgbFlag === SGB_SUPPORTED;

  const cartType = data[GB_HEADER.CART_TYPE];
  const cartInfo = GB_CART_TYPES[cartType] ?? {
    name: `Unknown (0x${cartType.toString(16).padStart(2, "0")})`,
    mbc: "Unknown",
    ram: false,
    battery: false,
  };

  const romSizeCode = data[GB_HEADER.ROM_SIZE];
  const romSize = GB_ROM_SIZES[romSizeCode] ?? 32 * 1024;

  const ramSizeCode = data[GB_HEADER.RAM_SIZE];
  // MBC2 has built-in 512x4 bits RAM regardless of header
  const ramSize =
    cartInfo.mbc === "MBC2" ? 512 : (GB_RAM_SIZES[ramSizeCode] ?? 0);

  const destinationCode = data[GB_HEADER.DEST_CODE];
  const region = GB_REGIONS[destinationCode] ?? "Unknown";

  const version = data[GB_HEADER.VERSION];

  const computedHeaderChecksum = computeHeaderChecksum(data);
  const headerChecksum = data[GB_HEADER.HEADER_CHECKSUM];
  const headerChecksumValid = computedHeaderChecksum === headerChecksum;

  const globalChecksum =
    (data[GB_HEADER.GLOBAL_CHECKSUM] << 8) | data[GB_HEADER.GLOBAL_CHECKSUM + 1];
  const computedGlobalChecksum = computeGlobalChecksum(data);
  const globalChecksumValid = computedGlobalChecksum === globalChecksum;

  return {
    title,
    isCGB,
    cgbSupport,
    isSGB,
    cartType,
    cartTypeName: cartInfo.name,
    mbc: cartInfo.mbc,
    hasRam: cartInfo.ram,
    hasBattery: cartInfo.battery,
    romSizeCode,
    romSize,
    ramSizeCode,
    ramSize,
    destinationCode,
    region,
    version,
    headerChecksum,
    computedHeaderChecksum,
    headerChecksumValid,
    globalChecksum,
    computedGlobalChecksum,
    globalChecksumValid,
  };
}

export function gbHeaderToCartridgeInfo(header: GBHeaderInfo): CartridgeInfo {
  return {
    title: header.title,
    mapper: { id: header.cartType, name: header.mbc },
    romSize: header.romSize,
    saveSize: header.hasBattery ? header.ramSize : 0,
    saveType: header.hasBattery ? "SRAM" : undefined,
    meta: {
      cartTypeName: header.cartTypeName,
      isCGB: header.isCGB,
      isSGB: header.isSGB,
      headerChecksumValid: header.headerChecksumValid,
    },
  };
}
