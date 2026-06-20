import type {
  SystemHandler,
  ConfigValues,
  CartridgeInfo,
  DumpSummary,
  ResolvedConfigField,
  ValidationResult,
  ReadConfig,
  OutputFile,
  VerificationHashes,
  VerificationDB,
  VerificationResult,
} from "@/lib/types";
import { crc32, sha1Hex, sha256Hex } from "@/lib/core/hashing";
import { detectHeader, genesisChecksum, trimGenesis } from "./genesis-rom";
import { consoleLabel, parseSegaHeader } from "./genesis-header";

/**
 * Sega Genesis / Mega Drive. ROMs are plain linear BIG-ENDIAN binaries (.bin)
 * with an INTERNAL header at $100 ("SEGA …") — so, like SNES/GBA and unlike
 * NES, the No-Intro hash is over the whole (trimmed) ROM with no external
 * header to splice. Over-dump trimming (and any .smd de-interleave) is offered
 * post-dump via suggestTrim (see genesis-rom.ts trimGenesis); this handler
 * validates and packages the bytes.
 */
export class GenesisSystemHandler implements SystemHandler {
  readonly systemId = "genesis";
  readonly displayName = "Genesis / Mega Drive";
  readonly fileExtension = ".bin";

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

  /**
   * Game name parsed from the internal header: the overseas name field at $150
   * with a domestic ($120) fallback (decodeHeader collapses space runs and
   * trims, so the result is already a clean filename stem). Parses the LINEAR
   * big-endian header; an .smd-interleaved import has its header de-interleaved
   * by trimGenesis before reaching here. Returns undefined when no SEGA header
   * is present or both name fields are blank.
   */
  headerTitle(content: Uint8Array): string | undefined {
    const name = detectHeader(content)?.name;
    return name ? name : undefined;
  }

  suggestTrim(content: Uint8Array): { size: number; note: string } | null {
    const { data, note } = trimGenesis(content);
    return data.length < content.length
      ? { size: data.length, note: note ?? "heuristic over-dump trim" }
      : null;
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "genesis", params: {} };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const header = detectHeader(rawData);
    const meta: Record<string, string> = { Format: "Genesis / Mega Drive" };
    if (header) {
      if (header.region) meta.Region = header.region;
      if (header.serial) meta.Serial = header.serial;
      if (header.save) {
        meta.Save = `${header.save.type} (${header.save.size} B)`;
      }
      const computed = genesisChecksum(rawData);
      meta.Checksum =
        `0x${header.checksum.toString(16).toUpperCase().padStart(4, "0")}` +
        (computed === header.checksum ? " (ok)" : " (mismatch)");
    }
    return {
      data: rawData,
      filename: "dump.bin",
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
        "No No-Intro match. If this is an over-dump, the $1A4 end address " +
          "may still point past the real ROM, or a >4MB bank-switched cart " +
          "may have dumped incompletely — try trimming, or import the " +
          "Mega Drive DAT.",
      ],
    };
  }

  /**
   * Internal-header self-check, available with NO No-Intro database. The Sega
   * header at $100 carries a 16-bit checksum at $18E; a clean dump's recomputed
   * word-sum over $200..ROM-end equals it. When no DAT is loaded this is the
   * only consistency signal we can offer — surfaced as a neutral integrity
   * result, never a No-Intro "verified". Null when no Sega signature is found
   * (don't fabricate a verdict over noise / an interleaved import).
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const info = parseSegaHeader(rawData);
    if (!info) return null;

    // Only surface fields the header actually populated (blank fields are
    // common on homebrew / region-specific carts and would just be noise).
    const rows: [string, string][] = [];
    const push = (field: string, value: string) => {
      if (value) rows.push([field, value]);
    };
    push("Console", consoleLabel(info.console));
    push("Domestic title", info.domesticTitle);
    push("Overseas title", info.overseasTitle);
    push("Copyright", info.copyright);
    push("Device support", info.deviceSupport);
    push("Region", `${info.regionDescription} (${info.regions})`);
    rows.push([
      "Checksum",
      `0x${info.storedChecksum.toString(16).toUpperCase().padStart(4, "0")}`,
    ]);

    return {
      title: "Genesis header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: info.checksumValid,
        message: info.checksumValid
          ? "Internal checksum consistent"
          : "Genesis internal checksum mismatch",
      },
    };
  }
}
