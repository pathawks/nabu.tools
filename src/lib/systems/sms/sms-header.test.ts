import { describe, it, expect } from "vitest";
import { SMSSystemHandler } from "./sms-system-handler";
import { calculateChecksum, parseSmsHeader } from "./sms-header";

const TMR_SEGA = [0x54, 0x4d, 0x52, 0x20, 0x53, 0x45, 0x47, 0x41];

/** Deterministic, well-varied byte at index i (so the body isn't all-zero). */
const fillByte = (i: number) => (i ^ (i >>> 5) ^ (i >>> 11) ^ 0x3c) & 0xff;

interface HeaderFields {
  size: number;
  /** Header offset; defaults to $7FF0. */
  offset?: number;
  /** Product code as packed BCD source (low/mid bytes + high digit). */
  productLow?: number;
  productMid?: number;
  productHighDigit?: number;
  /** High nibble of byte $0E. */
  romSizeCode: number;
  /** High nibble of byte $0F. */
  regionCode: number;
  /** Low nibble of byte $0F. */
  version?: number;
}

/**
 * Build a synthetic SMS/GG ROM carrying a "TMR SEGA" header with a VALID stored
 * checksum: we write the header, recompute the checksum the same way the parser
 * does (calculateChecksum), then store it LE — so parseSmsHeader reports
 * checksumValid === true.
 */
function buildRom(f: HeaderFields): Uint8Array {
  const data = new Uint8Array(f.size);
  for (let i = 0; i < f.size; i++) data[i] = fillByte(i);

  const base = f.offset ?? 0x7ff0;
  for (let i = 0; i < TMR_SEGA.length; i++) data[base + i] = TMR_SEGA[i];
  data[base + 0x0c] = f.productLow ?? 0x00;
  data[base + 0x0d] = f.productMid ?? 0x00;
  data[base + 0x0e] =
    ((f.romSizeCode & 0x0f) << 4) | ((f.productHighDigit ?? 0) & 0x0f);
  data[base + 0x0f] = ((f.regionCode & 0x0f) << 4) | ((f.version ?? 0) & 0x0f);

  // Zero the stored-checksum field, compute over the size-code range, store LE.
  data[base + 0x0a] = 0;
  data[base + 0x0b] = 0;
  const c = calculateChecksum(data, base, f.romSizeCode);
  data[base + 0x0a] = c & 0xff;
  data[base + 0x0b] = (c >> 8) & 0xff;
  return data;
}

describe("parseSmsHeader", () => {
  it("parses a 32 KB SMS export header with a valid checksum", () => {
    // Product code BCD: high digit 1, mid byte 0x23, low byte 0x45 -> 12345.
    const rom = buildRom({
      size: 0x8000,
      romSizeCode: 0xc, // 32 KB
      regionCode: 0x4, // Export (SMS)
      version: 2,
      productHighDigit: 1,
      productMid: 0x23,
      productLow: 0x45,
    });
    const h = parseSmsHeader(rom)!;
    expect(h).not.toBeNull();
    expect(h.console).toBe("Sega Master System");
    expect(h.regionDescription).toBe("Export (SMS)");
    expect(h.productCode).toBe(12345);
    expect(h.version).toBe(2);
    expect(h.romSizeCode).toBe(0xc);
    expect(h.romSizeBytes).toBe(32 * 1024);
    expect(h.headerOffset).toBe(0x7ff0);
    expect(h.checksumValid).toBe(true);
    expect(h.sizeHeaderMismatch).toBe(false);
  });

  it("classifies a Game Gear region nibble as Game Gear", () => {
    const rom = buildRom({
      size: 0x8000,
      romSizeCode: 0xc,
      regionCode: 0x6, // Export (GG)
    });
    const h = parseSmsHeader(rom)!;
    expect(h.console).toBe("Sega Game Gear");
    expect(h.regionDescription).toBe("Export (GG)");
  });

  it("detects a mirrored header at $1FF0 for an 8 KB size code", () => {
    const rom = buildRom({
      size: 0x2000,
      offset: 0x1ff0,
      romSizeCode: 0xa, // 8 KB -> expects header at $1FF0
      regionCode: 0x4,
    });
    const h = parseSmsHeader(rom)!;
    expect(h.headerOffset).toBe(0x1ff0);
    expect(h.romSizeBytes).toBe(8 * 1024);
    expect(h.checksumValid).toBe(true);
    expect(h.sizeHeaderMismatch).toBe(false);
  });

  it("flags a header offset that disagrees with the size code", () => {
    // 8 KB size code but the header sits at $7FF0 (not the expected $1FF0).
    const rom = buildRom({
      size: 0x8000,
      offset: 0x7ff0,
      romSizeCode: 0xa,
      regionCode: 0x4,
    });
    const h = parseSmsHeader(rom)!;
    expect(h.sizeHeaderMismatch).toBe(true);
  });

  it("reports checksumValid === false when a body byte changes after the fact", () => {
    const rom = buildRom({ size: 0x8000, romSizeCode: 0xc, regionCode: 0x4 });
    rom[0x10] ^= 0xff; // perturb a checksummed byte, leave the header intact
    const h = parseSmsHeader(rom)!;
    expect(h.checksumValid).toBe(false);
  });

  it("returns null when the TMR SEGA signature is absent (noise)", () => {
    const noise = new Uint8Array(0x8000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(parseSmsHeader(noise)).toBeNull();
  });
});

describe("SMSSystemHandler.summarizeDump (DB-free internal-checksum check)", () => {
  const handler = new SMSSystemHandler("sms");

  it("summarizes a valid header with integrity.ok === true", () => {
    const rom = buildRom({
      size: 0x8000,
      romSizeCode: 0xc,
      regionCode: 0x4,
      version: 1,
      productHighDigit: 1,
      productMid: 0x23,
      productLow: 0x45,
    });
    const summary = handler.summarizeDump(rom)!;
    expect(summary).not.toBeNull();
    expect(summary.integrity).toEqual({
      ok: true,
      message: "Internal checksum consistent",
    });
    expect(summary.title).toBe("Sega Master System header");
    expect(summary.rows).toContainEqual(["Console", "Sega Master System"]);
    expect(summary.rows).toContainEqual(["Region", "Export (SMS)"]);
    expect(summary.rows).toContainEqual(["Product code", "12345"]);
    expect(summary.rows).toContainEqual(["Version", "1"]);
    expect(summary.rows).toContainEqual(["ROM size", "32 KB"]);
  });

  it("omits the Version row when the version nibble is zero", () => {
    const rom = buildRom({ size: 0x8000, romSizeCode: 0xc, regionCode: 0x4 });
    const summary = handler.summarizeDump(rom)!;
    expect(summary.rows.some(([field]) => field === "Version")).toBe(false);
  });

  it("flags integrity.ok === false with a mismatch message on a corrupt checksum", () => {
    const rom = buildRom({ size: 0x8000, romSizeCode: 0xc, regionCode: 0x4 });
    rom[0x10] ^= 0xff; // break the checksum without removing the header
    const summary = handler.summarizeDump(rom)!;
    expect(summary.integrity?.ok).toBe(false);
    expect(summary.integrity?.message).toBe(
      "Master System internal checksum mismatch",
    );
  });

  it("uses the Game Gear display name in the mismatch message for gg", () => {
    const ggHandler = new SMSSystemHandler("gg");
    const rom = buildRom({ size: 0x8000, romSizeCode: 0xc, regionCode: 0x6 });
    rom[0x10] ^= 0xff;
    const summary = ggHandler.summarizeDump(rom)!;
    expect(summary.integrity?.message).toBe(
      "Game Gear internal checksum mismatch",
    );
  });

  it("returns null when no header is detected (noise)", () => {
    const noise = new Uint8Array(0x8000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.summarizeDump(noise)).toBeNull();
  });
});
