import { describe, it, expect } from "vitest";
import { GenesisSystemHandler } from "./genesis-system-handler";
import { genesisChecksum } from "./genesis-rom";

const MB = 1024 * 1024;

/** Deterministic, well-varied byte at index i. */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

function writeAscii(data: Uint8Array, off: number, s: string, len: number) {
  for (let i = 0; i < len; i++)
    data[off + i] = i < s.length ? s.charCodeAt(i) : 0x20;
}

function writeU32BE(data: Uint8Array, off: number, v: number) {
  data[off] = (v >>> 24) & 0xff;
  data[off + 1] = (v >>> 16) & 0xff;
  data[off + 2] = (v >>> 8) & 0xff;
  data[off + 3] = v & 0xff;
}

/**
 * Build a synthetic linear big-endian Genesis ROM with a valid internal header
 * at $100, writing the domestic name at $120 and the overseas name at $150.
 */
function buildRom(
  size: number,
  opts: { domestic?: string; overseas?: string } = {},
): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  writeAscii(data, 0x100, "SEGA MEGA DRIVE ", 16);
  writeAscii(data, 0x120, opts.domestic ?? "DOMESTIC GAME", 48);
  writeAscii(data, 0x150, opts.overseas ?? "TEST GAME", 48);
  writeAscii(data, 0x180, "GM 00000000-00", 14);
  writeU32BE(data, 0x1a0, 0x000000);
  writeU32BE(data, 0x1a4, size - 1);
  writeAscii(data, 0x1f0, "U", 3);
  const c = genesisChecksum(data);
  data[0x18e] = (c >> 8) & 0xff;
  data[0x18f] = c & 0xff;
  return data;
}

describe("GenesisSystemHandler.headerTitle", () => {
  const handler = new GenesisSystemHandler();

  it("returns the overseas name ($150) for a synthesized ROM", () => {
    expect(handler.headerTitle(buildRom(2 * MB))).toBe("TEST GAME");
  });

  it("falls back to the domestic name ($120) when overseas is blank", () => {
    const rom = buildRom(1 * MB, { domestic: "DOMESTIC NAME", overseas: "" });
    expect(handler.headerTitle(rom)).toBe("DOMESTIC NAME");
  });

  it("collapses internal space runs into a clean filename stem", () => {
    const rom = buildRom(1 * MB, { overseas: "  TEST   THE  GAME  " });
    expect(handler.headerTitle(rom)).toBe("TEST THE GAME");
  });

  it("returns undefined when no SEGA header is present (noise)", () => {
    const noise = new Uint8Array(0x10000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.headerTitle(noise)).toBeUndefined();
  });

  it("returns undefined for a buffer too small to hold a header", () => {
    expect(handler.headerTitle(new Uint8Array(0x100))).toBeUndefined();
  });

  it("returns undefined when both name fields are blank", () => {
    const rom = buildRom(2 * MB, { domestic: "", overseas: "" });
    expect(handler.headerTitle(rom)).toBeUndefined();
  });
});
