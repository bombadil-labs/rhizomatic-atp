export interface ArgSpec {
  readonly values: readonly string[];
  readonly switches: readonly string[];
}

export type Parsed = { ok: true; flags: Record<string, string> } | { ok: false; reason: string };

export function parseArgs(argv: readonly string[], spec: ArgSpec): Parsed {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const takes = spec.values.includes(a);
    if (!takes && !spec.switches.includes(a)) return { ok: false, reason: "unexpected argument" };
    if (Object.hasOwn(flags, a)) return { ok: false, reason: `${a} is given twice` };
    const v = takes ? argv[++i] : "";
    if (v === undefined || (takes && v === "") || v.startsWith("--"))
      return { ok: false, reason: `${a} needs a value` };
    flags[a] = v;
  }
  return { ok: true, flags };
}
