import { useMemo, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Download,
  RotateCcw,
  Settings,
  TriangleAlert,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfigField } from "@/components/shared/config-field";
import { saveFile } from "@/lib/core/file-save";
import { RetrodeRomCard } from "@/components/wizard/retrode-rom-card";
import type { ConfigValues, DeviceInfo, ResolvedConfigField } from "@/lib/types";
import type { Retrode2Driver } from "@/lib/drivers/retrode2/retrode2-driver";
import type { RetrodeDump } from "@/hooks/use-retrode2";
import {
  buildConfigFields,
  defaultRetrodeCfg,
  parseRetrodeCfg,
  RETRODE2_CONFIG_FILENAME,
  serializeRetrodeCfg,
  type RetrodeCfg,
} from "@/lib/drivers/retrode2/retrode2-config";
import { firmwareStatus } from "@/lib/drivers/retrode2/retrode2-firmware";

interface Retrode2PanelProps {
  driver: Retrode2Driver;
  deviceInfo: DeviceInfo | null;
  /** One entry per ROM on the volume, auto-loaded on connect + on change. */
  dumps: RetrodeDump[];
  /** True while (re)scanning + dumping the volume. */
  scanning: boolean;
  /** ROM files beyond the auto-load cap (>0 ⇒ likely the wrong folder). */
  hiddenCount: number;
  /** Force a re-scan + re-dump now. */
  onReload: () => void;
  onDisconnect: () => void;
  log: (message: string, level?: "info" | "warn" | "error") => void;
}

/**
 * Screen for a mounted Retrode 2. The Retrode synthesizes ROM/save files onto a
 * FAT volume; on connect (and whenever the volume changes) every ROM is
 * auto-loaded — no Start button. One screen: the device's RETRODE.CFG settings
 * on top (read-only; the volume is read-only through the browser, so edits are
 * DOWNLOADED on the Configure screen to copy onto the device), then a result
 * card per cartridge underneath.
 */
export function Retrode2Panel({
  driver,
  deviceInfo,
  dumps,
  scanning,
  hiddenCount,
  onReload,
  onDisconnect,
  log,
}: Retrode2PanelProps) {
  const [view, setView] = useState<"main" | "config">("main");

  const fwStatus = deviceInfo
    ? firmwareStatus(deviceInfo.firmwareVersion)
    : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between text-sm">
        <span className="text-muted-foreground">
          {deviceInfo?.deviceName ?? "Retrode 2"}
          {deviceInfo?.firmwareVersion &&
            deviceInfo.firmwareVersion !== "unknown" && (
              <span className="ml-1 text-muted-foreground/50">
                firmware {deviceInfo.firmwareVersion}
              </span>
            )}
        </span>
        <Button variant="outline" size="sm" onClick={onDisconnect}>
          Disconnect
        </Button>
      </div>

      {fwStatus?.outdatedNote && (
        <div className="flex gap-2 rounded-md border border-chart-3/40 bg-chart-3/5 px-3 py-2 text-xs text-chart-3">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{fwStatus.outdatedNote}</span>
        </div>
      )}

      {view === "config" ? (
        <ConfigEditor
          driver={driver}
          log={log}
          onBack={() => setView("main")}
        />
      ) : (
        <>
          <DeviceSettings driver={driver} onEditConfig={() => setView("config")} />
          <RomResults
            dumps={dumps}
            scanning={scanning}
            hiddenCount={hiddenCount}
            onReload={onReload}
            deviceInfo={deviceInfo}
            log={log}
          />
        </>
      )}
    </div>
  );
}

/**
 * Group a parsed config's GUI fields by section, in file order within each
 * group — shared by the read-only landing summary and the editable Configure
 * screen so both show the same fields in the same order.
 *
 * Note: per-option firmware history (which version introduced/renamed each key)
 * lives in `retrode2-firmware.ts` (`firmwareForOption`) and is intentionally NOT
 * surfaced here — it's developer trivia, not something a user editing their
 * config needs. The functional help text comes from the field descriptors.
 */
function groupConfigFields(
  cfg: RetrodeCfg | null,
): [string, ResolvedConfigField[]][] {
  if (!cfg) return [];
  const map = new Map<string, ResolvedConfigField[]>();
  for (const f of buildConfigFields(cfg)) {
    const g = f.group ?? "Other";
    (map.get(g) ?? map.set(g, []).get(g)!).push(f);
  }
  for (const list of map.values())
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return [...map.entries()];
}

/** A config value rendered for the read-only summary (option label, On/Off, …). */
function displayConfigValue(f: ResolvedConfigField): string {
  if (f.type === "checkbox") return f.value ? "On" : "Off";
  if (f.type === "select" && f.options) {
    return (
      f.options.find((o) => String(o.value) === String(f.value))?.label ??
      String(f.value)
    );
  }
  const s = String(f.value ?? "");
  return s === "" ? "—" : s;
}

/** One label → value row in the read-only settings summary. `alert` flags a
 *  value that could interfere with a clean dump (a non-auto override). */
function SettingRow({
  field,
  alert,
}: {
  field: ResolvedConfigField;
  alert?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt
        className={`truncate ${alert ? "text-chart-3" : "text-muted-foreground"}`}
      >
        {field.label}
      </dt>
      <dd
        className={`flex shrink-0 items-center gap-1 font-mono ${
          alert ? "font-semibold text-chart-3" : "text-card-foreground"
        }`}
      >
        {alert && <TriangleAlert className="size-3" />}
        {displayConfigValue(field)}
      </dd>
    </div>
  );
}

/** RETRODE.CFG keys that can interfere with a clean dump — shown even when the
 *  settings summary is collapsed, and pulled to the top (in this order) when
 *  expanded. Forced detection/size/mapping override auto-detection; SNES
 *  overdump correction rewrites the dump on the device; Genesis SRAM width must
 *  match the cart. */
const DUMP_AFFECTING_KEYS = [
  "forcesystem",
  "forcesize",
  "forcemapper",
  "snesoverdump",
  "segasram16bit",
];

/** The "won't interfere" value for a dump-affecting key (its auto/off default):
 *  a value differing from this is highlighted. Keys absent here (e.g.
 *  segaSram16bit, which has no neutral — the width must match the cart) are
 *  shown in the dump group but never flagged. */
const NEUTRAL_VALUE: Record<string, string | number | boolean> = {
  forcesystem: "auto",
  forcesize: 0,
  forcemapper: 0,
  snesoverdump: false,
};

function isInterfering(f: ResolvedConfigField): boolean {
  const neutral = NEUTRAL_VALUE[f.key.toLowerCase()];
  if (neutral === undefined) return false;
  if (typeof neutral === "string")
    return String(f.value).toLowerCase() !== neutral;
  if (typeof neutral === "boolean") return Boolean(f.value) !== neutral;
  return Number(f.value) !== neutral;
}

function DeviceSettings({
  driver,
  onEditConfig,
}: {
  driver: Retrode2Driver;
  onEditConfig: () => void;
}) {
  const hasConfig = driver.config !== null;
  const [expanded, setExpanded] = useState(false);

  // The current RETRODE.CFG settings, grouped, for a compact READ-ONLY summary.
  // Editing lives behind "Configure…" (a download, since the volume is
  // read-only through the browser).
  const settingGroups = useMemo(
    () => groupConfigFields(driver.config),
    [driver.config],
  );

  // Split the dump-affecting overrides out from the rest: collapsed view shows
  // only these (in DUMP_AFFECTING_KEYS order); expanded view shows them first
  // (under "Dump settings") then the remaining grouped settings.
  const { dumpFields, otherGroups } = useMemo(() => {
    const all = settingGroups.flatMap(([, fields]) => fields);
    const dumpFields = DUMP_AFFECTING_KEYS.map((k) =>
      all.find((f) => f.key.toLowerCase() === k),
    ).filter((f): f is ResolvedConfigField => f !== undefined);
    const otherGroups = settingGroups
      .map(
        ([g, fields]) =>
          [
            g,
            fields.filter(
              (f) => !DUMP_AFFECTING_KEYS.includes(f.key.toLowerCase()),
            ),
          ] as [string, ResolvedConfigField[]],
      )
      .filter(([, fields]) => fields.length > 0);
    return { dumpFields, otherGroups };
  }, [settingGroups]);

  return (
    <>
      {/* Current device settings — read-only; edit on the Configure screen */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between text-sm uppercase tracking-wider text-muted-foreground">
            <span className="flex items-center gap-2">
              <Settings className="size-4" /> Device settings
            </span>
            <Button
              variant="outline"
              size="sm"
              className="text-foreground"
              onClick={onEditConfig}
              disabled={!hasConfig}
            >
              Configure…
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {hasConfig ? (
            <div className="flex flex-col gap-4">
              {/* Dump-affecting overrides: always visible, top of the list. */}
              {dumpFields.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {expanded && (
                    <h3 className="text-[10px] uppercase tracking-widest text-muted-foreground/70">
                      Dump settings
                    </h3>
                  )}
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    {dumpFields.map((f) => (
                      <SettingRow key={f.key} field={f} alert={isInterfering(f)} />
                    ))}
                  </dl>
                </div>
              ) : (
                !expanded && (
                  <span className="text-xs text-muted-foreground">
                    No dump-affecting overrides on this firmware — expand to see
                    all settings.
                  </span>
                )
              )}

              {/* Everything else, only when expanded. */}
              {expanded &&
                otherGroups.map(([group, fields]) => (
                  <div key={group} className="flex flex-col gap-1.5">
                    <h3 className="text-[10px] uppercase tracking-widest text-muted-foreground/70">
                      {group}
                    </h3>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                      {fields.map((f) => (
                        <SettingRow key={f.key} field={f} />
                      ))}
                    </dl>
                  </div>
                ))}

              <button
                type="button"
                onClick={() => setExpanded((e) => !e)}
                className="flex items-center gap-1 self-start text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {expanded ? (
                  <ChevronUp className="size-3" />
                ) : (
                  <ChevronDown className="size-3" />
                )}
                {expanded ? "Show fewer settings" : "Show all settings"}
              </button>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">
              No RETRODE.CFG found on the volume.
            </span>
          )}
        </CardContent>
      </Card>
    </>
  );
}

/** The dumped ROM(s) on the volume — one card each, auto-loaded. */
function RomResults({
  dumps,
  scanning,
  hiddenCount,
  onReload,
  deviceInfo,
  log,
}: {
  dumps: RetrodeDump[];
  scanning: boolean;
  hiddenCount: number;
  onReload: () => void;
  deviceInfo: DeviceInfo | null;
  log: (message: string, level?: "info" | "warn" | "error") => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between text-sm uppercase tracking-wider text-muted-foreground">
        <span className="flex items-center gap-2">
          Cartridges
          {scanning && (
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          )}
        </span>
        <Button
          variant="outline"
          size="sm"
          className="text-foreground"
          title="Re-scan the volume"
          onClick={onReload}
          disabled={scanning}
        >
          <RotateCcw className="mr-1 size-3.5" /> Reload
        </Button>
      </div>

      {hiddenCount > 0 && (
        <div className="flex gap-2 rounded-md border border-chart-3/40 bg-chart-3/5 px-3 py-2 text-xs text-chart-3">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Found {dumps.length + hiddenCount} ROM files — more than a Retrode
            holds. Showing the first {dumps.length}. If this isn&apos;t your
            Retrode&apos;s drive, Disconnect and pick the right folder.
          </span>
        </div>
      )}

      {dumps.length === 0 ? (
        <span className="text-xs text-muted-foreground">
          {scanning
            ? "Scanning the volume…"
            : "No cartridge files found on the volume."}
        </span>
      ) : (
        dumps.map((d) => (
          // Key by name + load generation: a re-dump (same filename, new bytes)
          // remounts the card so stale trim/header edits can't carry over.
          <RetrodeRomCard
            key={`${d.name}:${d.loadId}`}
            dump={d}
            deviceInfo={deviceInfo}
            log={log}
          />
        ))
      )}

      <p className="text-[11px] text-muted-foreground">
        Swap a cartridge — or copy a new RETRODE.CFG onto the volume — and the
        list reloads automatically.
      </p>
    </div>
  );
}

function ConfigEditor({
  driver,
  log,
  onBack,
}: {
  driver: Retrode2Driver;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  onBack: () => void;
}) {
  const cfg = driver.config;
  const [values, setValues] = useState<ConfigValues>(() => ({
    ...(cfg?.values ?? {}),
  }));
  const [saving, setSaving] = useState(false);

  // Field structure (stable); each field's displayed value comes from `values`.
  const groups = useMemo(() => groupConfigFields(cfg), [cfg]);

  async function download() {
    if (!cfg) return;
    setSaving(true);
    try {
      const text = serializeRetrodeCfg(cfg, values);
      await saveFile(
        new TextEncoder().encode(text),
        RETRODE2_CONFIG_FILENAME,
        [".cfg"],
      );
      log(
        "Saved RETRODE.CFG — copy it onto the Retrode volume, then eject and " +
          "re-mount the device for the change to take effect.",
      );
      onBack();
    } catch (e) {
      log(`Couldn't save RETRODE.CFG: ${(e as Error).message}`, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between text-sm uppercase tracking-wider text-muted-foreground">
          <span className="flex items-center gap-2">
            <Settings className="size-4" /> RETRODE.CFG
          </span>
          <Button variant="ghost" size="sm" onClick={onBack} disabled={saving}>
            <ArrowLeft className="mr-1 size-3.5" /> Back
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          The Retrode volume is read-only through the browser, so changes are
          downloaded as a RETRODE.CFG file. Copy it onto the device (replacing
          the existing one), then eject and re-mount for the device to apply it.
        </p>

        {groups.map(([group, fields]) => (
          <div key={group} className="flex flex-col gap-3">
            <h3 className="text-[10px] uppercase tracking-widest text-muted-foreground/70">
              {group}
            </h3>
            {fields.map((field) => (
              <ConfigField
                key={field.key}
                field={
                  saving
                    ? { ...field, value: values[field.key], locked: true }
                    : { ...field, value: values[field.key] }
                }
                onChange={(v) =>
                  setValues((prev) => ({ ...prev, [field.key]: v }))
                }
              />
            ))}
          </div>
        ))}

        <div className="mt-2 flex gap-2">
          <Button className="flex-1" disabled={saving || !cfg} onClick={download}>
            <Download className="mr-1 size-3.5" />
            {saving ? "Saving…" : "Download RETRODE.CFG"}
          </Button>
          <Button
            variant="outline"
            disabled={saving}
            title="Load factory defaults into the form"
            onClick={() =>
              setValues({ ...parseRetrodeCfg(defaultRetrodeCfg()).values })
            }
          >
            <RotateCcw className="mr-1 size-3.5" /> Defaults
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
