import type {
  ConfigOption,
  ConfigValues,
  ResolvedConfigField,
} from "@/lib/types";

/**
 * RETRODE.CFG model for the nabu Retrode 2 config editor.
 *
 * The Retrode's config options are a finite, known set that has evolved across
 * firmware versions (v0.17 used `enumerateHID`/`sramReadonly`/…; the current
 * `.25a` uses `HIDMode`/`saveReadonly`/`segaSram16bit`/`snesOverdump`/…). Every
 * key is curated directly in {@link KNOWN} with its widget, options, and
 * defaults — there is no inference.
 *
 *  - Parsing keeps a line model that preserves comments, blanks, key casing,
 *    and order verbatim.
 *  - Only keys present in the device's file AND in {@link KNOWN} render in the
 *    editor, so it always matches the connected device's firmware.
 *  - Serialization rewrites edited values in place; comments, blanks, and any
 *    key not in {@link KNOWN} are preserved verbatim (never lost, never shown).
 *    An unrecognized key means {@link KNOWN} is missing an entry — add it.
 */

export const RETRODE2_CONFIG_FILENAME = "RETRODE.CFG";

type FieldType = "select" | "checkbox" | "number" | "text";
type ValueType = "bool" | "int" | "str";
type Group = "controllers" | "cartridge" | "files" | "advanced";

interface Descriptor {
  label: string;
  type: FieldType;
  valueType: ValueType;
  options?: ConfigOption[];
  range?: { min: number; max: number; step?: number };
  helpText?: string;
  group: Group;
}

const GROUP_LABELS: Record<Group, string> = {
  controllers: "Controllers",
  cartridge: "Cartridge & Detection",
  files: "File Naming",
  advanced: "Advanced",
};
const GROUP_ORDER: Group[] = ["controllers", "cartridge", "files", "advanced"];

const onOff = (zero: string, one: string): ConfigOption[] => [
  { value: 0, label: zero },
  { value: 1, label: one },
];

// The exact 4-char tokens [forceSystem] accepts, verified against the v0.25a
// firmware's token table (the strings immediately after "forceSystem invalid"
// in Retrode2-v0.25a.hex: VBOY GBOY GBA N64 GG SMS NGP MDRV TG16 NGP2 A26 SNES).
// "auto" = no override (the factory default). SMS and GG are DISTINCT tokens,
// and VBOY (added in fw 0.25) is a real value — both were missing before.
const FORCE_SYSTEM_OPTIONS: ConfigOption[] = [
  { value: "auto", label: "Auto-detect" },
  { value: "SNES", label: "Super Nintendo" },
  { value: "MDRV", label: "Genesis / Mega Drive" },
  { value: "GBOY", label: "Game Boy / Color" },
  { value: "GBA", label: "Game Boy Advance" },
  { value: "N64", label: "Nintendo 64" },
  { value: "SMS", label: "Master System" },
  { value: "GG", label: "Game Gear" },
  { value: "VBOY", label: "Virtual Boy" },
  { value: "TG16", label: "TurboGrafx-16 / PC Engine" },
  { value: "A26", label: "Atari 2600" },
  { value: "NGP", label: "Neo Geo Pocket" },
  { value: "NGP2", label: "Neo Geo Pocket Color" },
];

const FORCE_SIZE_OPTIONS: ConfigOption[] = [
  { value: 0, label: "Auto-detect (from header)" },
  { value: 1, label: "512 KB" },
  { value: 2, label: "1 MB" },
  { value: 4, label: "2 MB" },
  { value: 8, label: "4 MB" },
  { value: 16, label: "8 MB" },
  { value: 32, label: "16 MB" },
];

/** Curated descriptors across known firmware versions, keyed by lowercase. */
const KNOWN: Record<string, Descriptor> = {
  // ── .25a controllers ──
  hidmode: {
    label: "USB HID mode",
    type: "select",
    valueType: "int",
    options: [
      { value: 0, label: "Off" },
      { value: 1, label: "4 joypads + mouse" },
      { value: 2, label: "2 joypads" },
      { value: 3, label: "Keyboard" },
      { value: 4, label: "iCade" },
    ],
    group: "controllers",
  },
  blinkcontrollers: {
    label: "Blink controller LEDs",
    type: "checkbox",
    valueType: "bool",
    group: "controllers",
  },
  nesmode: {
    label: "Controller type",
    type: "select",
    valueType: "int",
    options: onOff("SNES gamepads", "NES gamepads"),
    group: "controllers",
  },
  // ── v0.17 controllers ──
  enumeratehid: {
    label: "Expose USB game controllers",
    type: "checkbox",
    valueType: "bool",
    group: "controllers",
  },
  keyboardmode: {
    label: "Use gamepads as keyboard",
    type: "checkbox",
    valueType: "bool",
    group: "controllers",
  },
  numgamepads: {
    label: "Number of gamepads",
    type: "number",
    valueType: "int",
    range: { min: 0, max: 4 },
    group: "controllers",
  },
  gamepad1: {
    label: "Gamepad 1 key map",
    type: "text",
    valueType: "str",
    helpText: "12 HID keycodes (hex): B Y SEL STA UP DN LFT RGT A X L R",
    group: "advanced",
  },
  gamepad2: {
    label: "Gamepad 2 key map",
    type: "text",
    valueType: "str",
    helpText: "12 HID keycodes (hex), same order as Gamepad 1.",
    group: "advanced",
  },

  // ── cartridge & detection ──
  forcesystem: {
    label: "Force system",
    type: "select",
    valueType: "str",
    options: FORCE_SYSTEM_OPTIONS,
    helpText: "Override auto-detection for an undetectable cartridge.",
    group: "cartridge",
  },
  forcesize: {
    label: "Force ROM size",
    type: "select",
    valueType: "int",
    options: FORCE_SIZE_OPTIONS,
    helpText: "Override the header-derived size for a mis-sized dump.",
    group: "cartridge",
  },
  forcemapper: {
    label: "Force SNES mapping",
    type: "select",
    valueType: "int",
    options: [
      { value: 0, label: "Auto-detect" },
      { value: 1, label: "LoROM" },
      { value: 2, label: "HiROM" },
    ],
    group: "cartridge",
  },
  snesoverdump: {
    label: "SNES overdump correction",
    type: "checkbox",
    valueType: "bool",
    helpText: "Trim mirrored over-dumps on the device itself.",
    group: "cartridge",
  },
  snesromver: {
    label: "Filename: version instead of checksum",
    type: "checkbox",
    valueType: "bool",
    group: "cartridge",
  },
  savereadonly: {
    label: "Write-protect cartridge save",
    type: "checkbox",
    valueType: "bool",
    helpText: "When on, writing a save file back to the cartridge is blocked.",
    group: "cartridge",
  },
  sramreadonly: {
    label: "Write-protect cartridge SRAM",
    type: "checkbox",
    valueType: "bool",
    group: "cartridge",
  },
  segasram16bit: {
    label: "Genesis SRAM width",
    type: "select",
    valueType: "int",
    options: [
      { value: 0, label: "8-bit" },
      { value: 1, label: "16-bit" },
      { value: 2, label: "16-bit (large)" },
    ],
    group: "cartridge",
  },
  detectiondelay: {
    label: "Detection delay (s)",
    type: "number",
    valueType: "int",
    range: { min: 0, max: 60 },
    helpText: "How long to wait after cartridge insertion/removal.",
    group: "cartridge",
  },
  detectatari: {
    label: "Auto-detect Atari 2600",
    type: "checkbox",
    valueType: "bool",
    group: "cartridge",
  },

  // ── file naming ──
  filenamechksum: {
    label: "Append checksum to filename",
    type: "checkbox",
    valueType: "bool",
    group: "files",
  },
  sramext: { label: "Save (SRAM) extension", type: "text", valueType: "str", group: "files" },
  snesromext: { label: "SNES ROM extension", type: "text", valueType: "str", group: "files" },
  segaromext: { label: "Genesis / Mega Drive ROM extension", type: "text", valueType: "str", group: "files" },
  n64romext: { label: "Nintendo 64 ROM extension", type: "text", valueType: "str", group: "files" },
  gbromext: { label: "Game Boy ROM extension", type: "text", valueType: "str", group: "files" },
  gbaromext: { label: "Game Boy Advance ROM extension", type: "text", valueType: "str", group: "files" },
  smsromext: { label: "Master System ROM extension", type: "text", valueType: "str", group: "files" },
  ggromext: { label: "Game Gear ROM extension", type: "text", valueType: "str", group: "files" },
  vbromext: { label: "Virtual Boy ROM extension", type: "text", valueType: "str", group: "files" },
  atariromext: { label: "Atari 2600 ROM extension", type: "text", valueType: "str", group: "files" },
  tg16romext: { label: "TurboGrafx-16 ROM extension", type: "text", valueType: "str", group: "files" },
};

// ── Line model ──────────────────────────────────────────────────────────────

type CfgLine =
  // `raw` is the verbatim original line, replayed unchanged unless the value is
  // edited — this preserves the device's comment-column alignment and spacing.
  | { kind: "setting"; rawKey: string; value: string; comment: string; raw: string }
  | { kind: "raw"; text: string };

export interface RetrodeCfg {
  lines: CfgLine[];
  values: ConfigValues;
  /** The file's original line ending ("\r\n" for the DOS device, else "\n"). */
  eol: string;
}

/**
 * Find a config entry case-insensitively. The file keeps its original-case keys
 * (e.g. `[forceSystem]`), but the config layer is otherwise case-insensitive, so
 * callers shouldn't repeat the lowercase-key dance. Returns the original key
 * (needed to rewrite the right line) and its parsed value, or undefined.
 */
export function cfgEntry(
  cfg: RetrodeCfg,
  key: string,
): { key: string; value: ConfigValues[string] } | undefined {
  const lk = key.toLowerCase();
  const k = Object.keys(cfg.values).find((x) => x.toLowerCase() === lk);
  return k === undefined ? undefined : { key: k, value: cfg.values[k] };
}

/** Case-insensitive config value as a non-empty string, or undefined. */
export function cfgString(cfg: RetrodeCfg, key: string): string | undefined {
  const v = cfgEntry(cfg, key)?.value;
  return typeof v === "string" && v !== "" ? v : undefined;
}

const SETTING_RE = /^\s*\[([A-Za-z0-9_]+)\]\s*([^;]*?)\s*(?:;\s*(.*))?$/;

export function parseRetrodeCfg(text: string): RetrodeCfg {
  const lines: CfgLine[] = [];
  const values: ConfigValues = {};
  // The Retrode is a DOS/FAT device and writes CRLF. Preserve whichever ending
  // the file actually uses so a round-trip doesn't rewrite every line's EOL.
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(SETTING_RE);
    if (m && line.trim().startsWith("[")) {
      const rawKey = m[1];
      const value = (m[2] ?? "").trim();
      const comment = (m[3] ?? "").trim();
      lines.push({ kind: "setting", rawKey, value, comment, raw: line });
      const d = KNOWN[rawKey.toLowerCase()];
      if (d) values[rawKey] = coerce(d.valueType, value);
    } else {
      lines.push({ kind: "raw", text: line });
    }
  }
  return { lines, values, eol };
}

function coerce(valueType: ValueType, raw: string): boolean | number | string {
  const t = raw.trim();
  switch (valueType) {
    case "bool":
      return t === "1";
    case "int": {
      const n = parseInt(t, 10);
      return Number.isNaN(n) ? 0 : n;
    }
    case "str":
      return t;
  }
}

function format(valueType: ValueType, value: unknown): string {
  switch (valueType) {
    case "bool":
      return value ? "1" : "0";
    case "int":
      return String(typeof value === "number" ? value : 0);
    case "str":
      return String(value ?? "");
  }
}

/** Build grouped GUI fields from a parsed config, in file order within groups. */
export function buildConfigFields(cfg: RetrodeCfg): ResolvedConfigField[] {
  const fields: ResolvedConfigField[] = [];
  let fileIndex = 0;
  for (const line of cfg.lines) {
    if (line.kind !== "setting") continue;
    const d = KNOWN[line.rawKey.toLowerCase()];
    if (!d) continue; // unknown key: preserved on write-back, not shown
    fields.push({
      key: line.rawKey,
      label: d.label,
      type: d.type,
      value: cfg.values[line.rawKey] ?? coerce(d.valueType, line.value),
      options: d.options,
      range: d.range,
      helpText: d.helpText,
      group: GROUP_LABELS[d.group],
      order: GROUP_ORDER.indexOf(d.group) * 1000 + fileIndex++,
    });
  }
  return fields;
}

/**
 * Serialize edited values back, preserving comments, order, line endings, and
 * unknown keys. A line is re-emitted in canonical form ONLY when its value
 * actually changed; every untouched line (known-but-unedited, unknown, comment,
 * blank) is replayed byte-for-byte, so the device's comment-column alignment
 * survives and parse→serialize with no edits is idempotent.
 */
export function serializeRetrodeCfg(
  cfg: RetrodeCfg,
  values: ConfigValues,
): string {
  const out = cfg.lines.map((line) => {
    if (line.kind === "raw") return line.text;
    const d = KNOWN[line.rawKey.toLowerCase()];
    const orig = cfg.values[line.rawKey];
    const current = d ? (values[line.rawKey] ?? orig) : undefined;
    // Unknown key, or a known key the user didn't change → verbatim original.
    if (!d || current === orig) return line.raw;
    const comment = line.comment ? ` ; ${line.comment}` : "";
    return `[${line.rawKey}] ${format(d.valueType, current)}${comment}`;
  });
  // split() on a trailing newline left a final "" element; joining with the
  // original EOL (and NOT appending another) reconstructs the terminator
  // exactly — no blank-line growth across repeated saves.
  return out.join(cfg.eol);
}

/**
 * Canonical factory RETRODE.CFG (current `.25a` format) — fallback if absent.
 * Emitted with CRLF endings to match what the DOS/FAT device itself writes.
 */
export function defaultRetrodeCfg(): string {
  return `; Retrode .25a - Config
; Remove any line to revert setting to factory default

[HIDMode] 1 ; 0: Off; 1: 4Joy+Mouse; 2: 2Joy; 3: KB; 4: iCade
[blinkControllers] 1
[nesMode] 0 ; 1: NES gamepads; 0: SNES
[filenameChksum] 1 ; checksum in filename? 0=no, 1=yes
[detectionDelay] 5 ; how long to wait after cart insertion/removal
[saveReadonly] 0 ; write protect save? 0=no, 1=yes
[segaSram16bit] 1 ; 0=no, 1=yes, 2=y+large
[sramExt] srm
[snesRomExt] sfc
[snesOverdump] 0 ; overdump correction? 0=no, 1=yes
[snesRomVer] 0 ; version instead of checksum? 0=no, 1=yes
[segaRomExt] bin
; Override autodetect:
[forceSystem] auto
[forceSize] 0
[forceMapper] 0
; Optional plug-ins:
[n64RomExt] z64
[gbRomExt] gb
[gbaRomExt] gba
[smsRomExt] sms
[ggRomExt] gg
`.replace(/\n/g, "\r\n");
}
