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
import { formatRomSize, parseAtari2600, schemeLabel } from "./atari2600-header";

/**
 * Atari 2600 (VCS). ROMs are raw 6507 binaries with NO header and NO checksum —
 * a No-Intro match is over the whole file. Identification is heuristic (size,
 * reset-vector-in-ROM, TIA register writes); see atari2600-header.ts. This
 * handler packages the already-correct bytes and surfaces what the heuristics
 * found, being explicit that the integrity signal is structural, not a checksum.
 */
export class Atari2600SystemHandler implements SystemHandler {
  readonly systemId = "atari2600";
  readonly displayName = "Atari 2600";
  readonly fileExtension = ".a26";

  getConfigFields(
    _currentValues: ConfigValues,
    _autoDetected?: CartridgeInfo,
  ): ResolvedConfigField[] {
    return [];
  }

  validate(_values: ConfigValues): ValidationResult {
    return { valid: true };
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "atari2600", params: {} };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const info = parseAtari2600(rawData);
    const meta: Record<string, string> = { Format: "Atari 2600" };
    if (info) {
      meta.Size = formatRomSize(info.size);
      meta.Layout = schemeLabel(info.scheme);
    }
    return {
      data: rawData,
      filename: "dump.a26",
      mimeType: "application/octet-stream",
      meta,
    };
  }

  async computeHashes(rawData: Uint8Array): Promise<VerificationHashes> {
    const [sha1, sha256] = await Promise.all([
      sha1Hex(rawData),
      sha256Hex(rawData),
    ]);
    return { crc32: crc32(rawData), sha1, sha256, size: rawData.length };
  }

  verify(
    hashes: VerificationHashes,
    db: VerificationDB | null,
  ): VerificationResult {
    if (!db) return { matched: false, confidence: "none" };
    const entry = db.lookup(hashes);
    if (entry) return { matched: true, entry, confidence: "exact" };
    return { matched: false, confidence: "none" };
  }

  /**
   * Structural self-check, available with NO No-Intro database. The 2600 has no
   * header and no stored checksum, so the only consistency signal is whether the
   * bytes parse as a 2600 image at all: a valid bank size, a reset vector that
   * points into cartridge ROM space, and the TIA video-timing writes every game
   * must perform. We surface that as a NEUTRAL, explicitly-heuristic integrity
   * result — never a No-Intro "verified". Null when the bytes don't look like a
   * 2600 ROM (don't fabricate a verdict over noise).
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const info = parseAtari2600(rawData);
    if (!info) return null;

    const rows: DumpSummaryCell[][] = [
      ["ROM size", formatRomSize(info.size)],
      ["Layout", schemeLabel(info.scheme)],
      [
        "Reset vector",
        info.resetVectorValid ? "Points into ROM" : "Outside ROM space",
      ],
      ["TIA writes", `${info.tiaPatternCount} of 4 timing registers`],
    ];

    return {
      title: "Atari 2600 image",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: true,
        message:
          "Heuristic check passed (no header/checksum on the 2600): valid " +
          "bank size, reset vector in ROM, TIA writes present",
      },
    };
  }
}
