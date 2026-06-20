import { describe, it, expect } from "vitest";
import {
  calculateCrc,
  detectByteOrder,
  normalizeByteOrder,
  parseN64Header,
} from "./n64-header";

const Z64_MAGIC = [0x80, 0x37, 0x12, 0x40];

function setBe32(d: Uint8Array, off: number, v: number) {
  d[off] = (v >>> 24) & 0xff;
  d[off + 1] = (v >>> 16) & 0xff;
  d[off + 2] = (v >>> 8) & 0xff;
  d[off + 3] = v & 0xff;
}

/**
 * Build a synthetic big-endian (.z64) ROM with a deterministic boot region,
 * then stamp the CRC1/CRC2 the parser would compute so the header self-checks.
 * The buffer spans the full CRC window (0x1000 + 1 MB) so the boot-block CRC is
 * computed over real-ish data, not a truncated region.
 */
function buildRom(opts?: {
  title?: string;
  media?: number; // 0x3B
  cartId?: [number, number]; // 0x3C-0x3D
  country?: number; // 0x3E
  revision?: number; // 0x3F
  cicSelector?: number; // 0x29B
}): Uint8Array {
  const o = {
    title: "TEST CART",
    media: 0x4e, // 'N' cartridge
    cartId: [0x53, 0x4d] as [number, number], // "SM"
    country: 0x45, // 'E' North America
    revision: 0,
    cicSelector: 0x3f, // none of the special selectors -> default seed
    ...opts,
  };

  const data = new Uint8Array(0x1000 + 0x100000);
  // Fill the CRC region with a non-trivial deterministic pattern.
  for (let i = 0x1000; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;

  data.set(Z64_MAGIC, 0);
  data[0x29b] = o.cicSelector;

  // 20-byte image name (ASCII subset of Shift-JIS), space-padded.
  for (let i = 0; i < 20; i++) {
    data[0x20 + i] = i < o.title.length ? o.title.charCodeAt(i) : 0x20;
  }
  data[0x3b] = o.media;
  data[0x3c] = o.cartId[0];
  data[0x3d] = o.cartId[1];
  data[0x3e] = o.country;
  data[0x3f] = o.revision;

  // Stamp the matching stored CRC pair.
  const crc = calculateCrc(data)!;
  setBe32(data, 0x10, crc.crc1);
  setBe32(data, 0x14, crc.crc2);
  return data;
}

describe("detectByteOrder", () => {
  it("recognizes z64, v64, and n64 magics", () => {
    expect(detectByteOrder(Uint8Array.from([0x80, 0x37, 0x12, 0x40]))).toBe(
      "z64",
    );
    expect(detectByteOrder(Uint8Array.from([0x37, 0x80, 0x40, 0x12]))).toBe(
      "v64",
    );
    expect(detectByteOrder(Uint8Array.from([0x40, 0x12, 0x37, 0x80]))).toBe(
      "n64",
    );
  });

  it("returns null for unrecognized magic", () => {
    expect(
      detectByteOrder(Uint8Array.from([0x00, 0x01, 0x02, 0x03])),
    ).toBeNull();
  });
});

describe("normalizeByteOrder", () => {
  it("byte-swaps a v64 image to canonical z64", () => {
    const z64 = buildRom();
    // Construct a v64 (16-bit swapped) copy and confirm it normalizes back.
    const v64 = new Uint8Array(z64.length);
    for (let i = 0; i + 1 < z64.length; i += 2) {
      v64[i] = z64[i + 1];
      v64[i + 1] = z64[i];
    }
    expect(detectByteOrder(v64)).toBe("v64");
    const norm = normalizeByteOrder(v64)!;
    expect(norm.byteOrder).toBe("v64");
    expect(Array.from(norm.data)).toEqual(Array.from(z64));
  });
});

describe("parseN64Header", () => {
  it("parses a valid z64 header with matching CRCs", () => {
    const header = parseN64Header(buildRom())!;
    expect(header.byteOrder).toBe("z64");
    expect(header.title).toBe("TEST CART");
    expect(header.gameCode).toBe("SME"); // cart ID "SM" + region 'E'
    expect(header.countryCode).toBe(0x45);
    expect(header.region).toBe("North America");
    expect(header.mediaFormat).toBe("Cartridge");
    expect(header.revision).toBe(0);
    expect(header.cic).toBe("CIC-NUS-6102/7101"); // default selector
    expect(header.checksumValid).toBe(true);
    expect(header.calculatedCrc1).toBe(header.crc1);
    expect(header.calculatedCrc2).toBe(header.crc2);
  });

  it("self-checks identically through a v64 byte order", () => {
    const z64 = buildRom({ country: 0x4a }); // Japan
    const v64 = new Uint8Array(z64.length);
    for (let i = 0; i + 1 < z64.length; i += 2) {
      v64[i] = z64[i + 1];
      v64[i + 1] = z64[i];
    }
    const header = parseN64Header(v64)!;
    expect(header.byteOrder).toBe("v64");
    expect(header.region).toBe("Japan");
    expect(header.checksumValid).toBe(true);
  });

  it("flags a CRC mismatch when boot-region data is corrupted", () => {
    const rom = buildRom();
    rom[0x2000] ^= 0xff; // mutate a byte inside the CRC window
    const header = parseN64Header(rom)!;
    expect(header.checksumValid).toBe(false);
    expect(header.calculatedCrc1).not.toBe(header.crc1);
  });

  it("returns null for unrecognized magic / noise", () => {
    const noise = new Uint8Array(0x1000 + 0x100000).fill(0xa5);
    expect(parseN64Header(noise)).toBeNull();
  });

  it("returns null when the buffer is shorter than the header", () => {
    const short = new Uint8Array(0x20);
    short.set(Z64_MAGIC, 0);
    expect(parseN64Header(short)).toBeNull();
  });
});
