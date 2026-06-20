import type {
  SystemHandler,
  ConfigValues,
  CartridgeInfo,
  DumpSummary,
  DumpSummaryCell,
  ResolvedConfigField,
  ValidationResult,
  ReadConfig,
  OutputFile,
  VerificationHashes,
  VerificationDB,
  VerificationResult,
} from "@/lib/types";
import { crc32, sha1Hex, sha256Hex } from "@/lib/core/hashing";
import {
  detectHeader,
  normalizeByteOrder,
  regionName,
  trimN64,
} from "./n64-rom";
import { parseN64Header } from "./n64-header";

const hex32 = (v: number): string =>
  `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;

/**
 * Force any of the three N64 byte orders (.z64/.v64/.n64) to canonical
 * big-endian z64 before hashing or packaging. This is CORRECTNESS, not a
 * heuristic: a .v64/.n64-ordered dump can never match the z64 No-Intro DAT, so
 * normalization is always applied (and is idempotent for an already-z64 image).
 * Over-dump TRIMMING, by contrast, is shape-based guesswork and is offered
 * opt-in via suggestTrim. Unrecognized magic is passed through unchanged.
 */
function canonical(data: Uint8Array): Uint8Array {
  return normalizeByteOrder(data)?.data ?? data;
}

/**
 * Nintendo 64. ROMs are raw mask-ROM images with an INTERNAL 64-byte header at
 * offset 0 (part of the ROM content), so — like GBA/SNES, unlike NES — the
 * No-Intro hash is over the whole (normalized) ROM with no external header
 * splice. Byte-order normalization to canonical big-endian (.z64) is applied
 * here, always, in computeHashes/buildOutputFile; over-dump trimming is offered
 * post-dump via suggestTrim (see n64-rom.ts trimN64).
 *
 * Save type (EEPROM 4k/16k, SRAM, FlashRAM) is NOT encoded in the header and is
 * out of scope for the Retrode's mass-storage path — left to a cart-ID
 * database / user selection, not derived here.
 */
export class N64SystemHandler implements SystemHandler {
  readonly systemId = "n64";
  readonly displayName = "Nintendo 64";
  readonly fileExtension = ".z64";

  getConfigFields(
    _currentValues: ConfigValues,
    autoDetected?: CartridgeInfo,
  ): ResolvedConfigField[] {
    const fields: ResolvedConfigField[] = [];
    if (autoDetected?.title) {
      fields.push({
        key: "title",
        label: "Game Title",
        type: "readonly",
        value: autoDetected.title,
        autoDetected: true,
        group: "cartridge",
        order: 0,
      });
    }
    const region = autoDetected?.meta?.region;
    if (typeof region === "string") {
      fields.push({
        key: "region",
        label: "Region",
        type: "readonly",
        value: region,
        autoDetected: true,
        group: "cartridge",
        order: 1,
      });
    }
    return fields;
  }

  validate(_values: ConfigValues): ValidationResult {
    return { valid: true };
  }

  suggestTrim(content: Uint8Array): { size: number; note: string } | null {
    // Normalize FIRST (byte-order is always-on, not part of this opt-in), then
    // trim, so the note describes only the trim — not the byte-swap that the
    // emitted file already carries regardless of this toggle. Lengths are
    // unchanged by the swap, so the size indexes the raw content identically.
    const { data, note } = trimN64(canonical(content));
    return data.length < content.length
      ? { size: data.length, note: note ?? "heuristic over-dump trim" }
      : null;
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "n64", params: {} };
  }

  /**
   * Device-independent title from the ROM's INTERNAL 20-byte image name at
   * 0x20. Byte order is normalized to canonical big-endian FIRST so a .v64/.n64
   * dump reads the same name a .z64 does — detectHeader handles the swap on the
   * 64-byte window. Returns the trimmed name, or undefined when the header is
   * absent (unrecognized magic / too short) or the name is blank.
   */
  headerTitle(content: Uint8Array): string | undefined {
    const name = detectHeader(canonical(content))?.name.trim();
    return name ? name : undefined;
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const data = canonical(rawData);
    const header = detectHeader(data);
    const meta: Record<string, string> = { Format: "Nintendo 64" };
    if (header) {
      if (header.name) meta["Internal Name"] = header.name;
      meta["Game Code"] = header.gameCode;
      meta.Region = regionName(header.regionCode);
      // CRC1/CRC2 are fixed-region (IPL3 + first 1 MB) and CIC-dependent;
      // surfaced for reference only — never used to validate the dump.
      meta.CRC1 = `0x${header.crc1.toString(16).toUpperCase().padStart(8, "0")}`;
      meta.CRC2 = `0x${header.crc2.toString(16).toUpperCase().padStart(8, "0")}`;
    }
    return {
      data,
      filename: "dump.z64",
      mimeType: "application/octet-stream",
      meta,
    };
  }

  async computeHashes(rawData: Uint8Array): Promise<VerificationHashes> {
    const data = canonical(rawData);
    const [sha1, sha256] = await Promise.all([sha1Hex(data), sha256Hex(data)]);
    return { crc32: crc32(data), sha1, sha256, size: data.length };
  }

  verify(
    hashes: VerificationHashes,
    db: VerificationDB | null,
  ): VerificationResult {
    if (!db) return { matched: false, confidence: "none" };
    const entry = db.lookup(hashes);
    if (entry) return { matched: true, entry, confidence: "exact" };
    return {
      matched: false,
      confidence: "none",
      suggestions: [
        "No No-Intro match. Confirm the dump is normalized to big-endian " +
          "(.z64) and trimmed — a .v64/.n64 byte order or an over-dump tail " +
          "will never match the z64 DAT.",
      ],
    };
  }

  /**
   * Internal-header self-check, available with NO No-Intro database. The N64
   * boot ROM recomputes CRC1/CRC2 over the IPL3 + first 1 MB (seeded by the
   * cart's CIC variant) and compares them to the stored pair before booting;
   * we replicate that here. A clean dump's recomputed CRCs match the stored
   * ones, so this is a genuine consistency signal even when no DAT is loaded —
   * surfaced as a neutral integrity result, never a No-Intro "verified". Null
   * when no recognizable N64 header is present (don't fabricate over noise).
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const header = parseN64Header(rawData);
    if (!header) return null;

    const rows: DumpSummaryCell[][] = [];
    if (header.title) rows.push(["Internal Name", header.title]);
    rows.push(["Game Code", header.gameCode]);
    rows.push(["Region", header.region]);
    rows.push(["Media Format", header.mediaFormat]);
    rows.push(["Revision", String(header.revision)]);
    rows.push(["CIC Chip", header.cic]);
    rows.push([
      "CRC1",
      hex32(header.crc1) + (header.checksumValid ? " (ok)" : " (mismatch)"),
    ]);
    rows.push([
      "CRC2",
      hex32(header.crc2) + (header.checksumValid ? " (ok)" : " (mismatch)"),
    ]);

    return {
      title: "N64 header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: header.checksumValid,
        message: header.checksumValid
          ? "Internal checksum consistent"
          : "Nintendo 64 internal checksum mismatch",
      },
    };
  }
}
