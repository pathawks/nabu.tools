import { describe, it, expect } from "vitest";
import { GenesisSystemHandler } from "./genesis-system-handler";
import {
  is32xRom,
  isGenesisRom,
  parseSegaHeader,
  segaChecksum,
} from "./genesis-header";

const HEADER_BYTES = 0x200;

/** Deterministic, well-varied byte at index i (avoids accidental fill tails). */
const fillByte = (i: number) => (i ^ (i >>> 5) ^ (i >>> 11) ^ 0x3c) & 0xff;

/** Write an ASCII string into a fixed-width field, space-padded. */
function writeField(d: Uint8Array, off: number, len: number, text: string) {
  for (let i = 0; i < len; i++) {
    d[off + i] = i < text.length ? text.charCodeAt(i) : 0x20;
  }
}

function be16set(d: Uint8Array, off: number, v: number) {
  d[off] = (v >> 8) & 0xff;
  d[off + 1] = v & 0xff;
}

function be32set(d: Uint8Array, off: number, v: number) {
  d[off] = (v >>> 24) & 0xff;
  d[off + 1] = (v >>> 16) & 0xff;
  d[off + 2] = (v >>> 8) & 0xff;
  d[off + 3] = v & 0xff;
}

/**
 * Build a synthetic Genesis ROM with a complete internal header and a VALID
 * stored checksum (computed exactly as the parser does over $200..ROM-end).
 * `consoleName` selects the signature ("SEGA GENESIS    " or "SEGA 32X        ").
 */
function buildRom(
  size: number,
  consoleName: string,
  opts: {
    copyright?: string;
    domestic?: string;
    overseas?: string;
    device?: string;
    region?: string;
  } = {},
): Uint8Array {
  const d = new Uint8Array(size);
  for (let i = HEADER_BYTES; i < size; i++) d[i] = fillByte(i);

  writeField(d, 0x100, 16, consoleName);
  writeField(d, 0x110, 16, opts.copyright ?? "(C)T-12 1993.SEP");
  writeField(d, 0x120, 48, opts.domestic ?? "DOMESTIC TITLE");
  writeField(d, 0x150, 48, opts.overseas ?? "OVERSEAS TITLE");
  writeField(d, 0x190, 16, opts.device ?? "J");
  writeField(d, 0x1f0, 4, opts.region ?? "JUE");
  be32set(d, 0x1a0, 0x000000); // ROM start
  be32set(d, 0x1a4, size - 1); // ROM end (inclusive)

  // Compute and store the checksum last, over the finalized body.
  be16set(d, 0x18e, segaChecksum(d));
  return d;
}

describe("parseSegaHeader", () => {
  it("parses a full Genesis header with a valid stored checksum", () => {
    const rom = buildRom(0x40000, "SEGA GENESIS    ");
    const info = parseSegaHeader(rom)!;
    expect(info.console).toBe("genesis");
    expect(info.domesticTitle).toBe("DOMESTIC TITLE");
    expect(info.overseasTitle).toBe("OVERSEAS TITLE");
    expect(info.copyright).toBe("(C)T-12 1993.SEP");
    expect(info.regions).toBe("JUE");
    expect(info.regionDescription).toBe("Japan, USA, Europe");
    expect(info.checksumValid).toBe(true);
    expect(info.calculatedChecksum).toBe(info.storedChecksum);
  });

  it("recognises the 32X signature", () => {
    const rom = buildRom(0x40000, "SEGA 32X        ");
    const info = parseSegaHeader(rom)!;
    expect(info.console).toBe("32x");
    expect(info.checksumValid).toBe(true);
  });

  it("accepts the alternate MEGA DRIVE signature", () => {
    const rom = buildRom(0x40000, "SEGA MEGA DRIVE ");
    expect(parseSegaHeader(rom)!.console).toBe("genesis");
  });

  it("flags a checksum mismatch when body bytes change after the sum is set", () => {
    const rom = buildRom(0x40000, "SEGA GENESIS    ");
    rom[0x300] ^= 0xff; // alter a summed byte
    const info = parseSegaHeader(rom)!;
    expect(info.checksumValid).toBe(false);
  });

  it("returns null for noise (no SEGA signature)", () => {
    const noise = new Uint8Array(0x40000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(parseSegaHeader(noise)).toBeNull();
  });

  it("returns null for a buffer too small to hold a header", () => {
    expect(parseSegaHeader(new Uint8Array(0x100))).toBeNull();
  });
});

describe("isGenesisRom / is32xRom", () => {
  it("differentiates Genesis from 32X by the signature field", () => {
    const gen = buildRom(0x40000, "SEGA GENESIS    ");
    const x32 = buildRom(0x40000, "SEGA 32X        ");
    expect(isGenesisRom(gen)).toBe(true);
    expect(is32xRom(gen)).toBe(false);
    expect(is32xRom(x32)).toBe(true);
    expect(isGenesisRom(x32)).toBe(false);
  });
});

describe("GenesisSystemHandler.summarizeDump (DB-free internal-checksum check)", () => {
  const handler = new GenesisSystemHandler();

  it("reports a consistent checksum and surfaces the parsed header fields", () => {
    const rom = buildRom(0x40000, "SEGA GENESIS    ");
    const summary = handler.summarizeDump(rom)!;
    expect(summary).not.toBeNull();
    expect(summary.integrity).toEqual({
      ok: true,
      message: "Internal checksum consistent",
    });
    expect(summary.rows).toContainEqual([
      "Console",
      "Sega Genesis / Mega Drive",
    ]);
    expect(summary.rows).toContainEqual(["Overseas title", "OVERSEAS TITLE"]);
    expect(summary.rows).toContainEqual(["Copyright", "(C)T-12 1993.SEP"]);
    expect(summary.rows).toContainEqual(["Region", "Japan, USA, Europe (JUE)"]);
  });

  it("labels a 32X dump's console correctly", () => {
    const rom = buildRom(0x40000, "SEGA 32X        ");
    const summary = handler.summarizeDump(rom)!;
    expect(summary.rows).toContainEqual(["Console", "Sega 32X"]);
  });

  it("reports a mismatch when a summed byte changes after the checksum was set", () => {
    const rom = buildRom(0x40000, "SEGA GENESIS    ");
    rom[0x400] ^= 0xff;
    const summary = handler.summarizeDump(rom)!;
    expect(summary.integrity?.ok).toBe(false);
    expect(summary.integrity?.message).toBe(
      "Genesis internal checksum mismatch",
    );
  });

  it("returns null when no header is detected (noise)", () => {
    const noise = new Uint8Array(0x40000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.summarizeDump(noise)).toBeNull();
  });
});
