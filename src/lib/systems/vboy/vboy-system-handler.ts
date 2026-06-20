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
import { parseVirtualBoyRom } from "./vboy-rom";

/**
 * Nintendo Virtual Boy. ROMs are raw binaries with an INTERNAL header that —
 * unlike most carts — sits near the END of the image (at file_size − 0x220).
 * The No-Intro hash is over the whole ROM with no external-header splice, so
 * this handler validates and packages the already-correct bytes.
 *
 * The format carries no internal checksum; structural integrity is the
 * power-of-two size-in-range check plus the header gate checks (zeroed
 * reserved field, valid maker/game codes, a printable title) performed by
 * {@link parseVirtualBoyRom}.
 */
export class VirtualBoySystemHandler implements SystemHandler {
  readonly systemId = "vboy";
  readonly displayName = "Virtual Boy";
  readonly fileExtension = ".vb";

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

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "vboy", params: {} };
  }

  /**
   * Title parsed from the internal header near the end of the ROM. Returns
   * undefined when no valid header is present or the title is blank, so it's
   * safe to use directly as a filename stem.
   */
  headerTitle(content: Uint8Array): string | undefined {
    const title = parseVirtualBoyRom(content)?.title.trim();
    return title ? title : undefined;
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const header = parseVirtualBoyRom(rawData);
    const meta: Record<string, string> = { Format: "Virtual Boy" };
    if (header) {
      meta["Game Code"] = header.gameCode;
      meta.Region = header.region;
      meta.Maker = header.makerCode;
      if (header.version !== 0) meta.Version = String(header.version);
    }
    return {
      data: rawData,
      filename: "dump.vb",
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
   * Internal-header summary, available with NO No-Intro database. The Virtual
   * Boy format has no stored checksum, so integrity is the structural
   * self-check: a valid header at file_size − 0x220 in a power-of-two ROM of
   * 128 KB – 2 MB. Null when no valid header is found (don't fabricate a
   * verdict over noise).
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const header = parseVirtualBoyRom(rawData);
    if (!header) return null;

    const rows: DumpSummaryCell[][] = [];
    if (header.title) rows.push(["Title", header.title]);
    rows.push(
      ["Game code", header.gameCode],
      ["Region", header.region],
      ["Maker", header.makerCode],
      ["Version", String(header.version)],
    );

    return {
      title: "Virtual Boy header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: true,
        message: "Header structurally valid (no internal checksum)",
      },
    };
  }
}
