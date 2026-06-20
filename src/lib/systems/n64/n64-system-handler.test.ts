import { describe, it, expect } from "vitest";
import { N64SystemHandler } from "./n64-system-handler";

const handler = new N64SystemHandler();

/**
 * Build a synthetic canonical big-endian (.z64) ROM with a sane 64-byte
 * internal header: magic 80 37 12 40 and a 20-byte internal name at 0x20,
 * padded with the given pad byte (space by default).
 */
function buildRom(name: string, pad = 0x20): Uint8Array {
  const data = new Uint8Array(0x40);
  data[0] = 0x80;
  data[1] = 0x37;
  data[2] = 0x12;
  data[3] = 0x40;
  for (let i = 0; i < 20; i++) {
    data[0x20 + i] = i < name.length ? name.charCodeAt(i) : pad;
  }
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

describe("N64SystemHandler.headerTitle", () => {
  it("returns the internal name from a canonical z64 image", () => {
    expect(handler.headerTitle(buildRom("TESTROM"))).toBe("TESTROM");
  });

  it("yields the same title for a byte-swapped (.v64) input", () => {
    const z64 = buildRom("TESTROM");
    expect(handler.headerTitle(toV64(z64))).toBe("TESTROM");
  });

  it("yields the same title for a word-swapped (.n64) input", () => {
    const z64 = buildRom("TESTROM");
    expect(handler.headerTitle(toN64(z64))).toBe("TESTROM");
  });

  it("trims trailing spaces and zero padding from the name", () => {
    expect(handler.headerTitle(buildRom("TEST ROM NAME"))).toBe(
      "TEST ROM NAME",
    );
    expect(handler.headerTitle(buildRom("TESTGAME", 0x00))).toBe("TESTGAME");
  });

  it("returns undefined when the magic is unrecognized (no header)", () => {
    const noise = new Uint8Array(0x40);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 91) & 0xff;
    expect(handler.headerTitle(noise)).toBeUndefined();
  });

  it("returns undefined when the buffer is too short for a header", () => {
    const short = new Uint8Array([0x80, 0x37, 0x12, 0x40]);
    expect(handler.headerTitle(short)).toBeUndefined();
  });

  it("returns undefined when the name field is entirely blank", () => {
    // Valid magic, but the 20-byte name is all spaces -> blank title.
    expect(handler.headerTitle(buildRom(""))).toBeUndefined();
  });

  it("returns undefined when the name is all non-printable bytes", () => {
    const data = buildRom("X");
    for (let i = 0; i < 20; i++) data[0x20 + i] = 0x01; // control bytes
    expect(handler.headerTitle(data)).toBeUndefined();
  });
});
