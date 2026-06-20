import { describe, it, expect } from "vitest";
import {
  detectHeader,
  genesisChecksum,
  trimGenesis,
  isSmdInterleaved,
  deinterleaveSmd,
} from "./genesis-rom";

const KB = 1024;
const MB = 1024 * 1024;

/** Deterministic, well-varied byte at index i (1st 256KB differs from later). */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

function writeAscii(data: Uint8Array, off: number, s: string, len: number) {
  for (let i = 0; i < len; i++) data[off + i] = i < s.length ? s.charCodeAt(i) : 0x20;
}

function writeU32BE(data: Uint8Array, off: number, v: number) {
  data[off] = (v >>> 24) & 0xff;
  data[off + 1] = (v >>> 16) & 0xff;
  data[off + 2] = (v >>> 8) & 0xff;
  data[off + 3] = v & 0xff;
}

/**
 * Build a synthetic linear big-endian Genesis ROM with a valid internal header
 * at $100. The $1A4 end address is set to size-1 and the $18E checksum is the
 * uniform word sum over $200..end. `system` lets a caller mark an SSF cart.
 */
function buildRom(
  size: number,
  opts: {
    system?: string;
    save?: boolean;
    domestic?: string;
    overseas?: string;
  } = {},
): { data: Uint8Array; checksum: number } {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  // 68000 vectors $000-$0FF and header $100-$1FF must not look like body fill
  // for the checksum identity; they're excluded from the sum ($200..end) anyway.
  writeAscii(data, 0x100, opts.system ?? "SEGA MEGA DRIVE ", 16);
  writeAscii(data, 0x120, opts.domestic ?? "DOMESTIC GAME", 48); // domestic name
  writeAscii(data, 0x150, opts.overseas ?? "TEST GAME", 48); // overseas title
  writeAscii(data, 0x180, "GM 00000000-00", 14); // serial
  writeU32BE(data, 0x1a0, 0x000000); // ROM start
  writeU32BE(data, 0x1a4, size - 1); // ROM end (inclusive)
  writeAscii(data, 0x1f0, "U", 3); // region: USA
  if (opts.save) {
    writeAscii(data, 0x1b0, "RA", 2);
    data[0x1b2] = 0xb0; // SRAM, odd-byte mapped (8-bit)
    data[0x1b3] = 0x00;
    writeU32BE(data, 0x1b4, 0x200001);
    writeU32BE(data, 0x1b8, 0x203fff); // (end-start)/2+1 = 8192 = 8KB
  }
  // Checksum field is in $000-$1FF, excluded from the $200.. sum.
  const c = genesisChecksum(data);
  data[0x18e] = (c >> 8) & 0xff;
  data[0x18f] = c & 0xff;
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

describe("genesisChecksum", () => {
  it("is the uniform word sum over $200..end, self-consistent for a built ROM", () => {
    const { data, checksum } = buildRom(2 * MB);
    expect(genesisChecksum(data)).toBe(checksum);
    expect((data[0x18e] << 8) | data[0x18f]).toBe(checksum);
  });

  it("is checksum-neutral for 0x00 padding (the weak-oracle property)", () => {
    const { data, checksum } = buildRom(3 * MB);
    const over = fillOverdump(data, 4 * MB, 0x00);
    // 0x00-fill adds nothing to the word sum, so the over-dump's full-file sum
    // still equals the stored checksum — proving checksum can't be the
    // trim tie-breaker.
    expect(genesisChecksum(over)).toBe(checksum);
  });

  it("is checksum-neutral for 128KB-aligned 0xFF padding", () => {
    const { data, checksum } = buildRom(3 * MB);
    const over = fillOverdump(data, 4 * MB, 0xff);
    // A 1MB 0xFF pad is 0x80000 words; mod 0x10000 it contributes 0.
    expect(genesisChecksum(over)).toBe(checksum);
  });
});

describe("detectHeader", () => {
  it("parses the fixed-offset header of a valid ROM", () => {
    const { data, checksum } = buildRom(2 * MB);
    const h = detectHeader(data);
    expect(h).not.toBeNull();
    expect(h!.systemName).toBe("SEGA MEGA DRIVE");
    expect(h!.title).toBe("TEST GAME");
    expect(h!.region).toBe("U");
    expect(h!.romEnd).toBe(2 * MB - 1);
    expect(h!.checksum).toBe(checksum);
    expect(h!.bankSwitched).toBe(false);
  });

  it("prefers the overseas name ($150) for the name field", () => {
    const { data } = buildRom(1 * MB, {
      domestic: "DOMESTIC NAME",
      overseas: "OVERSEAS NAME",
    });
    expect(detectHeader(data)!.name).toBe("OVERSEAS NAME");
  });

  it("falls back to the domestic name ($120) when overseas is blank", () => {
    const { data } = buildRom(1 * MB, {
      domestic: "DOMESTIC NAME",
      overseas: "", // $150 all spaces
    });
    const h = detectHeader(data)!;
    expect(h.title).toBe(""); // overseas field genuinely blank
    expect(h.name).toBe("DOMESTIC NAME");
  });

  it("collapses internal space runs and trims the name", () => {
    const { data } = buildRom(1 * MB, { overseas: "  TEST   THE  GAME  " });
    expect(detectHeader(data)!.name).toBe("TEST THE GAME");
  });

  it("yields a blank name when both name fields are blank", () => {
    const { data } = buildRom(1 * MB, { domestic: "", overseas: "" });
    expect(detectHeader(data)!.name).toBe("");
  });

  it("decodes an odd-mapped SRAM backup block", () => {
    const { data } = buildRom(1 * MB, { save: true });
    const h = detectHeader(data);
    expect(h!.save).not.toBeNull();
    expect(h!.save!.type).toBe("SRAM (odd)");
    expect(h!.save!.size).toBe(8 * KB);
  });

  it("flags a SEGA SSF bank-switched cart", () => {
    const { data } = buildRom(2 * MB, { system: "SEGA SSF        " });
    expect(detectHeader(data)!.bankSwitched).toBe(true);
  });

  it("returns null for noise (no SEGA string)", () => {
    const noise = new Uint8Array(0x10000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37) & 0xff;
    expect(detectHeader(noise)).toBeNull();
  });
});

describe("trimGenesis", () => {
  it("trims a 3MB cart over-dumped to 4MB (mirror) down to exactly 3MB", () => {
    const { data } = buildRom(3 * MB);
    const over = mirrorOverdump(data, 4 * MB);
    const { data: trimmed } = trimGenesis(over);
    expect(trimmed.length).toBe(3 * MB);
    expect(bytesEqual(trimmed, data)).toBe(true);
  });

  it("trims a 3MB cart 0xFF-padded to 4MB down to 3MB via $1A4", () => {
    const { data } = buildRom(3 * MB);
    const over = fillOverdump(data, 4 * MB, 0xff);
    const { data: trimmed } = trimGenesis(over);
    expect(trimmed.length).toBe(3 * MB);
    expect(bytesEqual(trimmed, data)).toBe(true);
  });

  it("trims a non-pow2 1.25MB (10 Mbit) cart 0x00-padded to 2MB", () => {
    const { data } = buildRom(0x140000);
    const over = fillOverdump(data, 2 * MB, 0x00);
    expect(trimGenesis(over).data.length).toBe(0x140000);
  });

  it("leaves an already-correct ROM untouched", () => {
    const { data } = buildRom(2 * MB);
    expect(trimGenesis(data).data.length).toBe(2 * MB);
  });

  it("flags a possible incomplete bank-switched dump for an SSF cart", () => {
    const { data } = buildRom(0x400000, { system: "SEGA SSF        " });
    const over = fillOverdump(data, 8 * MB, 0xff);
    const { note } = trimGenesis(over);
    expect(note).toContain("incomplete bank-switched");
  });

  it("does NOT fold a mirror tail for an explicit-SSF cart (upper banks may hold data)", () => {
    // An SSF cart understates $1A4 (static window only); its upper banks can
    // carry real, un-mirrored data. Even when the over-dump's tail happens to
    // mirror lower content byte-for-byte, the explicit bankSwitched flag must
    // suppress the mirror-fold so no real bank is discarded.
    const { data } = buildRom(3 * MB, { system: "SEGA SSF        " });
    const over = mirrorOverdump(data, 4 * MB);
    const { data: out, note } = trimGenesis(over);
    // Full over-dump preserved (mirror NOT folded to the static 3MB window).
    expect(out.length).toBe(4 * MB);
    expect(bytesEqual(out, over)).toBe(true);
    // Still carries the incomplete-bank-switched warning.
    expect(note).toContain("incomplete bank-switched");
  });

  it("still trims a NON-SSF mirror over-dump normally (guard didn't break common path)", () => {
    // Regression guard for the !header.bankSwitched fold guard: a plain
    // "SEGA ..." cart with a mirrored upper half must still fold to real size.
    const { data } = buildRom(3 * MB, { system: "SEGA MEGA DRIVE " });
    const over = mirrorOverdump(data, 4 * MB);
    const { data: out } = trimGenesis(over);
    expect(out.length).toBe(3 * MB);
    expect(bytesEqual(out, data)).toBe(true);
  });

  it("only trims constant fill (never folds a mirror) when no header is present", () => {
    // No SEGA string: a small game mirrored across a larger mask must NOT be
    // folded down (No-Intro often keys the full mask size).
    const real = new Uint8Array(512 * KB);
    for (let i = 0; i < real.length; i++) real[i] = fillByte(i);
    const over = mirrorOverdump(real, 1 * MB);
    expect(trimGenesis(over).data.length).toBe(1 * MB); // unchanged, not folded

    // But a pure 0xFF-fill tail on a header-less file IS trimmed.
    const filled = fillOverdump(real, 1 * MB, 0xff);
    expect(trimGenesis(filled).data.length).toBe(512 * KB);
  });
});

describe("smd de-interleave", () => {
  it("detects and round-trips an interleaved .smd file to linear big-endian", () => {
    const { data } = buildRom(512 * KB);
    // Re-interleave into .smd: 512B header + per-16KB-block even/odd split.
    const blocks = data.length / 0x4000;
    const smd = new Uint8Array(512 + data.length);
    smd[8] = 0xaa;
    smd[9] = 0xbb;
    for (let blk = 0; blk < blocks; blk++) {
      const base = blk * 0x4000;
      for (let k = 0; k < 0x2000; k++) {
        smd[512 + base + k] = data[base + 2 * k + 1]; // odd half first
        smd[512 + base + 0x2000 + k] = data[base + 2 * k]; // even half second
      }
    }
    expect(isSmdInterleaved(smd)).toBe(true);
    expect(bytesEqual(deinterleaveSmd(smd), data)).toBe(true);
    // trimGenesis transparently de-interleaves, then the header parses.
    const { data: out, note } = trimGenesis(smd);
    expect(bytesEqual(out, data)).toBe(true);
    expect(note).toContain("de-interleaved");
  });

  it("does not mistake a linear .bin for .smd", () => {
    const { data } = buildRom(512 * KB);
    expect(isSmdInterleaved(data)).toBe(false);
  });
});
