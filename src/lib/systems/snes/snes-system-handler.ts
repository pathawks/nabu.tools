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
  cartTypeName,
  decodeSizeCode,
  detectHeader,
  formatSize,
  mapModeName,
  regionName,
  romSpeed,
  snesChecksum,
  trimSnes,
} from "./snes-rom";

/**
 * Super Nintendo / Super Famicom. ROMs are raw binaries with an INTERNAL
 * header (part of the ROM), so — like GBA, unlike NES — the No-Intro hash is
 * over the whole (trimmed) ROM with no external-header splice. Over-dump
 * trimming happens upstream in the Retrode driver's readROM (see snes-rom.ts);
 * this handler validates and packages the already-correct bytes.
 */
export class SNESSystemHandler implements SystemHandler {
  readonly systemId = "snes";
  readonly displayName = "Super Nintendo";
  readonly fileExtension = ".sfc";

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
    const { data, note } = trimSnes(content);
    return data.length < content.length
      ? { size: data.length, note: note ?? "heuristic over-dump trim" }
      : null;
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "snes", params: {} };
  }

  /**
   * Title parsed from the SNES internal header at $7FC0 (decoded by
   * detectHeader: non-printable bytes already mapped to spaces, trailing
   * whitespace stripped). We also strip leading whitespace so the result is a
   * clean filename stem, and return undefined when no header is detected or the
   * title is blank.
   */
  headerTitle(content: Uint8Array): string | undefined {
    const title = detectHeader(content)?.title.trim();
    return title ? title : undefined;
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const header = detectHeader(rawData);
    const meta: Record<string, string> = { Format: "Super Nintendo" };
    if (header) {
      meta.Mapping = header.map.toUpperCase();
      meta.Region = regionName(header.region);
      const computed = snesChecksum(rawData);
      meta.Checksum =
        `0x${header.checksum.toString(16).toUpperCase().padStart(4, "0")}` +
        (computed === header.checksum ? " (ok)" : " (mismatch)");
    }
    return {
      data: rawData,
      filename: "dump.sfc",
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
    return {
      matched: false,
      confidence: "none",
      suggestions: [
        "No No-Intro match. If this is an over-dump, the internal checksum " +
          "may still validate — try trimming, or import the SNES DAT.",
      ],
    };
  }

  /**
   * Internal-header self-check, available with NO No-Intro database. The SNES
   * header carries a 16-bit checksum and its complement; a clean dump satisfies
   * checksum + complement == 0xFFFF AND the checksum recomputed over the bytes
   * (mirror-normalized) equals the stored value. When no DAT is loaded, this is
   * the only consistency signal we can offer — surfaced as a neutral integrity
   * result, never a No-Intro "verified". Null when no header is found (don't
   * fabricate a verdict over noise).
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const header = detectHeader(rawData);
    if (!header) return null;
    const consistent =
      header.checksumValid && snesChecksum(rawData) === header.checksum;

    const title = header.title.trim();
    const ramSize =
      header.ramSizeCode === 0
        ? "None"
        : formatSize(decodeSizeCode(header.ramSizeCode));
    const rows: DumpSummaryCell[][] = [];
    if (title) rows.push(["Title", title]);
    rows.push(
      ["Region", regionName(header.region)],
      ["Map mode", mapModeName(header.mapMode)],
      ["ROM speed", romSpeed(header.mapMode)],
      ["Cartridge type", cartTypeName(header.cartType)],
      ["ROM size", formatSize(decodeSizeCode(header.romSizeCode))],
      ["RAM size", ramSize],
      ["Revision", `Rev ${header.revision}`],
      [
        "Checksum",
        `0x${header.checksum.toString(16).toUpperCase().padStart(4, "0")}`,
      ],
    );

    return {
      title: "SNES header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: consistent,
        message: consistent
          ? "Internal checksum consistent"
          : "Internal checksum mismatch",
      },
    };
  }
}
