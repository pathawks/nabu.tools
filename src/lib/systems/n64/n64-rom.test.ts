import { describe, it, expect } from "vitest";
import {
  detectByteOrder,
  detectHeader,
  normalizeByteOrder,
  trimN64,
} from "./n64-rom";

const MB = 1024 * 1024;

/** Deterministic, well-varied byte at index i. */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

/**
 * Build a synthetic canonical big-endian (.z64) ROM with a sane 64-byte
 * internal header at offset 0: magic 80 37 12 40, an internal name at 0x20,
 * a 4-char game code (media/cartID/region at 0x3B..0x3E), and a version byte.
 */
function buildRom(size: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  // PI config magic (big-endian)
  data[0] = 0x80;
  data[1] = 0x37;
  data[2] = 0x12;
  data[3] = 0x40;
  // boot address 0x80000400
  data[0x08] = 0x80;
  data[0x09] = 0x00;
  data[0x0a] = 0x04;
  data[0x0b] = 0x00;
  // internal name "TESTROM" padded with spaces
  const name = "TESTROM";
  for (let i = 0; i < 20; i++) {
    data[0x20 + i] = i < name.length ? name.charCodeAt(i) : 0x20;
  }
  // game code N X X E  (media / cartID hi / cartID lo / region)
  data[0x3b] = "N".charCodeAt(0);
  data[0x3c] = "X".charCodeAt(0);
  data[0x3d] = "X".charCodeAt(0);
  data[0x3e] = "E".charCodeAt(0);
  data[0x3f] = 0x00; // revision 0
  return data;
}

/** Reference v64 (16-bit byte-swapped) form of a big-endian buffer. */
function toV64(z64: Uint8Array): Uint8Array {
  const out = new Uint8Array(z64.length);
  for (let i = 0; i < z64.length; i += 2) {
    out[i] = z64[i + 1];
    out[i + 1] = z64[i];
  }
  return out;
}

/** Reference n64 (32-bit word-swapped) form of a big-endian buffer. */
function toN64(z64: Uint8Array): Uint8Array {
  const out = new Uint8Array(z64.length);
  for (let i = 0; i < z64.length; i += 4) {
    out[i] = z64[i + 3];
    out[i + 1] = z64[i + 2];
    out[i + 2] = z64[i + 1];
    out[i + 3] = z64[i];
  }
  return out;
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

describe("detectByteOrder", () => {
  it("identifies each of the three byte orders from the offset-0 magic", () => {
    const z64 = buildRom(2 * MB);
    expect(detectByteOrder(z64)).toBe("z64");
    expect(detectByteOrder(toV64(z64))).toBe("v64");
    expect(detectByteOrder(toN64(z64))).toBe("n64");
  });

  it("returns null when the magic matches none of the three orderings", () => {
    const noise = new Uint8Array(0x40);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37) & 0xff;
    expect(detectByteOrder(noise)).toBeNull();
  });
});

describe("normalizeByteOrder", () => {
  it("leaves a z64 image unchanged", () => {
    const z64 = buildRom(2 * MB);
    const norm = normalizeByteOrder(z64);
    expect(norm).not.toBeNull();
    expect(norm!.byteOrder).toBe("z64");
    expect(norm!.data).toBe(z64); // same reference, no copy
  });

  it("normalizes a v64 (byte-swapped) image back to the z64 bytes", () => {
    const z64 = buildRom(2 * MB);
    const norm = normalizeByteOrder(toV64(z64));
    expect(norm!.byteOrder).toBe("v64");
    expect(bytesEqual(norm!.data, z64)).toBe(true);
  });

  it("normalizes an n64 (word-swapped) image back to the z64 bytes", () => {
    const z64 = buildRom(2 * MB);
    const norm = normalizeByteOrder(toN64(z64));
    expect(norm!.byteOrder).toBe("n64");
    expect(bytesEqual(norm!.data, z64)).toBe(true);
  });

  it("returns null for an unrecognized magic", () => {
    const noise = new Uint8Array(0x40);
    expect(normalizeByteOrder(noise)).toBeNull();
  });
});

describe("detectHeader", () => {
  it("parses the header regardless of input byte order", () => {
    const z64 = buildRom(2 * MB);
    for (const buf of [z64, toV64(z64), toN64(z64)]) {
      const h = detectHeader(buf);
      expect(h).not.toBeNull();
      expect(h!.name).toBe("TESTROM");
      expect(h!.gameCode).toBe("NXXE");
      expect(h!.regionCode).toBe("E");
      expect(h!.bootAddress).toBe(0x80000400);
      expect(h!.version).toBe(0);
    }
  });

  it("reports the source byte order it detected", () => {
    const z64 = buildRom(2 * MB);
    expect(detectHeader(z64)!.byteOrder).toBe("z64");
    expect(detectHeader(toV64(z64))!.byteOrder).toBe("v64");
    expect(detectHeader(toN64(z64))!.byteOrder).toBe("n64");
  });

  it("returns null for noise", () => {
    const noise = new Uint8Array(0x40);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(detectHeader(noise)).toBeNull();
  });
});

describe("trimN64 byte-order normalization", () => {
  it("normalizes all three orders to identical z64 bytes (no trim needed)", () => {
    const z64 = buildRom(2 * MB);
    const fromZ = trimN64(z64).data;
    const fromV = trimN64(toV64(z64)).data;
    const fromN = trimN64(toN64(z64)).data;
    expect(bytesEqual(fromZ, z64)).toBe(true);
    expect(bytesEqual(fromV, z64)).toBe(true);
    expect(bytesEqual(fromN, z64)).toBe(true);
  });

  it("notes the swap when input was not z64", () => {
    const z64 = buildRom(2 * MB);
    expect(trimN64(z64).note).toBeUndefined();
    expect(trimN64(toV64(z64)).note).toMatch(/v64/);
    expect(trimN64(toN64(z64)).note).toMatch(/n64/);
  });
});

describe("trimN64 over-dump trimming", () => {
  it("trims a 2MB cart 0xFF-padded to 4MB down to 2MB", () => {
    const z64 = buildRom(2 * MB);
    const over = fillOverdump(z64, 4 * MB, 0xff);
    const { data } = trimN64(over);
    expect(data.length).toBe(2 * MB);
    expect(bytesEqual(data, z64)).toBe(true);
  });

  it("trims a 2MB cart 0x00-padded to 4MB down to 2MB", () => {
    const z64 = buildRom(2 * MB);
    const over = fillOverdump(z64, 4 * MB, 0x00);
    expect(trimN64(over).data.length).toBe(2 * MB);
  });

  it("does NOT trim an exact-halving 4MB-in-8MB clean mirror (fail-safe)", () => {
    // tail [4:8]MB === [0:4]MB is a clean two-fold repetition, indistinguishable
    // from a legitimate identical-halves ROM without a DAT probe; the heuristic
    // must keep all 8MB rather than risk silently halving a real cart.
    const z64 = buildRom(4 * MB);
    const over = mirrorOverdump(z64, 8 * MB); // tail == [0:4MB]
    expect(trimN64(over).data.length).toBe(8 * MB);
  });

  it("trims the non-divisor 6MB-in-8MB partial-tail-mirror case to 6MB", () => {
    // 6 MB does not divide 8 MB: the trailing 2 MB mirrors [4:6]MB, which a
    // whole-dump clean-repeat test would miss but the preceding-block mirror
    // test catches.
    const z64 = buildRom(6 * MB);
    const over = mirrorOverdump(z64, 8 * MB);
    const { data } = trimN64(over);
    expect(data.length).toBe(6 * MB);
    expect(bytesEqual(data, z64)).toBe(true);
  });

  it("trims the documented 12MB-in-16MB partial over-dump to 12MB", () => {
    const z64 = buildRom(12 * MB);
    const over = fillOverdump(z64, 16 * MB, 0x00);
    expect(trimN64(over).data.length).toBe(12 * MB);
  });

  it("trims a byte-swapped over-dump after normalizing first", () => {
    const z64 = buildRom(4 * MB);
    const over = fillOverdump(z64, 8 * MB, 0xff);
    const { data } = trimN64(toV64(over));
    expect(data.length).toBe(4 * MB);
    expect(bytesEqual(data, z64)).toBe(true);
  });

  it("leaves an already-correct ROM untouched", () => {
    const z64 = buildRom(4 * MB);
    expect(trimN64(z64).data.length).toBe(4 * MB);
  });

  it("does not collapse a legitimate identical-halves ROM", () => {
    // Two byte-identical 1MB halves form a clean two-fold repetition, which is
    // NOT by itself proof of an over-dump (verdict CASE C). The tail [1:2]MB
    // equals the preceding block [0:1]MB, but because the tail length equals
    // the kept length (exact halving) the heuristic refuses to trim — only the
    // authoritative DAT hash probe may confirm that case. Keep all 2MB.
    const half = buildRom(1 * MB);
    const whole = new Uint8Array(2 * MB);
    whole.set(half, 0);
    whole.set(half, 1 * MB);
    expect(trimN64(whole).data.length).toBe(2 * MB);
  });

  it("does not trim when the magic is unrecognized", () => {
    const over = new Uint8Array(4 * MB);
    for (let i = 0; i < over.length; i++) over[i] = (i * 91) & 0xff;
    expect(trimN64(over).data.length).toBe(4 * MB);
  });
});
