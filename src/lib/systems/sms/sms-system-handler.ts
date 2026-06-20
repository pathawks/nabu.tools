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
import {
  detectHeader,
  detectAltHeader,
  regionName,
  smsChecksum,
  trimSms,
} from "./sms-rom";
import { parseSmsHeader } from "./sms-header";

/**
 * Sega Master System / Game Gear. Same 8-bit cartridge bus — the Retrode reads
 * both identically — so one handler drives both, parameterized by systemId
 * ("sms" -> Master System / .sms; "gg" -> Game Gear / .gg). ROMs are raw
 * binaries whose only "header" is the INTERNAL "TMR SEGA" block embedded in the
 * ROM, so — like SNES/GBA, unlike NES — the No-Intro hash is over the whole
 * (trimmed) ROM with no external-header splice. Over-dump trimming is offered
 * post-dump via suggestTrim (see sms-rom.ts trimSms); this handler validates
 * and packages the bytes. The internal Sega checksum
 * is advisory only (GG/JP carts routinely ship a wrong one) and never a match
 * key — verification is by SHA-1 over the trimmed content.
 */
export class SMSSystemHandler implements SystemHandler {
  readonly systemId: "sms" | "gg";
  readonly displayName: string;
  readonly fileExtension: string;

  constructor(systemId: "sms" | "gg") {
    this.systemId = systemId;
    this.displayName = systemId === "gg" ? "Game Gear" : "Master System";
    this.fileExtension = systemId === "gg" ? ".gg" : ".sms";
  }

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
    const { data, note } = trimSms(content);
    return data.length < content.length
      ? { size: data.length, note: note ?? "heuristic over-dump trim" }
      : null;
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: this.systemId, params: {} };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const meta: Record<string, string> = { Format: this.displayName };
    const header = detectHeader(rawData);
    if (header) {
      meta.Region = regionName(header.region);
      const computed = smsChecksum(rawData, header.sizeCode);
      meta.Checksum =
        `0x${header.checksum.toString(16).toUpperCase().padStart(4, "0")}` +
        (computed === header.checksum ? " (ok)" : " (advisory mismatch)");
    } else if (detectAltHeader(rawData)) {
      meta.Mapper = "Alternate ($7FE0)";
    }
    return {
      data: rawData,
      filename: `dump${this.fileExtension}`,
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
        "No No-Intro match. If this is an over-dump, the tail may still " +
          `mirror earlier data — try trimming, or import the ${this.displayName} DAT.`,
      ],
    };
  }

  /**
   * Internal "TMR SEGA" header summary, available with NO No-Intro database.
   * Surfaces the product code, region/console type, version, and declared ROM
   * size from the header (located by auto-detection across $7FF0/$3FF0/$1FF0),
   * and an integrity verdict from the stored 16-bit checksum recomputed over the
   * size code's range. Null when no header signature is present (don't fabricate
   * fields over noise). The checksum is advisory in practice — many GG / JP carts
   * ship a wrong value — but a mismatch is still the only DB-free consistency
   * signal we can offer, so it gates `integrity.ok`.
   */
  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const header = parseSmsHeader(rawData);
    if (!header) return null;

    const rows: [string, string][] = [
      ["Console", header.console],
      ["Product code", header.productCode.toString()],
      ["Region", header.regionDescription],
    ];
    if (header.version !== 0) {
      rows.push(["Version", header.version.toString()]);
    }
    if (header.romSizeBytes != null) {
      rows.push(["ROM size", `${header.romSizeBytes / 1024} KB`]);
    }
    rows.push([
      "Header location",
      `0x${header.headerOffset.toString(16).toUpperCase().padStart(4, "0")}`,
    ]);
    rows.push([
      "Checksum",
      `0x${header.storedChecksum.toString(16).toUpperCase().padStart(4, "0")}`,
    ]);

    return {
      title: `${header.console} header`,
      columns: ["Field", "Value"],
      monoColumns: [1],
      rows,
      integrity: header.checksumValid
        ? { ok: true, message: "Internal checksum consistent" }
        : {
            ok: false,
            message: `${this.displayName} internal checksum mismatch`,
          },
    };
  }
}
