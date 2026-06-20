import { describe, it, expect } from "vitest";
import { parseVirtualBoyRom, vboyRegionName } from "./vboy-rom";
import { VirtualBoySystemHandler } from "./vboy-system-handler";

const HEADER_FROM_END = 0x220;

// Encode an ASCII string into a Shift-JIS-compatible byte run (pure ASCII is
// identical under Shift-JIS).
function ascii(s: string): number[] {
  return Array.from(s, (c) => c.charCodeAt(0));
}

interface FixtureOpts {
  size?: number;
  title?: number[]; // raw title bytes (<= 20)
  maker?: string; // 2 chars
  gameCode?: string; // 4 chars
  version?: number;
  reserved?: number[]; // 5 reserved bytes; defaults to zeros
}

/** Build a power-of-two ROM with a valid header at size − 0x220. */
function buildRom(opts: FixtureOpts = {}): Uint8Array {
  const size = opts.size ?? 0x100000; // 1 MB
  const rom = new Uint8Array(size).fill(0xaa); // fill body with non-header noise
  const base = size - HEADER_FROM_END;

  // Title (+0x00, 20 bytes), space-padded.
  const titleBytes = opts.title ?? ascii("TEST TITLE");
  for (let i = 0; i < 20; i++) rom[base + i] = titleBytes[i] ?? 0x20;

  // Reserved (+0x14, 5 bytes).
  const reserved = opts.reserved ?? [0, 0, 0, 0, 0];
  for (let i = 0; i < 5; i++) rom[base + 0x14 + i] = reserved[i];

  // Maker code (+0x19, 2 bytes).
  const maker = ascii((opts.maker ?? "01").padEnd(2, "0"));
  rom[base + 0x19] = maker[0];
  rom[base + 0x1a] = maker[1];

  // Game code (+0x1B, 4 bytes).
  const gc = ascii((opts.gameCode ?? "ZZZE").padEnd(4, "A"));
  for (let i = 0; i < 4; i++) rom[base + 0x1b + i] = gc[i];

  // Version (+0x1F).
  rom[base + 0x1f] = opts.version ?? 1;

  return rom;
}

describe("parseVirtualBoyRom", () => {
  it("parses a valid header at file_size − 0x220", () => {
    const header = parseVirtualBoyRom(buildRom())!;
    expect(header).toMatchObject({
      title: "TEST TITLE",
      gameCode: "ZZZE",
      regionCode: "E",
      region: "USA",
      makerCode: "01",
      version: 1,
    });
  });

  it("decodes a Shift-JIS multibyte title and trims padding", () => {
    // "ゲーム VB" in Shift-JIS: ゲ=0x83 0x51, ー=0x81 0x5b, ム=0x83 0x80,
    // then an ASCII " VB" (the title gate requires a printable ASCII char).
    const sjisTitle = [0x83, 0x51, 0x81, 0x5b, 0x83, 0x80, 0x20, 0x56, 0x42];
    const header = parseVirtualBoyRom(
      buildRom({ title: sjisTitle, gameCode: "ZZZJ" }),
    )!;
    expect(header.title).toBe("ゲーム VB");
    expect(header.regionCode).toBe("J");
    expect(header.region).toBe("Japan");
  });

  it("extracts the raw maker code from the header", () => {
    expect(parseVirtualBoyRom(buildRom({ maker: "AF" }))!.makerCode).toBe("AF");
    expect(parseVirtualBoyRom(buildRom({ maker: "ZZ" }))!.makerCode).toBe("ZZ");
  });

  it("accepts the min and max power-of-two sizes", () => {
    expect(parseVirtualBoyRom(buildRom({ size: 0x20000 }))).not.toBeNull();
    expect(parseVirtualBoyRom(buildRom({ size: 0x200000 }))).not.toBeNull();
  });

  it("rejects a non-power-of-two size", () => {
    expect(parseVirtualBoyRom(buildRom({ size: 0x180000 }))).toBeNull();
  });

  it("rejects sizes outside the 128 KB – 2 MB range", () => {
    expect(parseVirtualBoyRom(buildRom({ size: 0x10000 }))).toBeNull();
    expect(parseVirtualBoyRom(buildRom({ size: 0x400000 }))).toBeNull();
  });

  it("rejects a non-zero reserved field", () => {
    expect(
      parseVirtualBoyRom(buildRom({ reserved: [0, 0, 1, 0, 0] })),
    ).toBeNull();
  });

  it("rejects an invalid (lowercase) maker code", () => {
    expect(parseVirtualBoyRom(buildRom({ maker: "a1" }))).toBeNull();
  });

  it("rejects an invalid game code", () => {
    expect(parseVirtualBoyRom(buildRom({ gameCode: "vv-E" }))).toBeNull();
  });

  it("returns null for an all-zero (blank) image", () => {
    expect(parseVirtualBoyRom(new Uint8Array(0x100000))).toBeNull();
  });

  it("rejects a title with no printable ASCII / space (control bytes only)", () => {
    expect(
      parseVirtualBoyRom(buildRom({ title: [0x01, 0x02, 0x03] })),
    ).toBeNull();
  });

  it("returns null for noise — no valid header at the tail offset", () => {
    const noise = new Uint8Array(0x100000).fill(0xa5);
    expect(parseVirtualBoyRom(noise)).toBeNull();
  });
});

describe("vboy lookups", () => {
  it("maps region letters to names", () => {
    expect(vboyRegionName("E")).toBe("USA");
    expect(vboyRegionName("P")).toBe("Europe");
    expect(vboyRegionName("Z")).toBe("Unknown");
  });
});

describe("VirtualBoySystemHandler", () => {
  const handler = new VirtualBoySystemHandler();

  it("exposes the expected identity", () => {
    expect(handler.systemId).toBe("vboy");
    expect(handler.displayName).toBe("Virtual Boy");
    expect(handler.fileExtension).toBe(".vb");
  });

  it("headerTitle returns the parsed title, undefined on noise", () => {
    expect(handler.headerTitle(buildRom())).toBe("TEST TITLE");
    expect(
      handler.headerTitle(new Uint8Array(0x100000).fill(0xa5)),
    ).toBeUndefined();
  });

  it("buildOutputFile names the dump and carries header meta", () => {
    const out = handler.buildOutputFile(buildRom(), {
      systemId: "vboy",
      params: {},
    });
    expect(out.filename).toBe("dump.vb");
    expect(out.mimeType).toBe("application/octet-stream");
    expect(out.meta).toMatchObject({
      Format: "Virtual Boy",
      "Game Code": "ZZZE",
      Region: "USA",
      Maker: "01",
      Version: "1",
    });
  });

  it("summarizeDump returns a header table with structural integrity", () => {
    const summary = handler.summarizeDump(buildRom())!;
    expect(summary.title).toBe("Virtual Boy header");
    expect(summary.columns).toEqual(["Field", "Value"]);
    expect(summary.monoColumns).toEqual([1]);
    expect(summary.rows).toContainEqual(["Title", "TEST TITLE"]);
    expect(summary.rows).toContainEqual(["Game code", "ZZZE"]);
    expect(summary.rows).toContainEqual(["Region", "USA"]);
    expect(summary.rows).toContainEqual(["Maker", "01"]);
    expect(summary.integrity?.ok).toBe(true);
  });

  it("summarizeDump returns null over noise", () => {
    expect(
      handler.summarizeDump(new Uint8Array(0x100000).fill(0xa5)),
    ).toBeNull();
  });

  it("verify reports not-checked when no DB is loaded", () => {
    const result = handler.verify({ crc32: 0, sha1: "", size: 0x100000 }, null);
    expect(result).toEqual({ matched: false, confidence: "none" });
  });
});
