/**
 * Genesis / Mega Drive internal-header parsing, over-dump trimming, and the
 * internal checksum. Shared by the Genesis SystemHandler (validation/summary)
 * and the Retrode 2 over-dump trimmer. Pure functions, no DOM dependencies.
 *
 * The cart is 16-bit big-endian on the 68000 bus; a Retrode-class dumper reads
 * words MSByte-first and writes a PLAIN LINEAR big-endian .bin (NOT interleaved
 * .smd). There is ONE internal header at a fixed offset $100 ("SEGA …"), so —
 * unlike SNES — there is no LoROM/HiROM candidate-selection problem.
 *
 * Trim policy (per the verdict review): the REAL ROM size is the $1A4 ROM-end
 * address + 1, VALIDATED against a mirror/fill tail. The $18E checksum is a
 * WEAK trim oracle — 0x00-fill and 128KB-aligned 0xFF-fill are checksum-neutral
 * word-sum-wise — so it is surfaced for confidence only and is NEVER the trim
 * tie-breaker. We never round a size UP past detected real content.
 */

export interface GenesisHeader {
  /** System / console name field, $100-$10F, trimmed. */
  systemName: string;
  /**
   * Game name for display / filename: the overseas (international) name field
   * at $150, falling back to the domestic name at $120 when the overseas field
   * is blank. Space-runs collapsed and trimmed; "" when both fields are blank.
   */
  name: string;
  /** Overseas (international) title, $150-$17F, trimmed. */
  title: string;
  /** Serial / product code, $180-$18D, trimmed. */
  serial: string;
  /** ROM start address $1A0 (inclusive first cartridge byte). */
  romStart: number;
  /** ROM end address $1A4 (inclusive last cartridge byte). */
  romEnd: number;
  /** Stored internal checksum word, $18E (big-endian u16). */
  checksum: number;
  /** Region field, $1F0-$1F2, trimmed. */
  region: string;
  /** True when the system-name field marks a bank-switched ("SEGA SSF") cart. */
  bankSwitched: boolean;
  save: GenesisSave | null;
}

export interface GenesisSave {
  /** "SRAM" (16-bit), "SRAM (odd)" (8-bit odd-mapped), or "EEPROM"/"backup". */
  type: string;
  /** Effective save size in bytes. */
  size: number;
  /** Backup-RAM start address ($1B4, u32 BE). */
  start: number;
  /** Backup-RAM end address ($1B8, u32 BE). */
  end: number;
}

/**
 * Natural Genesis mask-ROM sizes in bytes (ascending), incl. non-power-of-two
 * carts (10/20 Mbit etc.). Used as the trailing-fill scan ladder; trimming is
 * driven by the $1A4 end address, not by snapping to this ladder.
 */
export const GENESIS_SIZE_LADDER = [
  0x040000, //  256 KB (2 Mbit)
  0x080000, //  512 KB (4 Mbit)
  0x0c0000, //  768 KB (6 Mbit)
  0x100000, //  1 MB   (8 Mbit)
  0x140000, //  1.25 MB (10 Mbit)
  0x180000, //  1.5 MB (12 Mbit)
  0x1c0000, //  1.75 MB (14 Mbit)
  0x200000, //  2 MB   (16 Mbit)
  0x280000, //  2.5 MB (20 Mbit)
  0x300000, //  3 MB   (24 Mbit)
  0x380000, //  3.5 MB (28 Mbit)
  0x400000, //  4 MB   (32 Mbit)
];

/** Smallest common Genesis mask-ROM increment (128 KB). */
const ROM_GRANULARITY = 0x20000;

function readU32BE(data: Uint8Array, off: number): number {
  return (
    ((data[off] << 24) |
      (data[off + 1] << 16) |
      (data[off + 2] << 8) |
      data[off + 3]) >>>
    0
  );
}

function decodeAscii(data: Uint8Array, start: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) {
    const b = data[start + i];
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : " ";
  }
  return s.replace(/\s+/g, " ").trim();
}

/**
 * The .smd copier interleave: 512-byte file header, then 16KB blocks each split
 * into an 8KB even-byte half followed by an 8KB odd-byte half. A genuine
 * Retrode dump is already linear big-endian, so this is an import-only path.
 */
export function isSmdInterleaved(data: Uint8Array): boolean {
  if (data.length < 0x4200) return false;
  if ((data.length - 512) % 0x4000 !== 0) return false;
  // SMD header markers: byte[8]==0xAA, byte[9]==0xBB.
  return data[8] === 0xaa && data[9] === 0xbb;
}

/** De-interleave an .smd file to plain linear big-endian. */
export function deinterleaveSmd(data: Uint8Array): Uint8Array {
  const body = data.subarray(512);
  const out = new Uint8Array(body.length);
  const blocks = body.length / 0x4000;
  for (let blk = 0; blk < blocks; blk++) {
    const base = blk * 0x4000;
    for (let k = 0; k < 0x2000; k++) {
      out[base + 2 * k] = body[base + 0x2000 + k]; // even half (offset +8KB)
      out[base + 2 * k + 1] = body[base + k]; // odd half (offset +0)
    }
  }
  return out;
}

/**
 * Decode the backup-RAM block at $1B0. Present iff $1B0-$1B1 == "RA".
 * $1B2 high nibble 0xA marks backup RAM; 0xB0 means SRAM mapped to ODD bytes
 * only (8-bit, the usual battery case). $1B4/$1B8 are the u32 BE start/end.
 */
function decodeSave(data: Uint8Array): GenesisSave | null {
  if (data[0x1b0] !== 0x52 || data[0x1b1] !== 0x41) return null; // "RA"
  const flag = data[0x1b2];
  const start = readU32BE(data, 0x1b4);
  const end = readU32BE(data, 0x1b8);
  if (end < start) return null;
  const oddOnly = (flag & 0xb0) === 0xb0;
  const size = oddOnly ? (end - start) / 2 + 1 : end - start + 1;
  const type = oddOnly ? "SRAM (odd)" : (flag & 0xa0) === 0xa0 ? "SRAM" : "backup";
  return { type, size: Math.max(0, Math.trunc(size)), start, end };
}

/**
 * Parse the internal header at the fixed offset $100. Returns null when the
 * system-name field doesn't carry a SEGA console string (so we don't "detect" a
 * header in noise / an interleaved or header-less file).
 */
export function detectHeader(data: Uint8Array): GenesisHeader | null {
  if (data.length < 0x200) return null;
  const systemName = decodeAscii(data, 0x100, 16);
  const upper = systemName.toUpperCase();
  if (!upper.includes("SEGA")) return null;
  const overseas = decodeAscii(data, 0x150, 48);
  return {
    systemName,
    // Overseas name preferred; fall back to the domestic name at $120.
    name: overseas || decodeAscii(data, 0x120, 48),
    title: overseas,
    serial: decodeAscii(data, 0x180, 14),
    romStart: readU32BE(data, 0x1a0),
    romEnd: readU32BE(data, 0x1a4),
    checksum: (data[0x18e] << 8) | data[0x18f],
    region: decodeAscii(data, 0x1f0, 3),
    bankSwitched: upper.includes("SSF"),
    save: decodeSave(data),
  };
}

/**
 * Internal $18E checksum: a UNIFORM 16-bit big-endian word sum over $200..end
 * inclusive, mod 0x10000. No SNES-style high/low position weighting. Vectors
 * and the header ($000-$1FF) are excluded.
 */
export function genesisChecksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0x200; i + 1 < data.length; i += 2) {
    sum += (data[i] << 8) | data[i + 1];
  }
  return sum & 0xffff;
}

/** The tail [L:end] is a byte-exact mirror of the equal-length block before L. */
function isTailMirror(data: Uint8Array, L: number): boolean {
  const t = data.length - L;
  if (t <= 0 || t > L) return false;
  for (let i = 0; i < t; i++) {
    if (data[L + i] !== data[L - t + i]) return false;
  }
  return true;
}

/** The tail [L:end] is entirely 0x00 or entirely 0xFF. */
function isTailFill(data: Uint8Array, L: number): boolean {
  const end = data.length;
  if (end <= L) return false;
  const v = data[L];
  if (v !== 0x00 && v !== 0xff) return false;
  for (let i = L + 1; i < end; i++) if (data[i] !== v) return false;
  return true;
}

/** Offset of the first byte of the longest constant 0x00/0xFF tail run. */
function fillTrimOffset(data: Uint8Array): number {
  const end = data.length;
  if (end < 2) return end;
  const v = data[end - 1];
  if (v !== 0x00 && v !== 0xff) return end;
  let f = end;
  while (f > 0 && data[f - 1] === v) f--;
  return f;
}

function mb(bytes: number): string {
  const m = bytes / (1024 * 1024);
  return `${m.toFixed(Number.isInteger(m) ? 0 : 2)} MB`;
}

/**
 * Trim a Retrode over-dump to the real ROM size. Returns the real bytes (a
 * prefix of the input) plus an optional human note.
 *
 * Primary signal: the $1A4 ROM-end address + 1, ACCEPTED only when the bytes
 * above it are a provable mirror of lower content or constant fill (this
 * validates the header against the actual dump). When the header is missing or
 * $1A4 is implausible we trim ONLY a constant-fill tail — never auto-folding a
 * mirror, since a small game physically mirrored across a larger mask ROM is
 * byte-indistinguishable from the smaller game and No-Intro often keys the full
 * mask size. The $18E checksum is surfaced as confidence only, never the
 * tie-breaker (0x00- and 128KB-aligned 0xFF-pads are checksum-neutral).
 *
 * SSF / bank-switched carts UNDERSTATE $1A4 (it reports only the static
 * window); we flag a possible incomplete dump rather than reporting a clean
 * trim, since a self-consistent 4MB result can mask missing upper banks.
 */
export function trimGenesis(input: Uint8Array): {
  data: Uint8Array;
  note?: string;
} {
  let data = input;
  let prefixNote: string | undefined;
  if (isSmdInterleaved(data)) {
    data = deinterleaveSmd(data);
    prefixNote = "de-interleaved .smd to linear big-endian";
  }

  const header = detectHeader(data);
  const D = data.length;
  const decorate = (
    body: Uint8Array,
    note?: string,
  ): { data: Uint8Array; note?: string } => {
    const parts = [prefixNote, note].filter(Boolean);
    return parts.length ? { data: body, note: parts.join("; ") } : { data: body };
  };

  // No trustworthy header: trim only a constant-fill tail; never fold a mirror.
  if (!header) {
    const f = fillTrimOffset(data);
    if (f >= 0x200 && f < D) {
      return decorate(data.subarray(0, f), `trimmed fill tail to ${mb(f)}`);
    }
    return decorate(data);
  }

  const stored = header.checksum;
  const checksumNote = (len: number): string => {
    const hex = stored.toString(16).toUpperCase().padStart(4, "0");
    const ok = genesisChecksum(data.subarray(0, len)) === stored;
    return `header checksum 0x${hex} ${ok ? "ok" : "mismatch"}`;
  };

  const headerSize = header.romEnd + 1;
  const plausible =
    headerSize > 0x200 && headerSize <= D && headerSize <= 0x800000;

  // Possible incomplete bank-switched dump: $1A4 understates for SSF/mapper
  // carts, and a mirror/fill tail at/below 4MB can masquerade as a clean trim.
  // The EXPLICIT mapper flag (header.bankSwitched) is the reliable SSF signal
  // and additionally SUPPRESSES the mirror-fold below; the heuristic arm only
  // annotates, so an ordinary over-dump that happens to be ≤4MB at a 512KB
  // boundary still trims normally.
  const bankSwitchWarn =
    header.bankSwitched ||
    (headerSize <= 0x400000 &&
      (isTailMirror(data, headerSize) || isTailFill(data, headerSize)) &&
      headerSize % 0x80000 === 0)
      ? "possible incomplete bank-switched dump"
      : undefined;

  // Accept the header end address only when the bytes above it are a provable
  // mirror or constant fill (validates the header against the dump) — but NEVER
  // fold when the cart explicitly declares a bank-switched mapper: its upper
  // banks can hold real, un-mirrored data the static dump captured, and folding
  // would discard it. Such a dump falls through to fill-only stripping (which
  // removes 0xFF padding but keeps any non-constant upper banks) or passthrough.
  if (
    !header.bankSwitched &&
    plausible &&
    headerSize < D &&
    (isTailMirror(data, headerSize) || isTailFill(data, headerSize))
  ) {
    const note = [
      `over-dump trimmed to ${mb(headerSize)}`,
      checksumNote(headerSize),
      bankSwitchWarn,
      headerSize % ROM_GRANULARITY !== 0
        ? "warning: size not a 128KB multiple"
        : undefined,
    ]
      .filter(Boolean)
      .join("; ");
    return decorate(data.subarray(0, headerSize), note);
  }

  // Real content extends past $1A4 (bank-switched understatement): never trim
  // it away. Strip only a trailing constant-fill run, if any.
  const f = fillTrimOffset(data);
  if (f >= 0x200 && f < D && f >= headerSize) {
    const note = [`trimmed fill tail to ${mb(f)}`, bankSwitchWarn]
      .filter(Boolean)
      .join("; ");
    return decorate(data.subarray(0, f), note);
  }

  // Already-correct size (or header end == dump length): leave untouched.
  return decorate(data, bankSwitchWarn);
}
