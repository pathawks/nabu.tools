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
import { crc32, sha1Hex, sha256Hex, formatBytes } from "@/lib/core/hashing";
import { GBA_HEADER, parseGBAHeader } from "./gba-header";

const GBA_FIXED_VALUE = 0x96;

// Common GBA ROM sizes
const GBA_ROM_SIZES = [
  1 * 1024 * 1024, //  1 MB
  2 * 1024 * 1024, //  2 MB
  4 * 1024 * 1024, //  4 MB
  8 * 1024 * 1024, //  8 MB
  16 * 1024 * 1024, // 16 MB
  32 * 1024 * 1024, // 32 MB
];

export class GBASystemHandler implements SystemHandler {
  readonly systemId = "gba" as const;
  readonly displayName = "Game Boy Advance";
  readonly fileExtension = ".gba";

  getConfigFields(
    currentValues: ConfigValues,
    autoDetected?: CartridgeInfo,
  ): ResolvedConfigField[] {
    const fields: ResolvedConfigField[] = [];
    const detected = autoDetected != null;

    // Options first — ROM size and save type
    const romSize =
      (currentValues.romSizeBytes as number) ??
      autoDetected?.romSize ??
      16 * 1024 * 1024;
    fields.push({
      key: "romSizeBytes",
      label: "ROM Size",
      type: "select",
      value: romSize,
      options: GBA_ROM_SIZES.map((s) => ({ value: s, label: formatBytes(s) })),
      group: "options",
      order: 0,
    });

    if (detected && autoDetected.title) {
      fields.push({
        key: "title",
        label: "Game Title",
        type: "readonly",
        value: autoDetected.title,
        autoDetected: true,
        group: "cartridge",
        order: 10,
      });
    }

    if (detected && autoDetected.meta?.gameCode) {
      fields.push({
        key: "gameCode",
        label: "Game Code",
        type: "readonly",
        value: autoDetected.meta.gameCode as string,
        autoDetected: true,
        group: "cartridge",
        order: 11,
      });
    }

    return fields;
  }

  validate(values: ConfigValues): ValidationResult {
    const romSize = values.romSizeBytes as number;
    if (!romSize || romSize <= 0) {
      return {
        valid: false,
        errors: [
          {
            field: "romSizeBytes",
            message: "ROM size is required.",
            code: "NO_ROM_SIZE",
            severity: "error",
          },
        ],
      };
    }
    return { valid: true };
  }

  buildReadConfig(values: ConfigValues): ReadConfig {
    return {
      systemId: "gba",
      params: {
        romSizeBytes: values.romSizeBytes as number,
      },
    };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    return {
      data: rawData,
      filename: `dump.gba`,
      mimeType: "application/octet-stream",
      meta: {
        Format: "Game Boy Advance",
      },
    };
  }

  async computeHashes(rawData: Uint8Array): Promise<VerificationHashes> {
    const [sha1, sha256] = await Promise.all([
      sha1Hex(rawData),
      sha256Hex(rawData),
    ]);
    return { crc32: crc32(rawData), sha1, sha256, size: rawData.length };
  }

  headerTitle(content: Uint8Array): string | undefined {
    const title = parseGBAHeader(content)?.title.trim();
    return title ? title : undefined;
  }

  /**
   * Internal-header self-check, available with NO No-Intro database. The GBA
   * header carries an 8-bit checksum over bytes 0xA0..0xBC; a clean dump's
   * recomputed checksum equals the stored value. Surfaced as a neutral
   * integrity result, never a No-Intro "verified". Gated on the 0x96 fixed
   * marker at 0xB2 so we don't fabricate fields over noise; a marked-but-
   * corrupt header still summarizes, with integrity reporting the mismatch.
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    if (
      rawData.length < 0xc0 ||
      rawData[GBA_HEADER.FIXED_96H] !== GBA_FIXED_VALUE
    ) {
      return null;
    }
    const header = parseGBAHeader(rawData);
    if (!header) return null;

    const rows: [string, string][] = [];
    const title = header.title.trim();
    if (title) rows.push(["Title", title]);
    if (header.gameCode) rows.push(["Game Code", header.gameCode]);
    rows.push(["Region", header.region]);
    rows.push(["Version", `1.${header.version}`]);
    rows.push([
      "Header Checksum",
      `0x${header.headerChecksum.toString(16).toUpperCase().padStart(2, "0")}`,
    ]);

    return {
      title: "GBA header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: header.headerChecksumValid,
        message: header.headerChecksumValid
          ? "Header checksum consistent"
          : "GBA internal checksum mismatch",
      },
    };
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
        "Verify ROM size. GBA ROMs can be auto-detected by reading until 0xFF padding.",
      ],
    };
  }
}
