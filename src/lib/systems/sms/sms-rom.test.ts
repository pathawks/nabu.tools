import { describe, it, expect } from "vitest";
import {
  detectHeader,
  detectAltHeader,
  smsChecksum,
  systemFromRegion,
  trimSms,
} from "./sms-rom";

const KB = 1024;

/** Deterministic, well-varied byte at index i (head differs from later blocks). */
const fillByte = (i: number) => (i ^ (i >>> 7) ^ (i >>> 13) ^ 0x5a) & 0xff;

const TMR = [0x54, 0x4d, 0x52, 0x20, 0x53, 0x45, 0x47, 0x41];

/**
 * Build a synthetic SMS ROM with a self-consistent "TMR SEGA" header at $7FF0.
 * `sizeCode` names the checksummed range; `region` sets the high nibble of
 * $7FFF. The stored checksum is set to the computed value (the standard scheme
 * stores it directly — no complement trick).
 */
function buildRom(
  size: number,
  sizeCode: number,
  region: number,
): { data: Uint8Array; checksum: number } {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = fillByte(i);
  const b = 0x7ff0;
  for (let i = 0; i < TMR.length; i++) data[b + i] = TMR[i];
  data[b + 8] = 0x00; // reserved
  data[b + 9] = 0x00;
  data[b + 0x0e] = 0x01; // version 1
  data[b + 0x0f] = ((region & 0x0f) << 4) | (sizeCode & 0x0f);
  // placeholder checksum so smsChecksum sums real data, not the stored word
  data[b + 0x0a] = 0x00;
  data[b + 0x0b] = 0x00;
  const c = smsChecksum(data, sizeCode);
  data[b + 0x0a] = c & 0xff;
  data[b + 0x0b] = (c >> 8) & 0xff;
  return { data, checksum: c };
}

/**
 * Over-dump where the tail [real:total] mirrors the equal-length block ending
 * at `real` — the TAIL-BLOCK-MIRROR shape (not whole-buffer periodicity).
 */
function tailMirrorOverdump(real: Uint8Array, total: number): Uint8Array {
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

describe("smsChecksum", () => {
  it("is self-consistent for a built 32 KB ROM (range cap)", () => {
    const { data, checksum } = buildRom(32 * KB, 0xc, 0x4);
    expect(smsChecksum(data, 0xc)).toBe(checksum);
  });

  it("sums low+high halves for a 64 KB ROM, skipping the header gap", () => {
    const { data, checksum } = buildRom(64 * KB, 0xe, 0x4);
    expect(smsChecksum(data, 0xe)).toBe(checksum);
  });
});

describe("detectHeader", () => {
  it("finds the TMR SEGA header and decodes region/size", () => {
    const { data, checksum } = buildRom(32 * KB, 0xc, 0x4);
    const h = detectHeader(data);
    expect(h).not.toBeNull();
    expect(h!.offset).toBe(0x7ff0);
    expect(h!.region).toBe(0x4);
    expect(h!.sizeCode).toBe(0xc);
    expect(h!.checksum).toBe(checksum);
  });

  it("returns null when the magic is absent", () => {
    const noise = new Uint8Array(32 * KB);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37) & 0xff;
    expect(detectHeader(noise)).toBeNull();
  });
});

describe("systemFromRegion", () => {
  it("maps SMS region nibbles to sms", () => {
    expect(systemFromRegion(0x3)).toBe("sms");
    expect(systemFromRegion(0x4)).toBe("sms");
  });

  it("maps GG region nibbles to gg", () => {
    expect(systemFromRegion(0x5)).toBe("gg");
    expect(systemFromRegion(0x6)).toBe("gg");
    expect(systemFromRegion(0x7)).toBe("gg");
  });

  it("returns null for unknown nibbles", () => {
    expect(systemFromRegion(0x0)).toBeNull();
    expect(systemFromRegion(0xf)).toBeNull();
  });
});

describe("detectAltHeader", () => {
  it("detects a header whose checksum and inverse cancel", () => {
    const data = new Uint8Array(64 * KB);
    const b = 0x7fe0;
    data[b + 0] = 16; // NumPages
    const checksum = 0x1234;
    const inverse = (0x10000 - checksum) & 0xffff;
    data[b + 6] = checksum & 0xff;
    data[b + 7] = (checksum >> 8) & 0xff;
    data[b + 8] = inverse & 0xff;
    data[b + 9] = (inverse >> 8) & 0xff;
    const h = detectAltHeader(data);
    expect(h).not.toBeNull();
    expect(h!.numPages).toBe(16);
    expect(h!.checksum).toBe(checksum);
  });

  it("rejects when checksum + inverse do not cancel", () => {
    const data = new Uint8Array(64 * KB);
    const b = 0x7fe0;
    data[b + 0] = 16;
    data[b + 6] = 0x34;
    data[b + 7] = 0x12;
    data[b + 8] = 0x00; // wrong inverse
    data[b + 9] = 0x00;
    expect(detectAltHeader(data)).toBeNull();
  });
});

describe("trimSms", () => {
  it("trims a 32 KB cart tail-mirrored to 64 KB down to exactly 32 KB", () => {
    const { data } = buildRom(32 * KB, 0xc, 0x4);
    const over = tailMirrorOverdump(data, 64 * KB);
    const { data: trimmed } = trimSms(over);
    expect(trimmed.length).toBe(32 * KB);
    expect(bytesEqual(trimmed, data)).toBe(true);
  });

  it("trims a 48 KB cart tail-mirrored to 64 KB down to 48 KB (non-power-of-two)", () => {
    const { data } = buildRom(48 * KB, 0xd, 0x4);
    // tail [48K:64K] mirrors [32K:48K] — the block immediately before L.
    const over = tailMirrorOverdump(data, 64 * KB);
    expect(trimSms(over).data.length).toBe(48 * KB);
  });

  it("trims a 32 KB cart 0xFF-padded to 64 KB down to 32 KB", () => {
    const { data } = buildRom(32 * KB, 0xc, 0x4);
    const over = fillOverdump(data, 64 * KB, 0xff);
    expect(trimSms(over).data.length).toBe(32 * KB);
  });

  it("trims a 32 KB cart 0x00-padded to 64 KB down to 32 KB", () => {
    const { data } = buildRom(32 * KB, 0xc, 0x4);
    const over = fillOverdump(data, 64 * KB, 0x00);
    expect(trimSms(over).data.length).toBe(32 * KB);
  });

  it("leaves an already-correct ROM untouched", () => {
    const { data } = buildRom(32 * KB, 0xc, 0x4);
    expect(trimSms(data).data.length).toBe(32 * KB);
  });

  it("does not trim a dump with no mirror or fill tail", () => {
    const over = new Uint8Array(64 * KB);
    for (let i = 0; i < over.length; i++) over[i] = (i * 91) & 0xff;
    expect(trimSms(over).data.length).toBe(64 * KB);
  });
});
