import { describe, it, expect } from "vitest";
import { SNESSystemHandler } from "./snes-system-handler";
import { snesChecksum } from "./snes-rom";

const MB = 1024 * 1024;

/** Deterministic, well-varied byte at index i. */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

/**
 * Build a synthetic LoROM ROM with a self-consistent internal header at
 * $7FC0 (same cancellation trick as snes-rom.test.ts: writing C and ~C makes
 * snesChecksum(rom) === C). `title` is written into the 21-byte title window,
 * space-padded to mimic a real header.
 */
function buildRom(size: number, title: string): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  const b = 0x7fc0;
  for (let i = 0; i < 21; i++) data[b + i] = title.charCodeAt(i) || 0x20;
  data[b + 0x15] = 0x20; // map mode: LoROM, SlowROM
  data[b + 0x16] = 0x00; // cart type: ROM only
  data[b + 0x17] = 0x0b; // ROM size code (advisory)
  data[b + 0x18] = 0x00; // no SRAM
  data[b + 0x19] = 0x01; // region: USA
  data[b + 0x3c] = 0x00; // reset vector -> $8000 so the header scores
  data[b + 0x3d] = 0x80;
  data[b + 0x1c] = 0xff; // placeholder complement 0xFFFF
  data[b + 0x1d] = 0xff;
  data[b + 0x1e] = 0x00; // placeholder checksum 0x0000
  data[b + 0x1f] = 0x00;
  const c = snesChecksum(data);
  data[b + 0x1e] = c & 0xff;
  data[b + 0x1f] = (c >> 8) & 0xff;
  const comp = c ^ 0xffff;
  data[b + 0x1c] = comp & 0xff;
  data[b + 0x1d] = (comp >> 8) & 0xff;
  return data;
}

describe("SNESSystemHandler.headerTitle", () => {
  const handler = new SNESSystemHandler();

  it("returns the trimmed internal title for a synthesized ROM", () => {
    const rom = buildRom(2 * MB, "TEST GAME            ");
    expect(handler.headerTitle(rom)).toBe("TEST GAME");
  });

  it("returns undefined when no header is detected (noise)", () => {
    const noise = new Uint8Array(0x10000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.headerTitle(noise)).toBeUndefined();
  });

  it("returns undefined for a buffer too small to hold a header", () => {
    expect(handler.headerTitle(new Uint8Array(0x100))).toBeUndefined();
  });

  it("returns undefined when the detected header's title is blank", () => {
    // A self-consistent header whose title window is all spaces: the header
    // detects, but the title decodes to "" -> undefined, not an empty stem.
    const rom = buildRom(2 * MB, "                     ");
    expect(handler.headerTitle(rom)).toBeUndefined();
  });
});

describe("SNESSystemHandler.summarizeDump (DB-free internal-checksum check)", () => {
  const handler = new SNESSystemHandler();

  it("reports consistent internal checksum for a self-consistent header", () => {
    const rom = buildRom(2 * MB, "TEST GAME            ");
    const summary = handler.summarizeDump(rom);
    expect(summary).not.toBeNull();
    expect(summary!.integrity).toEqual({
      ok: true,
      message: "Internal checksum consistent",
    });
    // Surfaces the decoded header fields for context. Map mode 0x20 = LoROM
    // (low nibble 0) at SlowROM speed (bit 4 clear); ROM size code 0x0B
    // decodes to 2 MiB; RAM code 0 means no on-cart RAM; region 0x01 = USA.
    expect(summary!.rows).toContainEqual(["Title", "TEST GAME"]);
    expect(summary!.rows).toContainEqual(["Map mode", "LoROM"]);
    expect(summary!.rows).toContainEqual(["ROM speed", "SlowROM"]);
    expect(summary!.rows).toContainEqual(["Cartridge type", "ROM Only (0x00)"]);
    expect(summary!.rows).toContainEqual(["ROM size", "2 MiB"]);
    expect(summary!.rows).toContainEqual(["RAM size", "None"]);
    expect(summary!.rows).toContainEqual(["Region", "USA"]);
  });

  it("decodes FastROM speed, an enhancement-chip cart type, and SRAM size", () => {
    const rom = buildRom(2 * MB, "TEST GAME            ");
    const b = 0x7fc0;
    rom[b + 0x15] = 0x31; // map mode: HiROM (nibble 1) + FastROM (bit 4)
    rom[b + 0x16] = 0x02; // cart type: ROM + RAM + Battery
    rom[b + 0x18] = 0x05; // RAM size code 5 -> 0x400 << 5 = 32 KiB
    rom[b + 0x1b] = 0x01; // revision 1
    // Re-derive the checksum/complement after mutating header bytes.
    rom[b + 0x1c] = 0xff;
    rom[b + 0x1d] = 0xff;
    rom[b + 0x1e] = 0x00;
    rom[b + 0x1f] = 0x00;
    const c = snesChecksum(rom);
    rom[b + 0x1e] = c & 0xff;
    rom[b + 0x1f] = (c >> 8) & 0xff;
    const comp = c ^ 0xffff;
    rom[b + 0x1c] = comp & 0xff;
    rom[b + 0x1d] = (comp >> 8) & 0xff;

    const summary = handler.summarizeDump(rom);
    expect(summary!.integrity?.ok).toBe(true);
    expect(summary!.rows).toContainEqual(["Map mode", "HiROM"]);
    expect(summary!.rows).toContainEqual(["ROM speed", "FastROM"]);
    expect(summary!.rows).toContainEqual([
      "Cartridge type",
      "ROM + RAM + Battery (0x02)",
    ]);
    expect(summary!.rows).toContainEqual(["RAM size", "32 KiB"]);
    expect(summary!.rows).toContainEqual(["Revision", "Rev 1"]);
  });

  it("reports a mismatch when a byte changes after the checksum was set", () => {
    const rom = buildRom(2 * MB, "TEST GAME            ");
    // Flip a non-header byte: the stored checksum/complement still satisfy
    // checksum+complement==0xFFFF, but snesChecksum(rom) no longer equals it.
    rom[0] ^= 0xff;
    const summary = handler.summarizeDump(rom);
    expect(summary!.integrity?.ok).toBe(false);
    expect(summary!.integrity?.message).toBe("Internal checksum mismatch");
  });

  it("returns null when no header is detected (noise)", () => {
    const noise = new Uint8Array(0x10000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.summarizeDump(noise)).toBeNull();
  });
});
