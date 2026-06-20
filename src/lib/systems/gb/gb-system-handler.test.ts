import { describe, it, expect } from "vitest";
import { GBSystemHandler } from "./gb-system-handler";

/** Build a 0x150-byte GB header with a valid checksum and the given title. */
function buildGBRom(title: string): Uint8Array {
  const buf = new Uint8Array(0x150);
  for (let i = 0; i < title.length && i < 16; i++) {
    buf[0x134 + i] = title.charCodeAt(i);
  }
  buf[0x147] = 0x1b; // MBC5+RAM+BATTERY
  buf[0x148] = 0x00; // 32 KB
  buf[0x149] = 0x03; // 32 KB
  let checksum = 0;
  for (let i = 0x134; i <= 0x14c; i++) checksum = (checksum - buf[i] - 1) & 0xff;
  buf[0x14d] = checksum;
  return buf;
}

/**
 * Build a fully self-consistent 0x150-byte GB header: valid header checksum AND
 * valid 16-bit global checksum (sum of all bytes except the two stored ones),
 * computed the same way the parser does so integrity.ok must be true.
 */
function buildSummarizableRom(
  overrides: {
    title?: string;
    cartType?: number;
    region?: number;
    version?: number;
    sgb?: boolean;
    cgbFlag?: number;
  } = {},
): Uint8Array {
  const buf = new Uint8Array(0x150);
  const title = overrides.title ?? "TESTGAME";
  for (let i = 0; i < title.length && i < 16; i++) {
    buf[0x134 + i] = title.charCodeAt(i);
  }
  buf[0x143] = overrides.cgbFlag ?? 0x00; // CGB flag
  buf[0x144] = "0".charCodeAt(0); // new-licensee code byte 0
  buf[0x145] = "0".charCodeAt(0); // new-licensee code byte 1
  buf[0x146] = overrides.sgb ? 0x03 : 0x00; // SGB flag
  buf[0x147] = overrides.cartType ?? 0x1b; // MBC5+RAM+BATTERY
  buf[0x148] = 0x00; // ROM size: 32 KB
  buf[0x149] = 0x03; // RAM size: 32 KB
  buf[0x14a] = overrides.region ?? 0x01; // destination: Non-Japanese
  buf[0x14b] = 0x01; // old-licensee code
  buf[0x14c] = overrides.version ?? 0x00; // mask ROM version

  // Header checksum over 0x134..0x14C.
  let hck = 0;
  for (let i = 0x134; i <= 0x14c; i++) hck = (hck - buf[i] - 1) & 0xff;
  buf[0x14d] = hck;

  // Global checksum: sum of every byte except the two stored bytes themselves.
  // With both stored bytes left at 0 they contribute nothing, so the sum of the
  // whole buffer IS the value to store (big-endian).
  let gck = 0;
  for (let i = 0; i < buf.length; i++) gck = (gck + buf[i]) & 0xffff;
  buf[0x14e] = (gck >> 8) & 0xff;
  buf[0x14f] = gck & 0xff;
  return buf;
}

describe("GBSystemHandler.headerTitle", () => {
  const handler = new GBSystemHandler();

  it("returns the title decoded from the cartridge header", () => {
    expect(handler.headerTitle(buildGBRom("TESTGAME"))).toBe("TESTGAME");
  });

  it("trims trailing whitespace from a space-padded title", () => {
    // The header window is fixed-width; titles shorter than the field are
    // sometimes space-padded rather than null-terminated.
    expect(handler.headerTitle(buildGBRom("TESTGAME  "))).toBe("TESTGAME");
  });

  it("returns undefined for a buffer too small to hold a header", () => {
    expect(handler.headerTitle(new Uint8Array(0x14f))).toBeUndefined();
  });

  it("returns undefined when the header's title is blank", () => {
    // Header parses (valid checksum) but the title window is all spaces -> the
    // trimmed result is "" and must surface as undefined, not an empty stem.
    expect(handler.headerTitle(buildGBRom("                "))).toBeUndefined();
  });

  it("serves the gbc variant with the same parsing", () => {
    const gbc = new GBSystemHandler("gbc");
    expect(gbc.headerTitle(buildGBRom("CGBTITLE"))).toBe("CGBTITLE");
  });
});

describe("GBSystemHandler.summarizeDump (DB-free header self-check)", () => {
  const handler = new GBSystemHandler();

  it("reports valid integrity and the resolved header fields", () => {
    const summary = handler.summarizeDump(buildSummarizableRom())!;
    expect(summary).not.toBeNull();
    expect(summary.integrity).toEqual({
      ok: true,
      message: "Header checksum valid",
    });
    expect(summary.columns).toEqual(["Field", "Value"]);
    expect(summary.monoColumns).toEqual([1]);
    expect(summary.rows).toContainEqual(["Title", "TESTGAME"]);
    expect(summary.rows).toContainEqual(["Region", "Non-Japanese"]);
    expect(summary.rows).toContainEqual(["Cart type", "MBC5+RAM+BATTERY (0x1B)"]);
    expect(summary.rows).toContainEqual(["ROM size", "32 KB"]);
    expect(summary.rows).toContainEqual(["RAM size", "32 KB"]);
    expect(summary.rows).toContainEqual(["Global checksum", expect.stringContaining("(ok)")]);
  });

  it("decodes SGB and CGB-exclusive flags", () => {
    const summary = handler.summarizeDump(
      buildSummarizableRom({ sgb: true, cgbFlag: 0xc0 }),
    )!;
    expect(summary.rows).toContainEqual(["SGB support", "Yes"]);
    expect(summary.rows).toContainEqual(["CGB support", "Yes (GBC Exclusive)"]);
  });

  it("flags integrity false when a header byte changes after the checksum", () => {
    const buf = buildSummarizableRom();
    buf[0x147] ^= 0xff; // mutate cart type without recomputing the header checksum
    const summary = handler.summarizeDump(buf)!;
    expect(summary.integrity?.ok).toBe(false);
    expect(summary.integrity?.message).toBe(
      "Game Boy header checksum mismatch",
    );
  });

  it("returns null when the buffer is too small to hold a header", () => {
    expect(handler.summarizeDump(new Uint8Array(0x14f))).toBeNull();
  });

  it("serves the gbc variant with the same summary", () => {
    const gbc = new GBSystemHandler("gbc");
    const summary = gbc.summarizeDump(buildSummarizableRom({ title: "CGB" }))!;
    expect(summary.integrity?.ok).toBe(true);
    expect(summary.rows).toContainEqual(["Title", "CGB"]);
  });
});
