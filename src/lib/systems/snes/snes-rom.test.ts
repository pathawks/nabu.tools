import { describe, it, expect } from "vitest";
import {
  cartTypeName,
  decodeSizeCode,
  detectHeader,
  formatSize,
  mapModeName,
  romSpeed,
  snesChecksum,
  stripCopierHeader,
  trimSnes,
} from "./snes-rom";

const MB = 1024 * 1024;

/** Deterministic, well-varied byte at index i (1st MB differs from later MBs). */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

/**
 * Build a synthetic LoROM ROM with a self-consistent internal header at
 * $7FC0. The checksum/complement use the standard cancellation trick: the
 * four bytes always contribute a constant to the sum, so writing C and ~C
 * makes snesChecksum(rom) === C regardless of C.
 */
function buildRom(size: number): { data: Uint8Array; checksum: number } {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  const b = 0x7fc0;
  for (let i = 0; i < 21; i++) data[b + i] = "TESTROM".charCodeAt(i) || 0x20;
  data[b + 0x15] = 0x20; // map mode: LoROM, SlowROM
  data[b + 0x16] = 0x00; // cart type: ROM only
  data[b + 0x17] = 0x0b; // ROM size code (advisory)
  data[b + 0x18] = 0x00; // no SRAM
  data[b + 0x19] = 0x01; // region: USA
  // reset vector -> $8000 so the header scores
  data[b + 0x3c] = 0x00;
  data[b + 0x3d] = 0x80;
  // placeholder checksum 0x0000 / complement 0xFFFF
  data[b + 0x1c] = 0xff;
  data[b + 0x1d] = 0xff;
  data[b + 0x1e] = 0x00;
  data[b + 0x1f] = 0x00;
  const c = snesChecksum(data);
  data[b + 0x1e] = c & 0xff;
  data[b + 0x1f] = (c >> 8) & 0xff;
  const comp = c ^ 0xffff;
  data[b + 0x1c] = comp & 0xff;
  data[b + 0x1d] = (comp >> 8) & 0xff;
  return { data, checksum: c };
}

/** Over-dump where the tail mirrors the block immediately before `realSize`. */
function mirrorOverdump(real: Uint8Array, total: number): Uint8Array {
  const out = new Uint8Array(total);
  out.set(real, 0);
  const t = total - real.length;
  out.set(real.subarray(real.length - t, real.length), real.length);
  return out;
}

function fillOverdump(real: Uint8Array, total: number, v: number): Uint8Array {
  const out = new Uint8Array(total);
  out.set(real, 0);
  out.fill(v, real.length);
  return out;
}

/** Fast byte equality (vitest's toEqual is far too slow on multi-MB arrays). */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

describe("snesChecksum", () => {
  it("is self-consistent for a built ROM", () => {
    const { data, checksum } = buildRom(2 * MB);
    expect(snesChecksum(data)).toBe(checksum);
  });

  it("3MB split-sum equals the (naive) checksum of its 4MB mirror over-dump", () => {
    const { data, checksum } = buildRom(3 * MB);
    expect(snesChecksum(data)).toBe(checksum); // split-sum over 3MB
    const over = mirrorOverdump(data, 4 * MB);
    // 4MB is a power of two, so snesChecksum is a plain byte sum; the mirror
    // makes it equal the 3MB split-sum — the real-cart identity that lets a
    // 4MB over-dump pass the stored checksum yet still need trimming.
    expect(snesChecksum(over)).toBe(checksum);
  });
});

describe("detectHeader", () => {
  it("finds a valid LoROM header", () => {
    const { data, checksum } = buildRom(2 * MB);
    const h = detectHeader(data);
    expect(h).not.toBeNull();
    expect(h!.map).toBe("lorom");
    expect(h!.checksumValid).toBe(true);
    expect(h!.checksum).toBe(checksum);
  });

  it("returns null for noise", () => {
    const noise = new Uint8Array(0x10000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37) & 0xff;
    expect(detectHeader(noise)).toBeNull();
  });

  it("returns null for an all-zero buffer (no phantom LoROM header)", () => {
    // All-zero used to score 3 (mapMode nibble 0 = LoROM + 0x00-counts-as-
    // printable) and report a bogus LoROM header. It must score below threshold.
    expect(detectHeader(new Uint8Array(0x10000))).toBeNull();
  });
});

describe("trimSnes", () => {
  it("trims a 3MB cart over-dumped to 4MB (mirror) down to exactly 3MB", () => {
    const { data } = buildRom(3 * MB);
    const over = mirrorOverdump(data, 4 * MB);
    const { data: trimmed } = trimSnes(over);
    expect(trimmed.length).toBe(3 * MB);
    expect(bytesEqual(trimmed, data)).toBe(true);
  });

  it("trims a 2MB cart full-mirrored to 4MB down to 2MB", () => {
    const { data } = buildRom(2 * MB);
    const over = mirrorOverdump(data, 4 * MB); // tail == [0:2MB]
    expect(trimSnes(over).data.length).toBe(2 * MB);
  });

  it("trims a 3MB cart 0xFF-padded to 4MB down to 3MB", () => {
    const { data } = buildRom(3 * MB);
    const over = fillOverdump(data, 4 * MB, 0xff);
    expect(trimSnes(over).data.length).toBe(3 * MB);
  });

  it("leaves an already-correct ROM untouched", () => {
    const { data } = buildRom(2 * MB);
    expect(trimSnes(data).data.length).toBe(2 * MB);
  });

  it("does not trim when no header/checksum is trustworthy", () => {
    const over = new Uint8Array(4 * MB);
    for (let i = 0; i < over.length; i++) over[i] = (i * 91) & 0xff;
    expect(trimSnes(over).data.length).toBe(4 * MB);
  });
});

describe("header field resolvers", () => {
  it("decodes the low nibble of $FFD5 to a map-mode name", () => {
    expect(mapModeName(0x20)).toBe("LoROM"); // FastROM bit set, nibble 0
    expect(mapModeName(0x01)).toBe("HiROM");
    expect(mapModeName(0x02)).toBe("SA-1 ROM");
    expect(mapModeName(0x03)).toBe("ExLoROM");
    expect(mapModeName(0x05)).toBe("ExHiROM");
    expect(mapModeName(0x0a)).toBe("Mode 0xA");
  });

  it("reads the FastROM/SlowROM speed bit (bit 4 of $FFD5)", () => {
    expect(romSpeed(0x20)).toBe("SlowROM"); // 0x20 has bit 4 clear
    expect(romSpeed(0x30)).toBe("FastROM"); // bit 4 set
    expect(romSpeed(0x31)).toBe("FastROM");
  });

  it("names the cartridge-type byte ($FFD6) with its hex code", () => {
    expect(cartTypeName(0x00)).toBe("ROM Only (0x00)");
    expect(cartTypeName(0x02)).toBe("ROM + RAM + Battery (0x02)");
    expect(cartTypeName(0x13)).toBe("ROM + Super FX (0x13)");
    expect(cartTypeName(0x1a)).toBe("ROM + SA-1 (0x1A)");
    expect(cartTypeName(0xff)).toBe("Unknown (0xFF)");
  });

  it("decodes size codes as 0x400 << code and formats them", () => {
    expect(decodeSizeCode(0)).toBe(0x400); // 1 KiB unit
    expect(decodeSizeCode(0x0b)).toBe(2 * MB);
    expect(formatSize(decodeSizeCode(0x0b))).toBe("2 MiB");
    expect(formatSize(decodeSizeCode(0x05))).toBe("32 KiB");
    expect(formatSize(0)).toBe("None");
  });
});

describe("stripCopierHeader", () => {
  it("removes a 512-byte copier header when present", () => {
    const { data } = buildRom(2 * MB);
    const withHdr = new Uint8Array(data.length + 512);
    withHdr.set(data, 512);
    expect(stripCopierHeader(withHdr).length).toBe(2 * MB);
  });

  it("leaves a clean power-of-two ROM alone", () => {
    const { data } = buildRom(2 * MB);
    expect(stripCopierHeader(data).length).toBe(2 * MB);
  });
});
