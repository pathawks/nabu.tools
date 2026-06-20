import { describe, it, expect } from "vitest";
import { isVolumeGone } from "./use-retrode2";

/**
 * isVolumeGone decides whether a failed volume read means the device is gone
 * (reset/unplugged → return to the connect screen) vs a transient read the poll
 * should just retry. It must match both the raw DOMException names and the
 * friendly messages DirectoryTransport wraps them in.
 */
describe("isVolumeGone", () => {
  const domEx = (name: string) => {
    const e = new Error(name);
    (e as { name: string }).name = name;
    return e;
  };

  it("treats a removed-volume / permission-lost DOMException as gone", () => {
    expect(isVolumeGone(domEx("NotFoundError"))).toBe(true);
    expect(isVolumeGone(domEx("NotAllowedError"))).toBe(true);
  });

  it("treats the transport's wrapped messages as gone", () => {
    expect(isVolumeGone(new Error("No directory mounted"))).toBe(true);
    expect(
      isVolumeGone(
        new Error('"RETRODE.CFG" is no longer on the device — removed?'),
      ),
    ).toBe(true);
    expect(
      isVolumeGone(new Error('Access to "x" was denied — re-mount.')),
    ).toBe(true);
  });

  it("does NOT treat an unrelated read error as gone (poll retries it)", () => {
    expect(isVolumeGone(new Error("Failed to read RETRODE.CFG"))).toBe(false);
    expect(isVolumeGone(domEx("AbortError"))).toBe(false);
    expect(isVolumeGone(undefined)).toBe(false);
  });
});
