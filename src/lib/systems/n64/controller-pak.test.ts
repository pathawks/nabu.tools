import { describe, it, expect } from "vitest";
import {
  CONTROLLER_PAK_SIZE,
  decodeNoteName,
  parseControllerPak,
} from "./controller-pak";

// Encode a name into the N64 menu font (inverse of the parser's table).
function encodeName(s: string): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < s.length && i < 16; i++) {
    const c = s[i];
    if (c === " ") out[i] = 0x0f;
    else if (c >= "0" && c <= "9") out[i] = 0x10 + (c.charCodeAt(0) - 48);
    else if (c >= "A" && c <= "Z") out[i] = 0x1a + (c.charCodeAt(0) - 65);
    else if (c === "-") out[i] = 0x3b;
  }
  return out;
}

function be16set(d: Uint8Array, off: number, v: number) {
  d[off] = (v >> 8) & 0xff;
  d[off + 1] = v & 0xff;
}

/** A minimal valid Controller Pak: one ID block + one 3-page note. */
function buildPak(): Uint8Array {
  const d = new Uint8Array(CONTROLLER_PAK_SIZE);

  // ID block @ 0x20: arbitrary data words, then checksum + complement.
  be16set(d, 0x20, 0x1234);
  be16set(d, 0x28, 0x00ab);
  let sum = 0;
  for (let i = 0; i < 28; i += 2)
    sum = (sum + ((d[0x20 + i] << 8) | d[0x20 + i + 1])) & 0xffff;
  be16set(d, 0x3c, sum);
  be16set(d, 0x3e, (0xfff2 - sum) & 0xffff);

  // Inode: note chain 5 → 6 → 7 (last); pages 8-127 free.
  const INODE = 0x100;
  be16set(d, INODE + 5 * 2, 6);
  be16set(d, INODE + 6 * 2, 7);
  be16set(d, INODE + 7 * 2, 0x01); // last page
  for (let p = 8; p < 128; p++) be16set(d, INODE + p * 2, 0x03); // free

  // Note-table entry 0: code (ASCII) + start page + font-encoded name.
  const NOTE = 0x300;
  d.set(new TextEncoder().encode("NXXE01"), NOTE);
  d[NOTE + 0x07] = 5;
  d.set(encodeName("TEST SAVE"), NOTE + 0x10);

  return d;
}

describe("parseControllerPak", () => {
  it("parses a valid pak: ID checks out, note + page chain decoded", () => {
    const pak = parseControllerPak(buildPak())!;
    expect(pak.idValid).toBe(true);
    expect(pak.notes).toEqual([
      { code: "NXXE01", name: "TEST SAVE", startPage: 5, pages: 3 },
    ]);
    expect(pak.pagesUsed).toBe(3);
    expect(pak.pagesFree).toBe(120); // 123 data pages − 3 used
    expect(pak.totalDataPages).toBe(123);
  });

  it("flags an invalid/unformatted pak and lists no notes", () => {
    const noise = new Uint8Array(CONTROLLER_PAK_SIZE).fill(0xa5);
    const pak = parseControllerPak(noise)!;
    expect(pak.idValid).toBe(false);
    expect(pak.notes).toEqual([]);
  });

  it("returns null for a wrong-size image", () => {
    expect(parseControllerPak(new Uint8Array(1024))).toBeNull();
  });
});

describe("decodeNoteName", () => {
  it("decodes the N64 menu font and trims trailing space", () => {
    expect(decodeNoteName(encodeName("MY GAME"))).toBe("MY GAME");
  });

  it("stops at the NUL terminator", () => {
    expect(decodeNoteName(Uint8Array.from([0x1a, 0x00, 0x1b]))).toBe("A");
  });
});
