import { describe, it, expect } from "vitest";
import {
  buildConfigFields,
  parseRetrodeCfg,
  serializeRetrodeCfg,
} from "./retrode2-config";

// The real firmware .25a RETRODE.CFG (config text — not a ROM).
const SAMPLE = `; Retrode .25a - Config
; Remove any line to revert setting to factory default


[HIDMode] 1 ; 0: Off; 1: 4Joy+Mouse; 2: 2Joy; 3: KB; 4: iCade
[blinkControllers] 1


[nesMode] 0         ; 1: NES gamepads; 0: SNES

[filenameChksum] 1  ; checksum in filename? 0=no, 1=yes
[detectionDelay] 5  ; how long to wait after cart insertion/removal
[saveReadonly] 0    ; write protect save? 0=no, 1=yes
[segaSram16bit] 1   ; 0=no, 1=yes, 2=y+large
[sramExt] srm
[snesRomExt] sfc
[snesOverdump] 0    ; overdump correction? 0=no, 1=yes
[snesRomVer] 0      ; version instead of checksum? 0=no, 1=yes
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
`;

describe("retrode2 config (curated, no inference)", () => {
  it("renders a field for every known key in the file", () => {
    const fields = buildConfigFields(parseRetrodeCfg(SAMPLE));
    // All 20 setting lines are curated keys.
    expect(fields.length).toBe(20);
    const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));

    expect(byKey.HIDMode.type).toBe("select");
    expect(byKey.HIDMode.options).toHaveLength(5);
    expect(byKey.HIDMode.value).toBe(1);

    expect(byKey.saveReadonly.type).toBe("checkbox");
    expect(byKey.saveReadonly.value).toBe(false);

    expect(byKey.nesMode.type).toBe("select");
    expect(byKey.snesRomExt.type).toBe("text");
    expect(byKey.snesRomExt.value).toBe("sfc");
  });

  it("offers exactly the forceSystem tokens the v0.25a firmware accepts", () => {
    const fields = buildConfigFields(parseRetrodeCfg(SAMPLE));
    const force = Object.fromEntries(fields.map((f) => [f.key, f])).forceSystem;
    const values = (force.options ?? []).map((o) => o.value).sort();
    // The accepted set read out of the firmware token table (strings after
    // "forceSystem invalid" in Retrode2-v0.25a.hex), plus the "auto" default.
    // SMS and GG are DISTINCT; VBOY (Virtual Boy, added in fw 0.25) is present.
    expect(values).toEqual(
      [
        "A26", "GBA", "GBOY", "GG", "MDRV", "N64", "NGP", "NGP2", "SMS", "SNES",
        "TG16", "VBOY", "auto",
      ].sort(),
    );
  });

  it("round-trips parse → serialize → parse with identical values", () => {
    const cfg = parseRetrodeCfg(SAMPLE);
    const out = serializeRetrodeCfg(cfg, cfg.values);
    expect(out).toContain("[HIDMode] 1");
    expect(out).toContain("[saveReadonly] 0");
    expect(parseRetrodeCfg(out).values).toEqual(cfg.values);
  });

  it("re-emits an unedited file byte-for-byte (LF and CRLF)", () => {
    const cfg = parseRetrodeCfg(SAMPLE);
    expect(serializeRetrodeCfg(cfg, cfg.values)).toBe(SAMPLE);

    const crlf = SAMPLE.replace(/\n/g, "\r\n");
    const cfgCrlf = parseRetrodeCfg(crlf);
    const outCrlf = serializeRetrodeCfg(cfgCrlf, cfgCrlf.values);
    expect(outCrlf).toBe(crlf); // CRLF preserved, not converted to LF
  });

  it("is idempotent — repeated saves never grow trailing blank lines", () => {
    const once = serializeRetrodeCfg(
      parseRetrodeCfg(SAMPLE),
      parseRetrodeCfg(SAMPLE).values,
    );
    const twice = serializeRetrodeCfg(
      parseRetrodeCfg(once),
      parseRetrodeCfg(once).values,
    );
    expect(twice).toBe(once);
    expect(once).toBe(SAMPLE);
  });

  it("keeps comment-column alignment on lines the user didn't edit", () => {
    const cfg = parseRetrodeCfg(SAMPLE);
    const out = serializeRetrodeCfg(cfg, { ...cfg.values, nesMode: 1 });
    // The edited line is rewritten in canonical form…
    expect(out).toContain("[nesMode] 1 ; 1: NES gamepads; 0: SNES");
    // …but an untouched, column-aligned line keeps its exact spacing.
    expect(out).toContain(
      "[filenameChksum] 1  ; checksum in filename? 0=no, 1=yes",
    );
  });

  it("keeps CRLF endings when a value is edited in a CRLF file", () => {
    const crlf = SAMPLE.replace(/\n/g, "\r\n");
    const cfg = parseRetrodeCfg(crlf);
    const out = serializeRetrodeCfg(cfg, { ...cfg.values, nesMode: 1 });
    expect(out).toContain("[nesMode] 1 ; 1: NES gamepads; 0: SNES");
    // Every newline is part of a CRLF — no lone LF on the rewritten line or
    // anywhere else (split counts match only when each \n is preceded by \r).
    expect(out.split("\n").length).toBe(out.split("\r\n").length);
  });

  it("writes edited values back", () => {
    const cfg = parseRetrodeCfg(SAMPLE);
    const out = serializeRetrodeCfg(cfg, {
      ...cfg.values,
      nesMode: 1,
      saveReadonly: true,
      snesRomExt: "smc",
    });
    expect(out).toContain("[nesMode] 1");
    expect(out).toContain("[saveReadonly] 1");
    expect(out).toContain("[snesRomExt] smc");
  });

  it("preserves an unknown key verbatim but never shows it", () => {
    const cfg = parseRetrodeCfg("[mysteryKey] 42 ; future option\n[nesMode] 0\n");
    const fields = buildConfigFields(cfg);
    expect(fields.map((f) => f.key)).toEqual(["nesMode"]);
    expect(serializeRetrodeCfg(cfg, cfg.values)).toContain(
      "[mysteryKey] 42 ; future option",
    );
  });
});
