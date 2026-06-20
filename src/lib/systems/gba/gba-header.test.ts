import { describe, it, expect } from "vitest";
import {
  gbaHeaderChecksum,
  isGBARom,
  parseGBAHeader,
  regionFromGameCode,
} from "./gba-header";

/** Build a 0xC0-byte GBA header with a valid checksum, plus any overrides. */
function buildGBAHeader(
  overrides: { title?: string; gameCode?: string } = {},
): Uint8Array {
  const buf = new Uint8Array(0xc0);
  const write = (offset: number, s: string, max: number) => {
    for (let i = 0; i < s.length && i < max; i++) {
      buf[offset + i] = s.charCodeAt(i);
    }
  };
  write(0xa0, overrides.title ?? "TESTGAME", 12);
  write(0xac, overrides.gameCode ?? "TEST", 4);
  buf[0xb2] = 0x96; // fixed value
  buf[0xbd] = gbaHeaderChecksum(buf); // recompute over the populated bytes
  return buf;
}

describe("parseGBAHeader", () => {
  it("returns null for a buffer shorter than 0xC0", () => {
    expect(parseGBAHeader(new Uint8Array(0xbf))).toBeNull();
  });

  it("validates the checksum of a well-formed header", () => {
    expect(parseGBAHeader(buildGBAHeader())!.headerChecksumValid).toBe(true);
  });

  it("flags an invalid checksum when a covered byte changes", () => {
    const buf = buildGBAHeader();
    buf[0xa0] ^= 0xff; // mutate the title without recomputing the checksum
    expect(parseGBAHeader(buf)!.headerChecksumValid).toBe(false);
  });

  it("decodes title and game code", () => {
    const header = parseGBAHeader(
      buildGBAHeader({ title: "TESTROM", gameCode: "ZZZZ" }),
    )!;
    expect(header.title).toBe("TESTROM");
    expect(header.gameCode).toBe("ZZZZ");
  });

  it("resolves the region from the 4th game-code character", () => {
    expect(parseGBAHeader(buildGBAHeader({ gameCode: "AAAE" }))!.region).toBe(
      "North America",
    );
    expect(parseGBAHeader(buildGBAHeader({ gameCode: "AAAJ" }))!.region).toBe(
      "Japan",
    );
    expect(parseGBAHeader(buildGBAHeader({ gameCode: "AAAP" }))!.region).toBe(
      "Europe",
    );
  });

  it("reports Unknown region for an unmapped destination letter", () => {
    expect(parseGBAHeader(buildGBAHeader({ gameCode: "AAAZ" }))!.region).toBe(
      "Unknown",
    );
  });
});

describe("isGBARom", () => {
  it("accepts a well-formed header", () => {
    expect(isGBARom(buildGBAHeader())).toBe(true);
  });

  it("rejects noise without the 0x96 fixed byte", () => {
    expect(isGBARom(new Uint8Array(0xc0).fill(0xa5))).toBe(false);
  });

  it("rejects a header whose stored checksum is wrong", () => {
    const buf = buildGBAHeader();
    buf[0xbd] ^= 0xff; // corrupt only the stored checksum byte
    expect(isGBARom(buf)).toBe(false);
  });
});

describe("regionFromGameCode", () => {
  it("falls back to Unknown for short/blank game codes", () => {
    expect(regionFromGameCode("")).toBe("Unknown");
    expect(regionFromGameCode("ABC")).toBe("Unknown");
  });
});
