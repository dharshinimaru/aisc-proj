/**
 * Rule-based structural summaries of code. Pure and deterministic; no LLM.
 *
 * HARD PRIVACY RULE: output never contains string literals, comments, or code
 * body lines. Only sanitized identifiers ([A-Za-z0-9_.$-], <= 40 chars),
 * package names, counts, and fixed phrases are emitted.
 */

import { tildify } from "./paths.js";
import { redactText } from "./redact.js";

export interface SummarizeOptions {
  language?: string;
  filePath?: string;
  isNewFile?: boolean;
}

type Lang = "ts" | "js" | "py" | "go" | "rust" | "java" | "sh" | "json" | "sql" | "md" | "config" | "diff";

const LANG_LABEL: Record<Lang, string> = {
  ts: "TypeScript",
  js: "JavaScript",
  py: "Python",
  go: "Go",
  rust: "Rust",
  java: "Java",
  sh: "shell",
  json: "config",
  sql: "SQL",
  md: "Markdown",
  config: "config",
  diff: "diff",
};

const LANG_ALIASES: Record<string, Lang> = {
  ts: "ts", tsx: "ts", mts: "ts", cts: "ts", typescript: "ts",
  js: "js", jsx: "js", mjs: "js", cjs: "js", javascript: "js", node: "js",
  py: "py", python: "py", python3: "py",
  go: "go", golang: "go",
  rs: "rust", rust: "rust",
  java: "java", kt: "java", kotlin: "java",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh", shellscript: "sh",
  json: "json", jsonc: "json", json5: "json",
  sql: "sql", psql: "sql", postgres: "sql", mysql: "sql",
  md: "md", mdx: "md", markdown: "md",
  yaml: "config", yml: "config", toml: "config", ini: "config", env: "config",
  conf: "config", cfg: "config", properties: "config",
  diff: "diff", patch: "diff",
};

/** Known libraries -> friendly noun. Keys are lowercase package roots. */
const KNOWN_LIBS: Record<string, string> = {
  redis: "Redis client", ioredis: "Redis client", "@redis": "Redis client", "go-redis": "Redis client",
  pg: "Postgres client", psycopg: "Postgres client", psycopg2: "Postgres client", pgx: "Postgres client",
  pq: "Postgres client", postgres: "Postgres client",
  mysql: "MySQL client", mysql2: "MySQL client", pymysql: "MySQL client",
  mongodb: "MongoDB client", mongoose: "MongoDB client", pymongo: "MongoDB client",
  sqlite3: "SQLite client", "better-sqlite3": "SQLite client", sqlite: "SQLite client",
  express: "Express server", fastify: "Fastify server", koa: "Koa server", flask: "Flask server",
  fastapi: "FastAPI server", django: "Django app", "net-http": "HTTP server",
  react: "React UI", "react-dom": "React UI", vue: "Vue UI", next: "Next.js app", svelte: "Svelte UI",
  axios: "HTTP client", "node-fetch": "HTTP client", got: "HTTP client", requests: "HTTP client", httpx: "HTTP client",
  stripe: "Stripe client", openai: "OpenAI client", anthropic: "Anthropic client", "@anthropic-ai": "Anthropic client",
  "aws-sdk": "AWS client", "@aws-sdk": "AWS client", boto3: "AWS client",
  vitest: "test framework", jest: "test framework", mocha: "test framework", pytest: "test framework",
  zod: "schema validation", prisma: "Prisma ORM", "@prisma": "Prisma ORM",
  sequelize: "ORM", typeorm: "ORM", sqlalchemy: "ORM", gorm: "ORM",
  winston: "logger", pino: "logger", ws: "WebSocket server", "socket.io": "WebSocket server",
  lodash: "utility library", jsonwebtoken: "JWT auth", jwt: "JWT auth", bcrypt: "password hashing",
};

const MAX_IDENT = 40;

function ident(s: string, max = MAX_IDENT): string {
  return s.replace(/[^A-Za-z0-9_.$-]/g, "").slice(0, max);
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function normalizeLang(hint: string | undefined): Lang | undefined {
  if (!hint) return undefined;
  const key = hint.trim().toLowerCase().replace(/^\./, "");
  return LANG_ALIASES[key];
}

function langFromPath(filePath: string | undefined): Lang | undefined {
  if (!filePath) return undefined;
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  if (/^\.env/i.test(base)) return "config";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return undefined;
  return normalizeLang(base.slice(dot + 1));
}

function sniffLang(code: string): Lang {
  const t = code.trim();
  if (/^#!.*\b(sh|bash|zsh)\b/.test(t)) return "sh";
  if (/^[{[][\s\S]*[}\]]$/.test(t) && !/\b(function|=>|const|let|var)\b/.test(t)) return "json";
  if (/^\s*(create|alter|drop|insert|select|update|delete|with)\s/i.test(t)) return "sql";
  if (/^\s*(\$ |npm |yarn |pnpm |pip3? |git |brew |cargo |apt(-get)? |docker |curl |cd |mkdir |sudo )/m.test(t)) return "sh";
  if (/^from \S+ import /m.test(t) || /^def \w+\(.*\):\s*$/m.test(t) || /^class \w+(\(.*\))?:\s*$/m.test(t)) return "py";
  if (/^package \w+/m.test(t) && /\bfunc\b/.test(t)) return "go";
  if (/\bfn \w+\s*[(<]/.test(t) || /^use \w+::/m.test(t)) return "rust";
  if (/^\s*(public|private|protected)\b.*\b(class|void)\b/m.test(t)) return "java";
  return "ts";
}

// ---------------------------------------------------------------------------
// Comment / string scrubbing
// ---------------------------------------------------------------------------

const DQ = /"(?:\\.|[^"\\\n])*"/.source;
const SQ = /'(?:\\.|[^'\\\n])*'/.source;
const BT = /`(?:\\.|[^`\\])*`/.source;
const BLOCK = /\/\*[\s\S]*?(?:\*\/|$)/.source;
const SLASH_LINE = /\/\/[^\n]*/.source;
const HASH_LINE = /(?<!\S)#[^\n]*/.source;
const DASH_LINE = /--[^\n]*/.source;
const PY_TRIPLE = /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/.source;

const SCRUBBERS: Partial<Record<Lang, RegExp>> = {
  ts: new RegExp(`${BLOCK}|${SLASH_LINE}|(${DQ}|${SQ}|${BT})`, "g"),
  js: new RegExp(`${BLOCK}|${SLASH_LINE}|(${DQ}|${SQ}|${BT})`, "g"),
  go: new RegExp(`${BLOCK}|${SLASH_LINE}|(${DQ}|${SQ}|${BT})`, "g"),
  rust: new RegExp(`${BLOCK}|${SLASH_LINE}|(${DQ}|${SQ})`, "g"),
  java: new RegExp(`${BLOCK}|${SLASH_LINE}|(${DQ}|${SQ})`, "g"),
  py: new RegExp(`${PY_TRIPLE}|${HASH_LINE}|(${DQ}|${SQ})`, "g"),
  sh: new RegExp(`${HASH_LINE}|(${DQ}|${SQ})`, "g"),
  sql: new RegExp(`${BLOCK}|${DASH_LINE}|(${DQ}|${SQ})`, "g"),
};

/** Remove comments; blank string literals unless keepStrings. */
function scrub(code: string, lang: Lang, keepStrings: boolean): string {
  const re = SCRUBBERS[lang];
  if (!re) return code;
  return code.replace(re, (_m: string, str?: string) => (str ? (keepStrings ? str : '""') : " "));
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const SENSITIVE_BASENAME = /^\.env|secret|credential|passw|token|\.pem$|\.key$|\.p12$|id_rsa|id_ed25519|\.npmrc|\.netrc|auth/i;

function displayPath(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const scrubbed = tildify(filePath).replace(/\\/g, "/");
  const homeRel = scrubbed === "~" || scrubbed.startsWith("~/");
  const segs = scrubbed.split("/").filter((s) => s && s !== "." && s !== ".." && s !== "~");
  if (segs.length === 0) return undefined;
  const base = segs[segs.length - 1] ?? "";
  if (SENSITIVE_BASENAME.test(base)) return undefined;
  const absolute = scrubbed.startsWith("/") || /^[A-Za-z]:/.test(scrubbed);
  const kept = absolute || homeRel ? segs.slice(-3) : segs;
  const joined = kept.map((s) => ident(s)).filter(Boolean).join("/");
  if (!joined) return undefined;
  const out = homeRel && segs.length <= 3 ? `~/${joined}` : joined;
  return out.length > 60 ? out.slice(-60) : out;
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const GO_VERSION_SEG = /^v\d+$/;

/** Normalize a raw import specifier to a package root, or undefined to skip. */
function packageRoot(raw: string, lang: Lang): string | undefined {
  let s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith(".") || s.startsWith("/") || s.startsWith("~")) return undefined;
  s = s.replace(/^node:/, "");
  if (lang === "go") {
    const segs = s.split("/").filter(Boolean);
    if (segs.length === 0) return undefined;
    if (!(segs[0] ?? "").includes(".")) return segs[0];
    const last = segs[segs.length - 1] ?? "";
    return GO_VERSION_SEG.test(last) ? segs[segs.length - 2] : last;
  }
  if (lang === "java") {
    const segs = s.split(".");
    return ["com", "org", "io", "net"].includes(segs[0] ?? "") ? segs.slice(0, 2).join(".") : segs[0];
  }
  if (lang === "py" || lang === "rust") return s.split(/[./:]/)[0];
  const segs = s.split("/");
  return s.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0];
}

function extractImports(src: string, lang: Lang): string[] {
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    if (raw === undefined) return;
    const root = packageRoot(raw, lang);
    if (root) out.push(root);
  };
  if (lang === "ts" || lang === "js") {
    for (const m of src.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[\w*${}\s,]+?\s+from\s+)?["']([^"'\n]+)["']/g)) add(m[1]);
    for (const m of src.matchAll(/\b(?:require|import)\s*\(\s*["']([^"'\n]+)["']/g)) add(m[1]);
  } else if (lang === "py") {
    for (const m of src.matchAll(/^[ \t]*import[ \t]+([\w., \t]+)/gm)) {
      for (const part of (m[1] ?? "").split(",")) add(part.trim().split(/\s+/)[0]);
    }
    for (const m of src.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import\b/gm)) add(m[1]);
  } else if (lang === "go") {
    for (const m of src.matchAll(/^[ \t]*import[ \t]+(?:\w+[ \t]+)?"([^"\n]+)"/gm)) add(m[1]);
    for (const m of src.matchAll(/^[ \t]*import[ \t]*\(([\s\S]*?)\)/gm)) {
      for (const p of (m[1] ?? "").matchAll(/"([^"\n]+)"/g)) add(p[1]);
    }
  } else if (lang === "rust") {
    for (const m of src.matchAll(/^[ \t]*(?:pub[ \t]+)?use[ \t]+([A-Za-z_]\w*)/gm)) {
      if (!["crate", "self", "super", "std", "core", "alloc"].includes(m[1] ?? "")) add(m[1]);
    }
    for (const m of src.matchAll(/\bextern[ \t]+crate[ \t]+(\w+)/g)) add(m[1]);
  } else if (lang === "java") {
    for (const m of src.matchAll(/^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+?)(?:\.\*)?[ \t]*;/gm)) add(m[1]);
  }
  return unique(out);
}

function libNoun(root: string): string | undefined {
  const key = root.toLowerCase();
  const direct = KNOWN_LIBS[key];
  if (direct) return direct;
  if (key.startsWith("@")) return KNOWN_LIBS[key.split("/")[0] ?? ""];
  return undefined;
}

function displayPackage(root: string): string {
  return ident(root.replace(/^@/, "").replace(/\//g, "-"));
}

// ---------------------------------------------------------------------------
// Structure: functions / classes / tests
// ---------------------------------------------------------------------------

interface Entities {
  functions: string[];
  classes: string[];
}

function collect(src: string, re: RegExp): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(re)) {
    const n = ident(m[1] ?? "");
    if (n) names.push(n);
  }
  return names;
}

const JS_FN = [
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)/g,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:function\b|\([^)\n]*\)\s*(?::\s*[^=\n]+?)?\s*=>|[A-Za-z_$][\w$]*\s*=>)/g,
];
const JS_CLASS = [/\bclass\s+([A-Za-z_$][\w$]*)/g];
const PY_FN = [/^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)/gm];
const PY_CLASS = [/^[ \t]*class[ \t]+([A-Za-z_]\w*)/gm];

function extractEntities(src: string, lang: Lang | undefined): Entities {
  let fnRes: RegExp[];
  let clsRes: RegExp[];
  switch (lang) {
    case "py":
      fnRes = PY_FN; clsRes = PY_CLASS; break;
    case "go":
      fnRes = [/^func[ \t]+(?:\([^)]*\)[ \t]*)?([A-Za-z_]\w*)/gm];
      clsRes = [/^type[ \t]+(\w+)[ \t]+(?:struct|interface)\b/gm];
      break;
    case "rust":
      fnRes = [/\bfn[ \t]+([A-Za-z_]\w*)/g];
      clsRes = [/\b(?:struct|enum|trait)[ \t]+([A-Za-z_]\w*)/g];
      break;
    case "java":
      fnRes = [/^[ \t]*(?:(?:public|private|protected|static|final|abstract|synchronized)[ \t]+)+[\w<>[\],.? ]+?[ \t]+([A-Za-z_]\w*)[ \t]*\(/gm];
      clsRes = [/\b(?:class|interface|enum|record)[ \t]+([A-Za-z_]\w*)/g];
      break;
    default:
      fnRes = JS_FN; clsRes = JS_CLASS; break;
  }
  return {
    functions: unique(fnRes.flatMap((r) => collect(src, r))),
    classes: unique(clsRes.flatMap((r) => collect(src, r))),
  };
}

function countMatches(src: string, re: RegExp): number {
  return [...src.matchAll(re)].length;
}

function countTests(src: string, lang: Lang | undefined): { tests: number; suites: number } {
  switch (lang) {
    case "py":
      return { tests: countMatches(src, /^[ \t]*(?:async[ \t]+)?def[ \t]+test_\w*/gm), suites: 0 };
    case "go":
      return { tests: countMatches(src, /^func[ \t]+Test\w*/gm), suites: 0 };
    case "rust":
      return { tests: countMatches(src, /#\[test\]/g), suites: 0 };
    case "java":
      return { tests: countMatches(src, /@Test\b/g), suites: 0 };
    case "ts":
    case "js":
      return {
        tests: countMatches(src, /\b(?:it|test)(?:\.(?:only|skip|each|todo|concurrent))*\s*\(/g),
        suites: countMatches(src, /\bdescribe(?:\.(?:only|skip|each))*\s*\(/g),
      };
    default:
      return { tests: 0, suites: 0 };
  }
}

function entityPhrase(kind: "function" | "class", names: string[]): string | undefined {
  if (names.length === 0) return undefined;
  if (names.length === 1) return `${kind} ${names[0]}`;
  const plural = kind === "class" ? "classes" : "functions";
  return `${names.length} ${plural} (${names.slice(0, 3).join(", ")})`;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

const DDL_RE =
  /\b(create|alter|drop)\s+(?:or\s+replace\s+)?(?:unique\s+)?(?:temp(?:orary)?\s+)?(table|index|view|type|schema|extension|trigger|function|sequence)\s+(?:if\s+(?:not\s+)?exists\s+)?([A-Za-z_"`[][\w.$"`[\]]*)/gi;

function summarizeSql(src: string): string {
  const ops: string[] = [];
  for (const m of src.matchAll(DDL_RE)) {
    const action = (m[1] ?? "").toLowerCase();
    const kind = (m[2] ?? "").toLowerCase();
    const name = ident((m[3] ?? "").replace(/["`[\]]/g, ""));
    ops.push(name ? `${action} ${kind} ${name}` : `${action} ${kind}`);
  }
  if (ops.length > 0) {
    const shown = unique(ops).slice(0, 3);
    const more = unique(ops).length - shown.length;
    return `database migration: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
  }
  const kws = unique(
    [...src.matchAll(/\b(select|insert|update|delete)\b/gi)].map((m) => (m[1] ?? "").toLowerCase()),
  ).sort();
  return kws.length > 0 ? `ran SQL statements (${kws.join(", ")})` : "ran SQL statements";
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const SHELL_ALLOW = new Set([
  "ls", "cd", "mkdir", "rm", "cp", "mv", "cat", "echo", "touch", "chmod", "chown", "git", "npm", "npx", "yarn",
  "pnpm", "node", "pip", "pip3", "python", "python3", "brew", "cargo", "go", "make", "docker", "docker-compose",
  "kubectl", "curl", "wget", "tar", "unzip", "ssh", "scp", "rsync", "grep", "sed", "awk", "find", "sort", "tee",
  "export", "source", "apt", "apt-get", "apk", "systemctl", "psql", "redis-cli", "sqlite3", "pytest", "vitest",
  "jest", "tsc", "eslint", "prettier", "bash", "sh", "zsh", "terraform", "aws", "gcloud", "gh", "open", "kill",
  "ps", "lsof", "env", "bun", "deno", "uv", "poetry", "gem", "bundle", "mvn", "gradle",
]);
const PKG_MANAGERS = new Set(["npm", "yarn", "pnpm", "pip", "pip3", "brew", "cargo", "go", "apt", "apt-get", "bun", "uv", "poetry", "gem"]);
const INSTALL_SUBS = new Set(["install", "add", "i", "get"]);
const OTHER_SUBS = new Set(["remove", "uninstall", "update", "upgrade", "ci", "test", "build", "init"]);
const SAFE_FLAGS = new Set(["-g", "-d", "-s", "-e", "-y", "-o", "--save", "--save-dev", "--global", "--dev", "--no-save"]);
const PKG_TOKEN = /^@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)?$/;

function cleanPkgToken(tok: string): string | undefined {
  const t = tok.replace(/^["']|["']$/g, "").toLowerCase().replace(/(?<=.)@[^@/]*$/, "");
  if (!PKG_TOKEN.test(t) || t.length > 30) return undefined;
  if (t.length >= 20 && /\d/.test(t) && /[a-z]/.test(t)) return undefined;
  return ident(t.replace(/^@/, "").replace(/\//g, "-"));
}

function summarizeShell(src: string): string {
  const entries: string[] = [];
  let other = 0;
  for (const rawLine of src.split("\n")) {
    const line = rawLine.trim().replace(/^\$\s+/, "");
    if (!line) continue;
    for (const seg of line.split(/&&|\|\||;|\|/)) {
      const toks = seg.trim().split(/\s+/).filter(Boolean);
      while (toks.length && (/^[A-Za-z_]\w*=/.test(toks[0] ?? "") || toks[0] === "sudo")) toks.shift();
      const first = toks.shift();
      if (!first) continue;
      const cmd = (first.split("/").pop() ?? "").toLowerCase();
      if (!SHELL_ALLOW.has(cmd)) { other++; continue; }
      const sub = (toks[0] ?? "").toLowerCase();
      if (PKG_MANAGERS.has(cmd) && INSTALL_SUBS.has(sub)) {
        const pkgs: string[] = [];
        for (const tok of toks.slice(1)) {
          if (tok.startsWith("-")) {
            if (SAFE_FLAGS.has(tok.toLowerCase())) continue;
            break;
          }
          const p = cleanPkgToken(tok);
          if (!p) break;
          pkgs.push(p);
          if (pkgs.length >= 3) break;
        }
        entries.push([cmd, sub, ...pkgs].join(" "));
      } else if (PKG_MANAGERS.has(cmd) && OTHER_SUBS.has(sub)) {
        entries.push(`${cmd} ${sub}`);
      } else {
        entries.push(ident(cmd));
      }
    }
  }
  const shown = unique(entries).slice(0, 3);
  if (shown.length === 0) return "ran shell commands";
  const extra = unique(entries).length - shown.length + other;
  return `ran ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
}

// ---------------------------------------------------------------------------
// summarizeCode
// ---------------------------------------------------------------------------

function stripDiff(code: string): string {
  return code
    .split("\n")
    .filter((l) => !/^(\+\+\+|---|@@|diff |index )/.test(l))
    .map((l) => l.replace(/^[+-]/, ""))
    .join("\n");
}

export function summarizeCode(code: string, opts: SummarizeOptions = {}): string {
  if (!code || !code.trim()) return "empty change";

  let lang: Lang | undefined = normalizeLang(opts.language) ?? langFromPath(opts.filePath);
  let src = code;
  let forcedModified = false;
  if (lang === "diff") {
    src = stripDiff(code);
    forcedModified = true;
    lang = langFromPath(opts.filePath) === "diff" ? undefined : langFromPath(opts.filePath);
  }
  if (!lang) lang = sniffLang(src);

  const isNew = opts.isNewFile === true;
  const verb = isNew || (opts.isNewFile === undefined && !forcedModified) ? "added" : "modified";
  const path = displayPath(opts.filePath);
  const where = isNew ? " in new file" : path && opts.isNewFile === false ? ` in ${path}` : "";
  const lines = code.split("\n").filter((l) => l.trim()).length;
  const large = lines >= 100 ? " (large change)" : "";

  if (lang === "json" || lang === "config") return `${verb === "added" && isNew ? "added" : "edited"} config file${where}`;
  if (lang === "md") return `edited documentation${where}`;
  if (lang === "sh") return summarizeShell(scrub(src, "sh", true));
  if (lang === "sql") {
    const sql = scrub(src, "sql", true);
    return summarizeSql(sql) + where;
  }

  const importsSrc = scrub(src, lang, true);
  const bare = scrub(src, lang, false);

  const { tests, suites } = countTests(bare, lang);
  if (tests > 0 || suites > 0) {
    return `${verb} test suite (${tests} ${tests === 1 ? "test" : "tests"})${where}`;
  }

  const items: string[] = [];
  const roots = extractImports(importsSrc, lang);
  if (roots.length > 0) {
    if (isNew) {
      const nouns = unique(roots.map(libNoun).filter((n): n is string => Boolean(n))).slice(0, 3);
      items.push(...nouns);
      const rest = roots.filter((r) => !libNoun(r)).map(displayPackage).filter(Boolean).slice(0, 3);
      if (rest.length > 0) items.push(`import of ${rest.join(", ")}`);
    } else {
      const names = roots.map(displayPackage).filter(Boolean).slice(0, 3);
      if (names.length > 0) items.push(`import of ${names.join(", ")}`);
    }
  }

  const ents = extractEntities(bare, lang);
  const fn = entityPhrase("function", ents.functions);
  const cls = entityPhrase("class", ents.classes);
  if (fn) items.push(fn);
  if (cls) items.push(cls);

  if (items.length === 0) {
    const bucket = lines <= 10 ? "small" : lines >= 100 ? "large" : "medium";
    return `${verb} ${bucket} ${LANG_LABEL[lang]} change${where}`;
  }
  return `${verb} ${items.join(" and ")}${where}${large}`;
}

// ---------------------------------------------------------------------------
// summarizeText
// ---------------------------------------------------------------------------

function tag(code: string, language: string | undefined): string {
  return `[summary: ${summarizeCode(code, language ? { language } : {})}]`;
}

function replaceFences(text: string): string {
  const fenceRe = /(`{3,})|^([ \t]*)(~{3,})/gm;
  let out = "";
  let pos = 0;
  fenceRe.lastIndex = 0;
  for (;;) {
    const m = fenceRe.exec(text);
    if (!m) break;
    const fence = m[1] ?? m[3] ?? "";
    const idx = m.index + (m[2]?.length ?? 0);
    const ch = fence[0] ?? "`";
    const n = fence.length;
    const afterFence = idx + n;
    const lineStart = text.lastIndexOf("\n", idx - 1) + 1;
    const atLineStart = text.slice(lineStart, idx).trim() === "";
    let lineEnd = text.indexOf("\n", afterFence);
    const hasNewline = lineEnd !== -1;
    if (!hasNewline) lineEnd = text.length;
    const firstLine = text.slice(afterFence, lineEnd);

    let language: string | undefined;
    let bodyStart: number;
    if (atLineStart) {
      language = firstLine.trim().split(/\s+/)[0] || undefined;
      bodyStart = hasNewline ? lineEnd + 1 : text.length;
    } else if (hasNewline && /^[ \t]*[\w+#.-]*[ \t]*$/.test(firstLine)) {
      language = firstLine.trim() || undefined;
      bodyStart = lineEnd + 1;
    } else {
      bodyStart = afterFence;
    }

    let body: string;
    let end: number;
    if (atLineStart) {
      const closeRe = new RegExp(`^[ \\t]*\\${ch}{${n},}[ \\t]*$`, "m");
      const rest = text.slice(bodyStart);
      const cm = closeRe.exec(rest);
      if (cm) {
        body = rest.slice(0, cm.index);
        end = bodyStart + cm.index + cm[0].length;
      } else {
        body = rest;
        end = text.length;
      }
    } else {
      const close = text.indexOf(ch.repeat(n), bodyStart);
      if (close === -1) {
        body = text.slice(bodyStart);
        end = text.length;
      } else {
        body = text.slice(bodyStart, close);
        end = close + n;
        while (text[end] === ch) end++;
      }
    }

    out += text.slice(pos, idx) + tag(body, language);
    pos = end;
    fenceRe.lastIndex = end;
  }
  return out + text.slice(pos);
}

const INDENTED = /^(?: {4,}|\t)\S/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

function isCodeLine(l: string): boolean {
  return INDENTED.test(l) && !LIST_ITEM.test(l) && !l.includes("[summary:");
}

function replaceIndented(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!isCodeLine(line)) {
      out.push(line);
      i++;
      continue;
    }
    // Extend run: code lines, allowing blank lines between code lines.
    let last = i;
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j] ?? "";
      if (isCodeLine(l)) last = j;
      else if (l.trim() !== "") break;
      j++;
    }
    const run = lines.slice(i, last + 1);
    if (run.filter((l) => l.trim()).length >= 3) {
      out.push(tag(run.map((l) => l.replace(/^(?: {4}|\t)/, "")).join("\n"), undefined));
      i = last + 1;
    } else {
      out.push(line);
      i++;
    }
  }
  return out.join("\n");
}

export function summarizeText(text: string): string {
  if (!text) return "";
  return redactText(replaceIndented(replaceFences(text)));
}
