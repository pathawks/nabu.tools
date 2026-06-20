import { useMemo, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { CompleteStep } from "@/components/wizard/complete-step";
import type { ConfigValues, DeviceInfo, DumpResult } from "@/lib/types";
import type { RetrodeDump } from "@/hooks/use-retrode2";

/**
 * One cartridge's slot in the Retrode auto-load list. Owns the per-ROM
 * completion state (heuristic-trim toggle + header edits) and derives the same
 * edited-result / summary / header-title view App's single-dump flow does, then
 * renders a {@link CompleteStep}. Pre-completion states render a compact row.
 *
 * Self-contained per ROM so several can sit side by side without sharing the
 * trim/header state that, in the single-dump path, lives in App.
 */
export function RetrodeRomCard({
  dump,
  deviceInfo,
  log,
}: {
  dump: RetrodeDump;
  deviceInfo: DeviceInfo | null;
  log: (message: string, level?: "info" | "warn" | "error") => void;
}) {
  const [useTrimmed, setUseTrimmed] = useState(false);
  const [headerOverrides, setHeaderOverrides] = useState<ConfigValues>({});

  const handler = dump.handler;
  const baseResult = dump.result;

  // Memory-card-style systems (N64 Controller Pak) have no No-Intro database;
  // like the PS1 memory card they're "save-only" so the completion screen's
  // heading is driven by the internal-checksum integrity (summarizeDump),
  // not by a ROM verification match.
  const saveOnly = handler?.systemId === "n64_controller_pak";

  // Heuristic over-dump trim (opt-in) + NES-2.0 header edits, applied on top of
  // the dumped bytes — mirrors App.editedResult for the single-dump flow.
  const editedResult = useMemo<DumpResult | undefined>(() => {
    let result = baseResult;
    if (!result) return result;
    if (useTrimmed && result.trimSuggestion) {
      const t = result.trimSuggestion;
      result = {
        ...result,
        rom: t.rom,
        hashes: t.hashes,
        verification: t.verification,
      };
    }
    if (
      !result.rom ||
      result.verification.matched ||
      !handler?.applyHeaderOverrides ||
      Object.keys(headerOverrides).length === 0
    ) {
      return result;
    }
    const data = handler.applyHeaderOverrides(result.rom.data, headerOverrides);
    return {
      ...result,
      rom: {
        ...result.rom,
        data,
        meta: { ...result.rom.meta, ...(handler.headerMeta?.(data) ?? {}) },
      },
    };
  }, [baseResult, handler, headerOverrides, useTrimmed]);

  const romData = editedResult?.rom?.data;
  const dumpSummary = useMemo(
    () => (romData ? (handler?.summarizeDump?.(romData) ?? null) : null),
    [handler, romData],
  );
  const headerTitle = useMemo(
    () => (romData ? handler?.headerTitle?.(romData) : undefined),
    [handler, romData],
  );
  const headerFields = useMemo(() => {
    if (!baseResult?.rom || baseResult.verification.matched) return null;
    const fields = handler?.getHeaderFields?.(
      baseResult.rom.data,
      headerOverrides,
    );
    return fields && fields.length > 0 ? fields : null;
  }, [baseResult, handler, headerOverrides]);

  const heading = (
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="truncate font-mono text-card-foreground">
        {dump.title || dump.name}
      </span>
      <span className="shrink-0 text-muted-foreground">{dump.label}</span>
    </div>
  );

  // Pre-completion states render a compact row, not a full card.
  if (dump.state !== "done" || !editedResult || !handler || !baseResult) {
    return (
      <div className="flex flex-col gap-1.5 rounded-md border border-border p-3">
        {heading}
        {dump.state === "pending" && (
          <span className="text-[11px] text-muted-foreground">Queued…</span>
        )}
        {dump.state === "dumping" && (
          <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            Reading…
            {dump.progress
              ? ` ${Math.round(dump.progress.fraction * 100)}%`
              : ""}
          </span>
        )}
        {dump.state === "unsupported" && (
          <span className="flex items-start gap-1 text-[11px] text-muted-foreground">
            <TriangleAlert className="mt-px size-3 shrink-0 text-chart-3" />
            The file is on the volume, but nabu has no {dump.label} validator —
            it can&apos;t check or name this dump.
          </span>
        )}
        {dump.state === "error" && (
          <span className="flex items-start gap-1 text-[11px] text-chart-3">
            <TriangleAlert className="mt-px size-3 shrink-0" />
            {dump.error ?? "Dump failed."}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {heading}
      <CompleteStep
        result={editedResult}
        // No config title: the Retrode filename must not feed the naming layer;
        // the output name comes from the header parse / CRC fallback.
        headerTitle={headerTitle}
        fileExtension={handler.fileExtension}
        deviceInfo={deviceInfo}
        cartInfo={dump.cartInfo ?? null}
        systemDisplayName={handler.displayName}
        hotSwap={false}
        saveOnly={saveOnly}
        summary={dumpSummary}
        headerFields={headerFields}
        onHeaderFieldChange={(key, value) =>
          setHeaderOverrides((prev) => ({ ...prev, [key]: value }))
        }
        overdump={
          baseResult.trimSuggestion
            ? {
                fullSize: baseResult.hashes.size,
                trimmedSize: baseResult.trimSuggestion.size,
                note: baseResult.trimSuggestion.note,
                verifiedWhenTrimmed:
                  baseResult.trimSuggestion.verification.matched,
                trimmed: useTrimmed,
                onToggle: setUseTrimmed,
              }
            : undefined
        }
        log={log}
        hideContinuationHint
      />
    </div>
  );
}
