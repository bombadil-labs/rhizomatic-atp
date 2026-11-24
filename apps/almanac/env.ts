import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { checkOrigin, createSession, type HttpLike, type SessionResult } from "../../src/index.js";

export interface Credentials {
  readonly identifier: string;
  readonly password: string;
  readonly pdsUrl: string;
}

export type CredentialsResult = { ok: true; value: Credentials } | { ok: false; code: string };

const KEYS = { ATP_IDENTIFIER: "identifier", ATP_APP_PASSWORD: "password", ATP_PDS_URL: "pdsUrl" };
const OTHER_TOOLS = new Set([
  "AT_MCP_HANDLE",
  "AT_MCP_APP_PASSWORD",
  "AT_MCP_SERVICE",
  "AT_MCP_NETWORK",
]);

export function insideGitTree(file: string): boolean {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

export function readCredentials(path: string, platform = process.platform): CredentialsResult {
  let file: string;
  let fd: number | undefined;
  let text: string;
  try {
    file = realpathSync(path);
    if (insideGitTree(file)) return { ok: false, code: "env_inside_git_tree" };
    fd = openSync(
      file,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: "env_not_a_file" };
    if (platform !== "win32" && (st.mode & 0o077) !== 0) {
      return { ok: false, code: "env_mode_not_private" };
    }
    text = readFileSync(fd, "utf8");
  } catch {
    return { ok: false, code: "env_unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const found: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim() === "" || line.startsWith("#")) continue;
    const m = /^([A-Z_]+)=(.*)$/.exec(line);
    const field =
      m === null
        ? undefined
        : OTHER_TOOLS.has(m[1] as string)
          ? m[1]
          : KEYS[m[1] as keyof typeof KEYS];
    if (m === null || field === undefined) return { ok: false, code: `env_bad_line ${i + 1}` };
    if (field in found) return { ok: false, code: `env_duplicate_key ${i + 1}` };
    found[field] = m[2] as string;
  }
  for (const [key, field] of Object.entries(KEYS)) {
    if (!found[field]) return { ok: false, code: `env_missing ${key}` };
  }
  const pdsUrl = checkOrigin(found.pdsUrl as string);
  if (pdsUrl === undefined) return { ok: false, code: "env_bad_pds_url" };
  return {
    ok: true,
    value: { identifier: found.identifier as string, password: found.password as string, pdsUrl },
  };
}

export const credentialLogin =
  (path: string) =>
  async (fetch: HttpLike, origin?: string): Promise<SessionResult | "login_changed"> => {
    const c = readCredentials(path);
    if (!c.ok) return { ok: false, failure: { code: "refused", reason: c.code }, message: c.code };
    if (origin !== undefined && c.value.pdsUrl !== origin) return "login_changed";
    return createSession({ fetch, ...c.value });
  };
