import { useCallback, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import type {
  DumpResult,
  DeviceInfo,
  CartridgeInfo,
  DumpSummary,
  DumpSummaryCell,
  ResolvedConfigField,
} from "@/lib/types";
import { ConfigField } from "@/components/shared/config-field";
import { hexStr, formatBytes } from "@/lib/core/hashing";
import { saveFile } from "@/lib/core/file-save";
import { generateDumpReport } from "@/lib/core/dump-report";

type IconCell = Extract<DumpSummaryCell, { kind: "icon" }>;

/** The extension (including the dot) of a No-Intro rom filename, or undefined
 *  when it has none — e.g. "Game (USA).md" → ".md". */
function datExtension(romName: string | undefined): string | undefined {
  const m = romName?.match(/\.[^.]+$/);
  return m ? m[0] : undefined;
}

function IconCanvas({ cell }: { cell: IconCell }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const draw = (i: number) => {
      ctx.putImageData(
        new ImageData(cell.frames[i], cell.width, cell.height),
        0,
        0,
      );
    };
    draw(0);
    if (cell.frames.length <= 1) return;
    let i = 0;
    const id = window.setInterval(() => {
      i = (i + 1) % cell.frames.length;
      draw(i);
    }, cell.frameDurationMs ?? 320);
    return () => window.clearInterval(id);
  }, [cell]);
  return (
    <canvas
      ref={ref}
      width={cell.width}
      height={cell.height}
      aria-label={cell.alt}
      role={cell.alt ? "img" : undefined}
      className="block"
      style={{
        imageRendering: "pixelated",
        width: cell.width * cell.displayScale,
        height: cell.height * cell.displayScale,
      }}
    />
  );
}

interface CompleteStepProps {
  result: DumpResult;
  /**
   * Cartridge/config title, when one exists. Leave undefined for title-less
   * systems (e.g. NES) so the unverified-name fallback can engage — a parent
   * defaulting this to a placeholder string would mask it.
   */
  title?: string;
  /**
   * Title parsed from the dumped ROM's INTERNAL header (device-independent),
   * when the system has one. Preferred over {@link title} for naming an
   * UNVERIFIED dump, because it comes from the bytes rather than from a
   * driver/device-supplied filename. Undefined for systems without a header
   * title (SMS/GG, NES, …) or when the parent has no header title to offer;
   * the existing `title` → "(Unverified) <CRC32>" fallback then applies
   * unchanged. Never overrides the verified No-Intro name.
   */
  headerTitle?: string;
  fileExtension: string;
  deviceInfo: DeviceInfo | null;
  cartInfo: CartridgeInfo | null;
  systemDisplayName: string;
  /** Device supports re-detection without a full USB reconnect. */
  hotSwap: boolean;
  /** True when the dump output is save data, not a ROM (no verification DB applies). */
  saveOnly: boolean;
  /** Optional system-specific breakdown of the dump's contents. */
  summary?: DumpSummary | null;
  /**
   * Editable header fields for an unverified dump (NES 2.0 region/timing,
   * console, controller, …). Null/empty when none apply (verified dump or a
   * system with no editable header), in which case no editor is shown.
   */
  headerFields?: ResolvedConfigField[] | null;
  /** Called when the user edits a header field; keyed by field key. */
  onHeaderFieldChange?: (key: string, value: unknown) => void;
  /**
   * A heuristic over-dump trim the dump job pre-computed but did NOT apply.
   * When present, the completion screen offers it as an opt-in: checking the
   * box swaps the saved ROM (and the hashes/verification shown) for the trimmed
   * variant. Absent when the dump matched a DAT or no shorter size was found.
   */
  overdump?: {
    fullSize: number;
    trimmedSize: number;
    note: string;
    /** The trimmed size matched a No-Intro entry (a strong trim signal). */
    verifiedWhenTrimmed: boolean;
    trimmed: boolean;
    onToggle: (trimmed: boolean) => void;
  };
  /** Event-log sink, used to surface a failed save. */
  log: (message: string, level?: "info" | "warn" | "error") => void;
  /**
   * Suppress the trailing "unplug to dump another" / "swap and Scan" hint.
   * Set when the card is one of several in a list that owns its own continuation
   * affordance (the Retrode auto-load shows a single hint for the whole volume).
   */
  hideContinuationHint?: boolean;
}

export function CompleteStep({
  result,
  title,
  headerTitle,
  fileExtension,
  deviceInfo,
  cartInfo,
  systemDisplayName,
  hotSwap,
  saveOnly,
  summary,
  headerFields,
  onHeaderFieldChange,
  overdump,
  log,
  hideContinuationHint,
}: CompleteStepProps) {
  const verified = result.verification.matched;
  const verifiedName = result.verification.entry?.name;
  const integrityFailed = summary?.integrity?.ok === false;
  const integrityMsg = summary?.integrity?.message;

  // Three outcomes:
  //  - "ok" (green ✓): a No-Intro match, or a clean save-only dump.
  //  - "neutral" (ℹ): no verification database is loaded for this ROM's system,
  //    so we genuinely can't say verified/unverified — not a warning. We still
  //    surface the handler's internal-checksum result when it reports one.
  //  - "warn" (amber ?): a database IS loaded and the dump didn't match it, or
  //    a save-only integrity check failed.
  const noDatabase =
    !saveOnly && !verified && result.verification.databaseLoaded === false;
  const tone: "ok" | "neutral" | "warn" = saveOnly
    ? integrityFailed
      ? "warn"
      : "ok"
    : verified
      ? "ok"
      : noDatabase
        ? "neutral"
        : "warn";

  const headingText =
    tone === "ok"
      ? saveOnly
        ? "Complete"
        : "Verified"
      : tone === "neutral"
        ? "Not checked"
        : "Unverified";
  const noDatabaseDetail = integrityMsg
    ? `No verification database loaded · ${integrityMsg}`
    : "No verification database loaded for this system";
  const subText = saveOnly
    ? integrityFailed
      ? (integrityMsg ?? "Integrity check failed")
      : "Dump complete"
    : verified
      ? verifiedName
      : noDatabase
        ? noDatabaseDetail
        : "No match in verification database";

  // Unverified dumps from systems without cart titles still deserve a
  // distinctive filename: tag them with the system name and the content
  // CRC32 — e.g. "NES Famicom (Unverified) 1234ABCD" — so consecutive
  // unidentified dumps don't collide and the hash is recoverable from the
  // name (CRC32 is the 8-hex-digit identifier the verification world
  // quotes). `saveFile`'s shared sanitizer strips reserved characters like
  // the display name's "/" and tidies the whitespace.
  const unverifiedName = `${systemDisplayName} (Unverified) ${hexStr(result.hashes.crc32)}`;

  // Unverified stem, device-agnostic: prefer the title parsed from the ROM's
  // own internal header (when the parent could derive one) over the cartridge/
  // config `title` — the latter can be a driver/device-supplied filename (e.g.
  // the Retrode 2's synthesized volume name). Falls through to the CRC32 name
  // when neither is available, so no system loses its current filename.
  const unverifiedStem = headerTitle || title || unverifiedName;

  const baseName = verifiedName ?? unverifiedStem;
  // On a verified match, prefer the No-Intro DAT's own extension — it's the
  // canonical form for these exact (hash-matched) bytes, so it's authoritative
  // even when the detected system was wrong (e.g. a cart from another system
  // read as Genesis gets that system's extension, not ".gen"). Falls back to
  // the handler's extension when the DAT entry carries no filename.
  const verifiedExt =
    datExtension(result.verification.entry?.romName) ?? fileExtension;
  // Save-only systems (e.g. PS1 memory card) have no verification DB and
  // their handlers build a sensible date-stamped filename in `buildOutputFile`.
  // ROM systems use the header/cartridge title (or verified name when available).
  const romFilename =
    verifiedName !== undefined
      ? verifiedName + verifiedExt
      : saveOnly && result.rom
        ? result.rom.filename
        : unverifiedStem + fileExtension;
  const saveFilename = baseName + ".sav";

  const save = useCallback(
    (data: Uint8Array, name: string, extensions: string[]) => {
      saveFile(data, name, extensions).catch((e) =>
        log(`Couldn't save ${name}: ${(e as Error).message}`, "error"),
      );
    },
    [log],
  );

  const handleSaveReport = useCallback(() => {
    const report = generateDumpReport({
      result,
      deviceInfo,
      cartInfo,
      systemDisplayName,
      filename: romFilename,
      durationMs: result.durationMs,
    });
    const data = new TextEncoder().encode(report);
    save(data, baseName + ".txt", [".txt"]);
  }, [result, deviceInfo, cartInfo, systemDisplayName, romFilename, baseName, save]);

  const toneCard =
    tone === "ok"
      ? "border-primary/40 bg-primary/5"
      : tone === "neutral"
        ? "border-border bg-muted/20"
        : "border-chart-3/30 bg-chart-3/5";
  const toneBadge =
    tone === "ok"
      ? "bg-primary/20 text-primary"
      : tone === "neutral"
        ? "bg-muted text-muted-foreground"
        : "bg-chart-3/20 text-chart-3";
  const toneHeading =
    tone === "ok"
      ? "text-primary"
      : tone === "neutral"
        ? "text-foreground"
        : "text-chart-3";
  const glyph = tone === "ok" ? "\u2713" : tone === "neutral" ? "\u2139" : "?";

  return (
    <Card className={toneCard}>
      <CardContent className="flex flex-col gap-4 pt-5">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl ${toneBadge}`}
          >
            {glyph}
          </div>
          <div>
            <div className={`font-display font-bold ${toneHeading}`}>
              {headingText}
            </div>
            <div className="text-sm text-card-foreground">{subText}</div>
          </div>
        </div>

        {/* Hashes */}
        <div className="flex flex-col gap-1 font-mono text-xs">
          <div>
            <span className="text-muted-foreground">CRC32: </span>
            <span
              className={
                tone === "ok" ? "text-primary" : "text-card-foreground"
              }
            >
              {hexStr(result.hashes.crc32)}
            </span>
          </div>
          <div className="break-all">
            <span className="text-muted-foreground">SHA-1: </span>
            <span
              className={
                tone === "ok" ? "text-primary" : "text-card-foreground"
              }
            >
              {result.hashes.sha1}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">Size: </span>
            <span className="text-card-foreground">
              {formatBytes(result.hashes.size)}
            </span>
          </div>
        </div>

        {/* Heuristic over-dump trim — opt-in, never applied silently. Checking
            the box swaps the saved ROM (and the hashes above) for the trimmed
            variant. A No-Intro match on the trimmed size is a strong signal; a
            geometry-only guess is offered with a caveat. */}
        {overdump && (
          <label className="flex items-start gap-2 rounded-md border border-chart-3/40 bg-chart-3/5 px-3 py-2 text-xs text-card-foreground">
            <Checkbox
              className="mt-0.5"
              checked={overdump.trimmed}
              onCheckedChange={(v) => overdump.onToggle(v === true)}
            />
            <span>
              Trim possible over-dump: {formatBytes(overdump.fullSize)} →{" "}
              {formatBytes(overdump.trimmedSize)}
              <span className="block text-[11px] text-muted-foreground">
                {overdump.verifiedWhenTrimmed
                  ? `The trimmed size matches a No-Intro entry (${overdump.note}). Recommended.`
                  : `Heuristic — no database match confirms it (${overdump.note}). The full dump is kept unless you check this.`}
              </span>
            </span>
          </label>
        )}

        {!verified && !saveOnly && result.verification.suggestions && (
          <ul className="list-inside list-disc text-[11px] text-muted-foreground">
            {result.verification.suggestions.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        )}

        {summary && (
          <div className="flex flex-col gap-2">
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
              {summary.title}
            </div>
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full text-xs">
                <thead className="bg-muted/50 text-[10px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    {summary.columns.map((c, i) => (
                      <th
                        key={i}
                        className={`px-3 py-1.5 font-normal ${
                          summary.rightAlignColumns?.includes(i)
                            ? "text-right"
                            : "text-left"
                        }`}
                      >
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {summary.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((cell, j) => {
                        const mono = summary.monoColumns?.includes(j) ?? false;
                        const muted =
                          summary.mutedColumns?.includes(j) ?? false;
                        const right =
                          summary.rightAlignColumns?.includes(j) ?? false;
                        return (
                          <td
                            key={j}
                            className={`px-3 py-1 ${mono ? "font-mono" : ""} ${muted ? "text-muted-foreground" : ""} ${right ? "text-right" : ""}`}
                          >
                            {typeof cell === "string" ? (
                              cell
                            ) : (
                              <IconCanvas cell={cell} />
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {summary.footer && (
              <div className="text-[11px] text-muted-foreground">
                {summary.footer}
              </div>
            )}
          </div>
        )}

        {/* Header editor — unverified dumps only (the DB supplies these on a
            match). Edits rewrite the saved file's header; hashes are unaffected. */}
        {!verified &&
          !saveOnly &&
          headerFields &&
          headerFields.length > 0 &&
          onHeaderFieldChange && (
            <div className="flex flex-col gap-2">
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                NES 2.0 Header
              </div>
              <p className="text-[11px] text-muted-foreground">
                No database match — set any fields the cartridge can't report.
                They're written into the saved file's header and don't change
                the dump's hashes.
              </p>
              <div className="grid grid-cols-2 gap-3">
                {headerFields.map((field) => (
                  <ConfigField
                    key={field.key}
                    field={field}
                    onChange={(v) => onHeaderFieldChange(field.key, v)}
                  />
                ))}
              </div>
            </div>
          )}

        {/* Actions */}
        <div className="flex flex-wrap gap-2">
          {result.rom && (
            <Button
              size="sm"
              onClick={() =>
                save(
                  result.rom!.data,
                  romFilename,
                  result.rom!.acceptExtensions ?? [
                    result.rom!.filename.match(/\.[^.]+$/)?.[0] ?? ".bin",
                  ],
                )
              }
            >
              {result.rom.actionLabel ?? (saveOnly ? "Save File" : "Save ROM")}
            </Button>
          )}
          {result.save && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => save(result.save!.data, saveFilename, [".sav"])}
            >
              Save SRAM
            </Button>
          )}
          {!saveOnly && (
            <Button variant="outline" size="sm" onClick={handleSaveReport}>
              Save Report
            </Button>
          )}
        </div>

        {!hideContinuationHint && !hotSwap && (
          <p className="text-[11px] text-muted-foreground">
            {saveOnly
              ? `Disconnect the ${deviceInfo?.deviceName ?? "device"} from USB to back up another save.`
              : `To dump another cartridge, unplug the ${deviceInfo?.deviceName ?? "device"} from USB, swap the cartridge, then plug it back in.`}
          </p>
        )}
        {!hideContinuationHint && hotSwap && (
          <p className="text-[11px] text-muted-foreground">
            Swap the cartridge and click Scan to back up another.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
