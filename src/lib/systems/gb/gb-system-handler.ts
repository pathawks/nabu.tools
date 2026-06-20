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
import { crc32, sha1Hex, sha256Hex, formatBytes } from "@/lib/core/hashing";
import { parseGBHeader } from "./gb-header";

const hex2 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;
const hex4 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;

export class GBSystemHandler implements SystemHandler {
  readonly systemId: string;
  readonly displayName: string;
  readonly fileExtension: string;

  constructor(variant: "gb" | "gbc" = "gb") {
    this.systemId = variant;
    this.displayName = variant === "gbc" ? "Game Boy Color" : "Game Boy";
    this.fileExtension = variant === "gbc" ? ".gbc" : ".gb";
  }

  getConfigFields(
    currentValues: ConfigValues,
    autoDetected?: CartridgeInfo,
  ): ResolvedConfigField[] {
    const fields: ResolvedConfigField[] = [];
    const detected = autoDetected != null;

    // Options first — ROM size and save
    const romSize = (currentValues.romSizeBytes as number) ?? autoDetected?.romSize ?? 32768;
    fields.push({
      key: "romSizeBytes",
      label: "ROM Size",
      type: "select",
      value: romSize,
      autoDetected: detected,
      options: [32768, 65536, 131072, 262144, 524288, 1048576, 2097152, 4194304].map((s) => ({
        value: s,
        label: formatBytes(s),
      })),
      group: "options",
      order: 0,
    });

    const hasSave = autoDetected?.saveSize ? autoDetected.saveSize > 0 : false;
    const saveSize = autoDetected?.saveSize ?? 0;

    if (hasSave) {
      fields.push({
        key: "backupSave",
        label: "Backup save data",
        type: "checkbox",
        value: (currentValues.backupSave as boolean) ?? true,
        group: "options",
        order: 1,
        helpText: `${formatBytes(saveSize)} ${autoDetected?.saveType ?? "SRAM"}`,
      });
    }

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

    if (detected && autoDetected.mapper) {
      fields.push({
        key: "mbc",
        label: "Cart Type",
        type: "readonly",
        value: `${autoDetected.mapper.name}`,
        autoDetected: true,
        group: "cartridge",
        order: 11,
        helpText: autoDetected.meta?.cartTypeName as string | undefined,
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
          { field: "romSizeBytes", message: "ROM size is required.", code: "NO_ROM_SIZE", severity: "error" },
        ],
      };
    }
    return { valid: true };
  }

  buildReadConfig(values: ConfigValues): ReadConfig {
    return {
      systemId: this.systemId,
      params: {
        romSizeBytes: values.romSizeBytes as number,
        saveSizeBytes: values.backupSave ? (values.saveSizeBytes as number ?? 0) : 0,
        backupSave: values.backupSave as boolean ?? false,
        mbcType: values.mbcType as string | undefined,
      },
    };
  }

  /**
   * Title parsed from the cartridge header at 0x134 (parseGBHeader stops at the
   * null terminator and drops non-printable bytes). GB titles are space-padded
   * within their fixed window, so we trim for a clean filename stem and return
   * undefined when no header is present or the title is blank. Serves both gb
   * and gbc; saveFile sanitizes reserved chars downstream.
   */
  headerTitle(content: Uint8Array): string | undefined {
    const title = parseGBHeader(content)?.title.trim();
    return title ? title : undefined;
  }

  /**
   * Cartridge-header self-check, available with NO No-Intro database. The GB
   * header carries an 8-bit checksum over 0x134-0x14C; a clean dump satisfies
   * the fold (acc = acc - byte - 1, seed 0). Integrity is keyed on that header
   * checksum (the only field guaranteed to cover a fixed range). The global
   * checksum is surfaced for context but not used as the integrity verdict —
   * an over-/under-dump trivially fails it while the header is still pristine.
   * Null when no header is present (don't fabricate fields over noise). Serves
   * both gb and gbc systemIds.
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const h = parseGBHeader(rawData);
    if (!h) return null;

    const rows: DumpSummaryCell[][] = [
      ["Title", h.title || "(none)"],
      ["Region", h.region],
      ["Cart type", `${h.cartTypeName} (${hex2(h.cartType)})`],
      ["ROM size", formatBytes(h.romSize)],
      ["RAM size", h.ramSize > 0 ? formatBytes(h.ramSize) : "None"],
      ["SGB support", h.isSGB ? "Yes" : "No"],
      ["CGB support", h.cgbSupport],
      ["Version", String(h.version)],
      [
        "Header checksum",
        `${hex2(h.headerChecksum)}${h.headerChecksumValid ? " (ok)" : " (mismatch)"}`,
      ],
      [
        "Global checksum",
        `${hex4(h.globalChecksum)}${h.globalChecksumValid ? " (ok)" : " (mismatch)"}`,
      ],
    ];

    return {
      title: "Game Boy header",
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: {
        ok: h.headerChecksumValid,
        message: h.headerChecksumValid
          ? "Header checksum valid"
          : "Game Boy header checksum mismatch",
      },
    };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    // GB/GBC ROMs are raw — no header to prepend
    return {
      data: rawData,
      filename: `dump${this.fileExtension}`,
      mimeType: "application/octet-stream",
      meta: {
        Format: this.displayName,
      },
    };
  }

  async computeHashes(rawData: Uint8Array): Promise<VerificationHashes> {
    const [sha1, sha256] = await Promise.all([sha1Hex(rawData), sha256Hex(rawData)]);
    return { crc32: crc32(rawData), sha1, sha256, size: rawData.length };
  }

  verify(hashes: VerificationHashes, db: VerificationDB | null): VerificationResult {
    if (!db) return { matched: false, confidence: "none" };
    const entry = db.lookup(hashes);
    if (entry) return { matched: true, entry, confidence: "exact" };
    return {
      matched: false,
      confidence: "none",
      suggestions: ["Clean the cartridge contacts and re-dump."],
    };
  }
}
