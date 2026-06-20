import { describe, it, expect } from "vitest";
import { GBASystemHandler } from "./gba-system-handler";

interface HeaderOverrides {
  title?: string;
  gameCode?: string;
}

/** Build a 0xC0-byte GBA header with a valid checksum and the 0x96 fixed byte. */
function buildGBAHeader(o: string | HeaderOverrides = {}): Uint8Array {
  const overrides: HeaderOverrides = typeof o === "string" ? { title: o } : o;
  const buf = new Uint8Array(0xc0);
  const write = (offset: number, s: string, max: number) => {
    for (let i = 0; i < s.length && i < max; i++) {
      buf[offset + i] = s.charCodeAt(i);
    }
  };
  if (overrides.title) write(0xa0, overrides.title, 12);
  if (overrides.gameCode) write(0xac, overrides.gameCode, 4);
  buf[0xb2] = 0x96; // fixed value, required by isGBARom
  let checksum = 0;
  for (let i = 0xa0; i <= 0xbc; i++) checksum = (checksum + buf[i]) & 0xff;
  buf[0xbd] = -(checksum + 0x19) & 0xff;
  return buf;
}

describe("GBASystemHandler.headerTitle", () => {
  const handler = new GBASystemHandler();

  it("returns the title parsed from a well-formed header", () => {
    expect(handler.headerTitle(buildGBAHeader("TESTROM"))).toBe("TESTROM");
  });

  it("returns undefined for a buffer shorter than the header", () => {
    expect(handler.headerTitle(new Uint8Array(0xbf))).toBeUndefined();
  });

  it("returns undefined when the title field is blank", () => {
    // All-zero title bytes parse to an empty string.
    expect(handler.headerTitle(buildGBAHeader(""))).toBeUndefined();
  });

  it("returns undefined when the title is only padding/whitespace", () => {
    expect(handler.headerTitle(buildGBAHeader("    "))).toBeUndefined();
  });

  it("trims surrounding whitespace from the title", () => {
    expect(handler.headerTitle(buildGBAHeader("  PAD GAME  "))).toBe(
      "PAD GAME",
    );
  });

  it("strips non-printable bytes embedded in the title", () => {
    const buf = buildGBAHeader("AB");
    buf[0xa2] = 0x07; // a control byte mid-title (parser strips non-printable)
    buf[0xa3] = "C".charCodeAt(0);
    // checksum no longer matters for headerTitle; recompute is unnecessary
    expect(handler.headerTitle(buf)).toBe("ABC");
  });
});

describe("GBASystemHandler.summarizeDump", () => {
  const handler = new GBASystemHandler();

  it("summarizes a well-formed header with integrity ok", () => {
    const summary = handler.summarizeDump(
      buildGBAHeader({ title: "TESTROM", gameCode: "AXYE" }),
    )!;
    expect(summary.columns).toEqual(["Field", "Value"]);
    expect(summary.monoColumns).toEqual([1]);
    expect(summary.integrity).toEqual({
      ok: true,
      message: "Header checksum consistent",
    });
    const fields = Object.fromEntries(
      summary.rows.map((r) => [r[0], r[1]]),
    ) as Record<string, string>;
    expect(fields.Title).toBe("TESTROM");
    expect(fields["Game Code"]).toBe("AXYE");
    expect(fields.Region).toBe("North America");
    expect(fields["Header Checksum"]).toMatch(/^0x[0-9A-F]{2}$/);
  });

  it("flags integrity when a covered byte is corrupted", () => {
    const buf = buildGBAHeader({ title: "TESTROM" });
    // Corrupt a covered byte but keep the 0x96 fixed marker, so the header is
    // still recognized and the bad checksum surfaces as an integrity failure.
    buf[0xa0] ^= 0xff;
    const summary = handler.summarizeDump(buf)!;
    expect(summary.integrity).toEqual({
      ok: false,
      message: "GBA internal checksum mismatch",
    });
  });

  it("returns null for noise with no valid header", () => {
    expect(handler.summarizeDump(new Uint8Array(0xc0).fill(0xa5))).toBeNull();
  });

  it("returns null for a buffer shorter than the header", () => {
    expect(handler.summarizeDump(new Uint8Array(0xbf))).toBeNull();
  });
});
