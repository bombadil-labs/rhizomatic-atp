export interface ArgSpec {
  readonly values: readonly string[];
  readonly switches: readonly string[];
  readonly lists?: readonly string[];
}

export type Parsed =
  | { ok: true; flags: Record<string, string>; lists: Record<string, string[]> }
  | { ok: false; reason: string };

export function parseArgs(argv: readonly string[], spec: ArgSpec): Parsed {
  const flags: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const many = spec.lists?.includes(a) === true;
    const takes = many || spec.values.includes(a);
    if (!takes && !spec.switches.includes(a)) return { ok: false, reason: "unexpected argument" };
    if (Object.hasOwn(flags, a)) return { ok: false, reason: `${a} is given twice` };
    const v = takes ? argv[++i] : "";
    if (v === undefined || (takes && v === "") || v.startsWith("--"))
      return { ok: false, reason: `${a} needs a value` };
    if (many) lists[a] = [...(lists[a] ?? []), v];
    else flags[a] = v;
  }
  return { ok: true, flags, lists };
}
