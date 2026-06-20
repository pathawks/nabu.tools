import { describe, it, expect } from "vitest";
import {
  KNOWN_LATEST_FIRMWARE,
  firmwareStatus,
  parseFirmwareVersion,
} from "./retrode2-firmware";

describe("parseFirmwareVersion", () => {
  it("reads the .25a config header", () => {
    expect(parseFirmwareVersion("; Retrode .25a - Config\n[nesMode] 0")).toBe(
      ".25a",
    );
  });

  it("reads a legacy firmware header", () => {
    expect(parseFirmwareVersion("Retrode Firmware v0.17\n(C) 2011")).toBe(
      "v0.17",
    );
  });

  it("returns null when no version is present", () => {
    expect(parseFirmwareVersion("; Retrode Config\n[nesMode] 0")).toBeNull();
  });
});

describe("firmwareStatus", () => {
  it("treats the known-latest as current (no note)", () => {
    const s = firmwareStatus(KNOWN_LATEST_FIRMWARE);
    expect(s.isLatestKnown).toBe(true);
    expect(s.outdatedNote).toBeUndefined();
  });

  it("normalizes a leading-dot / v difference", () => {
    expect(firmwareStatus("0.25a").isLatestKnown).toBe(true);
  });

  it("flags a confirmed older version", () => {
    const s = firmwareStatus("v0.17");
    expect(s.isLatestKnown).toBe(false);
    expect(s.outdatedNote).toContain(KNOWN_LATEST_FIRMWARE);
  });

  it("never nags on an unknown version", () => {
    expect(firmwareStatus(null).outdatedNote).toBeUndefined();
    expect(firmwareStatus("unknown").outdatedNote).toBeUndefined();
  });
});
