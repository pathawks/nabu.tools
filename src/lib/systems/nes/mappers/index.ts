/**
 * The NES mapper catalog: a device-agnostic map of iNES mapper ID to its
 * shared, bus-driven implementation. Mappers consume a `NesBus`, not a
 * specific device, so this registry is reused across every driver — a
 * device "supports" a mapper when it can drive the catalog entry through
 * its bus (the driver owns that decision; see e.g. the INL driver).
 *
 * MMC1's serial shift register is the one detail a plain CPU-write bus
 * can't drive (per-write USB timing drops bits); `mmc1` picks up an
 * `InlNesBus.writeSerialRegister`-style capability automatically via the
 * optional bus interface, so no per-device variant is needed here.
 *
 * Add entries here (and a matching metadata row in NES_MAPPER_DB) as new
 * mappers are validated on hardware.
 */

import { nrom } from "./nrom";
import { mmc1 } from "./mmc1";
import { uxrom } from "./uxrom";
import { cxrom } from "./cxrom";
import { mmc2 } from "./mmc2";
import { mmc3 } from "./mmc3";
import { rambo1 } from "./rambo1";
import { axrom } from "./axrom";
import { colorDreams } from "./color-dreams";
import { gxrom } from "./gxrom";
import { fme7 } from "./fme7";
import { bf909x } from "./bf909x";
import { dxrom } from "./dxrom";
import { quattro } from "./quattro";
import { mapper268Mindkids } from "./coolboy";
import { mapper413 } from "./batmap";
import { mapper470 } from "./inx007t";
import type { NesMapper } from "./types";

export const NES_MAPPERS: Record<number, NesMapper> = {
  0: nrom,
  1: mmc1,
  2: uxrom,
  3: cxrom,
  4: mmc3,
  7: axrom,
  9: mmc2,
  11: colorDreams,
  64: rambo1,
  66: gxrom,
  69: fme7,
  71: bf909x,
  206: dxrom,
  232: quattro,
  // Submapper 1 (Mindkids, outer registers at $5000) — the variant we've
  // hardware-verified. Submapper 0 (CoolBoy, registers at $6000) shares
  // the implementation via createMapper268(0) but needs its own catalog
  // mechanism (submapper isn't part of the config UI) when a cart shows up.
  // The board's CPLD needs M2 idling high. Both drivers pre-flight-reject this
  // id on M2-low firmware: the INL driver feature-detects the connected
  // firmware's M2 idle level at init, while the Kazzo driver fingerprints the
  // firmware version (only known idle-high builds open the gate) — see
  // M2_IDLE_GATED_MAPPERS in each driver's unsupported-mappers for the account.
  268: mapper268Mindkids,
  // Spec-derived implementation (emulator/FPGA consensus), not yet
  // hardware-validated; the only mapper with a miscellaneous-ROM
  // section. See the data-port probe in batmap.ts.
  413: mapper413,
  // Vendor-recipe implementation, not yet hardware-validated on a nabu
  // driver (see the cadence lesson in inx007t.ts); same M2-idle-gated
  // CPLD board family as 268 on the INL.
  470: mapper470,
};

export function getNesMapper(id: number): NesMapper | undefined {
  return NES_MAPPERS[id];
}
