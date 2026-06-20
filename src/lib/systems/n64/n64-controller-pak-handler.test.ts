import { describe, it, expect } from "vitest";
import { N64ControllerPakHandler } from "./n64-controller-pak-handler";
import { CONTROLLER_PAK_SIZE } from "./controller-pak";

function be16set(d: Uint8Array, off: number, v: number) {
  d[off] = (v >> 8) & 0xff;
  d[off + 1] = v & 0xff;
}

/** A minimal valid Controller Pak with one 2-page note "TSTG01 / MY GAME". */
function buildPak(): Uint8Array {
  const d = new Uint8Array(CONTROLLER_PAK_SIZE);

  // ID block @ 0x20 with a valid checksum + complement.
  be16set(d, 0x20, 0x1234);
  let sum = 0;
  for (let i = 0; i < 28; i += 2)
    sum = (sum + ((d[0x20 + i] << 8) | d[0x20 + i + 1])) & 0xffff;
  be16set(d, 0x3c, sum);
  be16set(d, 0x3e, (0xfff2 - sum) & 0xffff);

  // Inode: chain 5 → 6 (last); pages 7-127 free.
  const INODE = 0x100;
  be16set(d, INODE + 5 * 2, 6);
  be16set(d, INODE + 6 * 2, 0x01);
  for (let p = 7; p < 128; p++) be16set(d, INODE + p * 2, 0x03);

  // Note entry 0: code + start page + font-encoded "MY GAME".
  const NOTE = 0x300;
  d.set(new TextEncoder().encode("TSTG01"), NOTE);
  d[NOTE + 0x07] = 5;
  // M Y <sp> G A M E in the N64 menu font.
  const name = [0x26, 0x32, 0x0f, 0x20, 0x1a, 0x26, 0x1e];
  d.set(Uint8Array.from(name), NOTE + 0x10);

  return d;
}

describe("N64ControllerPakHandler.summarizeDump", () => {
  const handler = new N64ControllerPakHandler();

  it("lists notes and reports a clean pak as valid", () => {
    const summary = handler.summarizeDump(buildPak())!;
    expect(summary.title).toBe("Controller Pak contents");
    expect(summary.integrity).toEqual({ ok: true });
    expect(summary.rows).toEqual([["MY GAME", "TSTG01", "2"]]);
    expect(summary.footer).toContain("1 note");
    expect(summary.footer).toContain("2/123 pages used");
  });

  it("flags a corrupt/unformatted pak and lists no notes", () => {
    const noise = new Uint8Array(CONTROLLER_PAK_SIZE).fill(0xa5);
    const summary = handler.summarizeDump(noise)!;
    expect(summary.integrity?.ok).toBe(false);
    expect(summary.integrity?.message).toMatch(/corrupt or unformatted/i);
    expect(summary.rows).toEqual([]);
    expect(summary.footer).toBe("Not a valid Controller Pak");
  });

  it("returns null for a wrong-size image", () => {
    expect(handler.summarizeDump(new Uint8Array(100))).toBeNull();
  });
});
