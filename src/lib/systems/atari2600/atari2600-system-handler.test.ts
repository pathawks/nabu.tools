import { describe, it, expect } from "vitest";
import { parseAtari2600, formatRomSize } from "./atari2600-header";
import { Atari2600SystemHandler } from "./atari2600-system-handler";

// Build a synthetic 2600 image that satisfies all three heuristics:
//   - valid bank size
//   - reset vector ($FFFC mirror at end-4/-3) points into ROM space (A12 set)
//   - at least 3 distinct TIA timing-register writes (STA/STX/STY zp)
function buildImage(size: number): Uint8Array {
  const d = new Uint8Array(size);

  // STA $00 (VSYNC), STX $02 (WSYNC), STY $2A (HMOVE) near the start — three
  // distinct TIA registers via three distinct store opcodes.
  d[0] = 0x85; // STA zp
  d[1] = 0x00; // VSYNC
  d[2] = 0x86; // STX zp
  d[3] = 0x02; // WSYNC
  d[4] = 0x84; // STY zp
  d[5] = 0x2a; // HMOVE

  // Reset vector at the image end: $F000 (A12 set → cartridge ROM space).
  d[size - 4] = 0x00; // lo
  d[size - 3] = 0xf0; // hi
  // NMI/IRQ vector too, for realism (unused by the heuristic).
  d[size - 2] = 0x00;
  d[size - 1] = 0xf0;
  return d;
}

describe("parseAtari2600", () => {
  it("identifies a valid 4 KiB image and reports the heuristic fields", () => {
    const info = parseAtari2600(buildImage(0x1000))!;
    expect(info).not.toBeNull();
    expect(info.size).toBe(0x1000);
    expect(info.scheme).toBe("4K");
    expect(info.resetVectorValid).toBe(true);
    expect(info.tiaPatternCount).toBe(3);
  });

  it("classifies a 2 KiB image as unbanked", () => {
    expect(parseAtari2600(buildImage(0x800))!.scheme).toBe("2K");
  });

  it("classifies a larger image as bank-switched", () => {
    const info = parseAtari2600(buildImage(0x4000))!; // 16 KiB
    expect(info.scheme).toBe("bankswitched");
    expect(info.size).toBe(0x4000);
  });

  it("counts all four TIA registers when present", () => {
    const d = buildImage(0x1000);
    // Add STA $01 (VBLANK) — the fourth timing register.
    d[6] = 0x85;
    d[7] = 0x01;
    expect(parseAtari2600(d)!.tiaPatternCount).toBe(4);
  });

  it("accepts a reset vector at a bank boundary, not just the end", () => {
    // 8 KiB image whose tail reset vector is OUTSIDE ROM space, but bank 0's
    // boundary ($1000) carries a valid one.
    const d = buildImage(0x2000);
    d[0x1000 - 4] = 0x00; // first-bank reset vector lo
    d[0x1000 - 3] = 0xf0; // hi → A12 set
    d[d.length - 4] = 0xff; // tail vector → $00FF, A12 clear
    d[d.length - 3] = 0x00;
    expect(parseAtari2600(d)!.resetVectorValid).toBe(true);
  });

  it("rejects a reset vector outside cartridge ROM space", () => {
    const d = buildImage(0x1000);
    d[d.length - 4] = 0x34; // $0234 → A12 clear
    d[d.length - 3] = 0x02;
    expect(parseAtari2600(d)).toBeNull();
  });

  it("rejects an image with too few TIA writes", () => {
    const d = buildImage(0x1000);
    // Wipe two of the three TIA stores, leaving only one register.
    d[2] = 0x00;
    d[3] = 0x00;
    d[4] = 0x00;
    d[5] = 0x00;
    expect(parseAtari2600(d)).toBeNull();
  });

  it("rejects an invalid (non-bank) size", () => {
    expect(parseAtari2600(buildImage(0x1234))).toBeNull(); // not 2K, not 4K-mult
  });

  it("rejects an undersized image", () => {
    expect(parseAtari2600(new Uint8Array(0x400))).toBeNull(); // 1 KiB
  });

  it("rejects pure noise as not a 2600 image", () => {
    const noise = new Uint8Array(0x1000).fill(0xa5);
    expect(parseAtari2600(noise)).toBeNull();
  });

  it("rejects an all-zero image (no reset vector, no TIA writes)", () => {
    expect(parseAtari2600(new Uint8Array(0x1000))).toBeNull();
  });
});

describe("formatRomSize", () => {
  it("formats KiB sizes", () => {
    expect(formatRomSize(0x800)).toBe("2 KiB");
    expect(formatRomSize(0x4000)).toBe("16 KiB");
  });
});

describe("Atari2600SystemHandler", () => {
  const handler = new Atari2600SystemHandler();

  it("exposes the expected identity", () => {
    expect(handler.systemId).toBe("atari2600");
    expect(handler.displayName).toBe("Atari 2600");
    expect(handler.fileExtension).toBe(".a26");
  });

  it("has no config fields and always validates", () => {
    expect(handler.getConfigFields({})).toEqual([]);
    expect(handler.validate({})).toEqual({ valid: true });
  });

  it("builds a read config for atari2600", () => {
    expect(handler.buildReadConfig({})).toEqual({
      systemId: "atari2600",
      params: {},
    });
  });

  it("builds an output file with size/layout meta", () => {
    const out = handler.buildOutputFile(buildImage(0x1000), {
      systemId: "atari2600",
      params: {},
    });
    expect(out.filename).toBe("dump.a26");
    expect(out.mimeType).toBe("application/octet-stream");
    expect(out.meta?.Format).toBe("Atari 2600");
    expect(out.meta?.Size).toBe("4 KiB");
    expect(out.meta?.Layout).toBe("4 KiB (unbanked)");
  });

  it("computes crc32/sha1/sha256/size", async () => {
    const hashes = await handler.computeHashes(buildImage(0x800));
    expect(hashes.size).toBe(0x800);
    expect(hashes.sha1).toMatch(/^[0-9a-f]{40}$/);
    expect(hashes.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof hashes.crc32).toBe("number");
  });

  it("verify returns 'none' when no DB is present", () => {
    const result = handler.verify({ crc32: 0, sha1: "x", size: 0x800 }, null);
    expect(result).toEqual({ matched: false, confidence: "none" });
  });

  it("verify returns an exact match from the DB", () => {
    const entry = { name: "Some Cart", status: "verified" as const };
    const db = {
      systemId: "atari2600",
      source: "test",
      entryCount: 1,
      lookup: () => entry,
    };
    const result = handler.verify({ crc32: 0, sha1: "x", size: 0x800 }, db);
    expect(result).toEqual({ matched: true, entry, confidence: "exact" });
  });

  it("summarizeDump returns the heuristic table with a passing integrity note", () => {
    const summary = handler.summarizeDump(buildImage(0x1000))!;
    expect(summary).not.toBeNull();
    expect(summary.title).toBe("Atari 2600 image");
    expect(summary.columns).toEqual(["Field", "Value"]);
    expect(summary.monoColumns).toEqual([1]);
    expect(summary.rows).toEqual([
      ["ROM size", "4 KiB"],
      ["Layout", "4 KiB (unbanked)"],
      ["Reset vector", "Points into ROM"],
      ["TIA writes", "3 of 4 timing registers"],
    ]);
    expect(summary.integrity?.ok).toBe(true);
    expect(summary.integrity?.message).toMatch(/heuristic/i);
  });

  it("summarizeDump returns null for noise (no fabricated verdict)", () => {
    expect(handler.summarizeDump(new Uint8Array(0x1000).fill(0xa5))).toBeNull();
  });
});
