import { parseArgs } from "./args.js";
import { formatReport, stageReport } from "./staging.js";

const parsed = parseArgs(process.argv.slice(2), { values: ["--dir"], switches: ["--json"] });
const dir = parsed.ok ? parsed.flags["--dir"] : undefined;
if (!parsed.ok || dir === undefined) {
  process.stderr.write("usage: npm run stage:report -- --dir <staging dir> [--json]\n");
  process.exit(2);
}
try {
  const report = await stageReport(dir);
  process.stdout.write(
    `${"--json" in parsed.flags ? JSON.stringify(report, null, 2) : formatReport(report)}\n`,
  );
} catch (e) {
  const code = e instanceof Error && e.message === "stage_json_unreadable" ? e.message : "failed";
  process.stderr.write(`report ${code}\n`);
  process.exit(1);
}
