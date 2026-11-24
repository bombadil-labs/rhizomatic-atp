const S32 = "234567abcdefghijklmnopqrstuvwxyz";

export function tidOf(us: number | bigint, clock = 0): string {
  let n = (BigInt(us) << 10n) | BigInt(clock);
  let s = "";
  for (let i = 0; i < 13; i++) {
    s = `${S32[Number(n & 31n)]}${s}`;
    n >>= 5n;
  }
  return s;
}

export const tidAtMs = (ms: number, extraUs = 0, clock = 0): string =>
  tidOf(BigInt(ms) * 1000n + BigInt(extraUs), clock);
