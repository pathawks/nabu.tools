/**
 * Retrode firmware-version awareness for the outdated-firmware flag.
 *
 * nabu does NOT flash firmware — it only reports when a device looks older than
 * the latest known release so the user knows some config options may be
 * missing. The full version timeline + per-option changelog is built by the
 * `retrode-firmware-changelog` research workflow; this holds only what the
 * driver needs at runtime.
 */

/**
 * Latest Retrode 1/2 (AVR/LUFA) firmware: 0.25a (2018-08-17), the final release
 * of the line. The device's RETRODE.CFG header drops the leading zero
 * ("; Retrode .25a - Config"); `normalize()` treats ".25a" and "0.25a" equal.
 */
export const KNOWN_LATEST_FIRMWARE = "0.25a";

/**
 * Extract the firmware version token from a RETRODE.CFG body. The current
 * `.25a` header is `; Retrode .25a - Config`; older firmware may omit the
 * version entirely (returns null then — we don't guess).
 */
export function parseFirmwareVersion(cfgText: string): string | null {
  const m =
    cfgText.match(
      /Retrode\s+(?:Firmware\s+)?(v?\.?[0-9][0-9a-z.]*)\s*-?\s*Config/i,
    ) ?? cfgText.match(/Retrode\s+Firmware\s+(v?[0-9][0-9a-z.]*)/i);
  return m ? m[1] : null;
}

export interface FirmwareStatus {
  version: string;
  isLatestKnown: boolean;
  /** Set only when the version is known AND older than the latest known. */
  outdatedNote?: string;
}

// Compare versions ignoring a leading "v" and any leading "0."/"." prefix, so
// ".25a", "0.25a", and "v0.25a" all normalize equal.
const normalize = (v: string): string =>
  v
    .trim()
    .toLowerCase()
    .replace(/^v/, "")
    .replace(/^[0.]+/, "");

export function firmwareStatus(version: string | null): FirmwareStatus {
  // No version in the header → can't tell; never nag.
  if (!version || version.toLowerCase() === "unknown") {
    return { version: version ?? "unknown", isLatestKnown: false };
  }
  const isLatestKnown = normalize(version) === normalize(KNOWN_LATEST_FIRMWARE);
  return {
    version,
    isLatestKnown,
    outdatedNote: isLatestKnown
      ? undefined
      : `This Retrode reports firmware ${version}; the latest known is ` +
        `${KNOWN_LATEST_FIRMWARE}. Some configuration options may be ` +
        `unavailable on older firmware. nabu does not flash firmware — update ` +
        `with the official Retrode tools if you want the newest options.`,
  };
}

/** Lifecycle of one RETRODE.CFG key across the firmware lineage. */
export interface OptionFirmware {
  /** Firmware version (or era) the key first appeared. */
  introducedIn: string;
  status: "current" | "renamed" | "removed";
  /** Setting only meaningful on the Retrode 2 (e.g. Genesis SRAM width). */
  retrode2Only?: boolean;
  note?: string;
}

/**
 * Per-option firmware history, from the firmware-changelog research (the full
 * timeline lives in spike/retrode2/FIRMWARE.md). Covers both current `.25a`
 * keys and legacy keys that older firmware wrote. Keyed by lowercase config
 * key. Used to annotate the config editor and document version requirements.
 */
export const OPTION_FIRMWARE: Record<string, OptionFirmware> = {
  // ── Current keys (present in .25a) ──
  filenamechksum: { introducedIn: "0.15", status: "current" },
  nesmode: { introducedIn: "0.15", status: "current" },
  detectiondelay: { introducedIn: "0.15", status: "current" },
  segaromext: { introducedIn: "0.15", status: "current" },
  snesromext: { introducedIn: "0.15", status: "current" },
  sramext: { introducedIn: "0.15", status: "current" },
  gbromext: { introducedIn: "0.15l", status: "current" },
  gbaromext: { introducedIn: "0.15k", status: "current" },
  n64romext: {
    introducedIn: "0.15",
    status: "current",
    note: "default changed to .z64 in 0.23",
  },
  forcesystem: {
    introducedIn: "0.17",
    status: "current",
    note: "'vboy' value added in 0.25",
  },
  forcesize: { introducedIn: "0.17", status: "current" },
  forcemapper: { introducedIn: "0.17", status: "current" },
  hidmode: {
    introducedIn: "0.17d",
    status: "current",
    note: "multi-value successor to enumerateHID",
  },
  segasram16bit: {
    introducedIn: "0.17c",
    status: "current",
    retrode2Only: true,
    note: "became a 3-value option in 0.21",
  },
  smsromext: { introducedIn: "0.18a", status: "current" },
  ggromext: { introducedIn: "0.18a", status: "current" },
  blinkcontrollers: { introducedIn: "0.18c", status: "current" },
  snesoverdump: { introducedIn: "0.22", status: "current" },
  snesromver: { introducedIn: "0.22", status: "current" },
  savereadonly: {
    introducedIn: "0.23",
    status: "current",
    note: "renamed from sramReadonly",
  },
  // ── Legacy keys (older firmware only; absent from .25a) ──
  enumeratehid: {
    introducedIn: "0.15",
    status: "renamed",
    note: "renamed to HIDMode in 0.17d",
  },
  keyboardmode: {
    introducedIn: "0.15",
    status: "removed",
    note: "folded into HIDMode=3 (KB); removed in 0.18a",
  },
  numgamepads: { introducedIn: "0.15", status: "removed", note: "removed in 0.18a" },
  gamepad1: { introducedIn: "0.15", status: "removed", note: "removed in 0.18a" },
  gamepad2: { introducedIn: "0.15", status: "removed", note: "removed in 0.18a" },
  detectatari: {
    introducedIn: "0.15",
    status: "removed",
    note: "removed in 0.17d; Atari handled via forceSystem A26",
  },
  sramreadonly: {
    introducedIn: "0.15",
    status: "renamed",
    note: "renamed to saveReadonly in 0.23",
  },
  nesromext: {
    introducedIn: "0.15",
    status: "removed",
    note: "plug-in prototype ext; removed in 0.18a",
  },
  vbromext: {
    introducedIn: "0.15",
    status: "removed",
    note: "plug-in prototype ext; removed in 0.18a",
  },
  atariromext: {
    introducedIn: "0.15",
    status: "removed",
    note: "plug-in prototype ext; removed in 0.18a",
  },
  tg16romext: {
    introducedIn: "0.15i",
    status: "removed",
    note: "plug-in prototype ext; removed in 0.18a",
  },
};

export function firmwareForOption(key: string): OptionFirmware | undefined {
  return OPTION_FIRMWARE[key.toLowerCase()];
}
