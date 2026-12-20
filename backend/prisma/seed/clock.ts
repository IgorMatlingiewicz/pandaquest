/*
 * The shifted clock the sample data is written with. The server reads the
 * time only on its own side (new Date() in the services), so to build a few
 * weeks of history the way real use would, this process moves "now": from
 * setNow(at), new Date() without arguments and Date.now() start at `at` and
 * run on normally from there. Dates built from arguments are unchanged.
 *
 * Only the seed process is affected, and only while it runs. It must be
 * loaded before any server module, so they all see the shifted Date.
 */

const RealDate = Date;
let anchorFake: number | null = null;
let anchorReal = 0;

function nowMs(): number {
  return anchorFake === null
    ? RealDate.now()
    : anchorFake + (RealDate.now() - anchorReal);
}

class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(nowMs());
    else super(...(args as [string | number]));
  }

  static now(): number {
    return nowMs();
  }

  // Dates made before the swap must still pass `instanceof Date`;
  // subclasses (e.g. TZDate) keep the normal check.
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this === ShiftedDate) return value instanceof RealDate;
    return Function.prototype[Symbol.hasInstance].call(this, value) as boolean;
  }
}

globalThis.Date = ShiftedDate as unknown as DateConstructor;

/** Sets this process's "now" to the given moment. */
export function setNow(at: number): void {
  anchorFake = at;
  anchorReal = RealDate.now();
}

/** The real time, for checks. */
export function realNow(): number {
  return RealDate.now();
}

export function useRealClock(): void {
  anchorFake = null;
}
