/**
 * Secret / PII redaction. Pure, dependency-free, idempotent.
 *
 * Rules are applied in order, most specific first. Each replacement is a typed
 * placeholder `[REDACTED:<type>]`; no pattern can match a placeholder, so
 * redacting already-redacted text is a no-op. All quantifiers are bounded (or
 * run over a restricted character class) to avoid catastrophic backtracking
 * on large transcripts.
 */

export interface RedactionResult {
  text: string;
  counts: Record<string, number>;
}

type Replacer = (match: string, ...groups: any[]) => string | null;

interface Rule {
  type: string;
  re: RegExp;
  /** Return the replacement, or null to keep the match unchanged. */
  replace?: Replacer;
}

const ph = (type: string): string => `[REDACTED:${type}]`;

// ---------- helpers ----------

const NON_VALUES = new Set([
  'null', 'none', 'nil', 'true', 'false', 'undefined', 'new', 'await', 'async',
  'this', 'self', 'string', 'str', 'bool', 'number', 'int', 'any', 'required',
  'optional', 'process', 'require', 'function', 'os', 'env', 'getenv',
  'input', 'prompt', 'args', 'params', 'config', 'secret', 'password', 'token',
]);

/** Decide whether an unquoted value after `name=` / `name:` looks like a real secret. */
function looksLikeSecretValue(value: string, op: string): boolean {
  if (value.startsWith('[REDACTED')) return false;
  if (/^[$<{%@]/.test(value)) return false; // $VAR, <placeholder>, {{tmpl}}, %s
  if (/[()[\]<{]/.test(value)) return false; // call / generic / type expression
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value)) return false; // process.env.X, req.body.x
  if (NON_VALUES.has(value.toLowerCase())) return false;
  // `name: word` is usually prose or a type annotation; require a digit/symbol.
  if (op === ':' && /^[A-Za-z]+$/.test(value)) return false;
  return true;
}

function ipv4Replace(m: string, ...rest: any[]): string | null {
  const offset = rest[rest.length - 2] as number;
  const whole = rest[rest.length - 1] as string;
  if (m.startsWith('127.') || m === '0.0.0.0') return null;
  // "version 1.2.3.4" style context
  const before = whole.slice(Math.max(0, offset - 12), offset);
  if (/(?:^|[^a-z0-9])(?:version|ver\.?|release|v)\s*$/i.test(before)) return null;
  return ph('ip');
}

function ipv6Replace(m: string): string | null {
  if (m === '::' || m === '::1') return null;
  const colons = (m.match(/:/g) ?? []).length;
  const dbl = m.split('::').length - 1;
  if (dbl > 1 || m.includes(':::')) return null;
  if (!/^[0-9a-f:]+$/i.test(m)) return null;
  const groups = m.split(':').filter((g) => g.length > 0);
  if (groups.some((g) => g.length > 4)) return null;
  if (dbl === 1) {
    if (groups.length < 2 || groups.length > 7) return null;
  } else {
    // no "::" -> must be exactly 8 groups (7 colons), no empty groups
    if (colons !== 7 || groups.length !== 8) return null;
  }
  return ph('ip');
}

function phoneReplace(m: string): string | null {
  const digits = m.replace(/\D/g, '').length;
  if (digits < 8 || digits > 15) return null;
  return ph('phone');
}

function assignmentReplace(
  match: string,
  head: string,
  dq: string | undefined,
  sq: string | undefined,
  bare: string | undefined,
): string | null {
  const type = /pass/i.test(head) ? 'password' : 'token';
  const op = head.trimEnd().endsWith('=') ? '=' : ':';
  if (dq !== undefined || sq !== undefined) {
    const v = (dq ?? sq) as string;
    if (v.startsWith('[REDACTED') || /^(?:\$\{|\{\{|<|%)/.test(v)) return null;
    const q = dq !== undefined ? '"' : "'";
    return `${head}${q}${ph(type)}${q}`;
  }
  if (bare === undefined || !looksLikeSecretValue(bare, op)) return null;
  return `${head}${ph(type)}`;
}

// ---------- rules (order matters) ----------

const B64 = 'A-Za-z0-9+/=';

const RULES: Rule[] = [
  // PEM private key blocks (multi-line); then truncated blocks with no END line.
  {
    type: 'private_key',
    re: /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,30}PRIVATE KEY-----/g,
  },
  {
    type: 'private_key',
    re: new RegExp(`-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY-----[${B64}\\s]{20,}`, 'g'),
  },

  // scheme://user:pass@host -> keep scheme and host
  {
    type: 'url_credentials',
    re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@]{1,128}:[^\s/@]{1,256}@/gi,
    replace: (_m, scheme: string) => `${scheme}${ph('url_credentials')}@`,
  },

  // JWT
  {
    type: 'token',
    re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  },

  // Vendor-prefixed keys
  { type: 'token', re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])[spr]k_(?:live|test)_[A-Za-z0-9]{10,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{10,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },

  // AWS
  { type: 'aws_key', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}(?![A-Za-z0-9])/g },
  {
    type: 'aws_key',
    re: /(aws_?secret_?(?:access_?)?key["']?\s*[=:]\s*["']?)[A-Za-z0-9/+=]{30,60}/gi,
    replace: (_m, head: string) => `${head}${ph('aws_key')}`,
  },

  // Authorization headers, then bare "Bearer <token-looking>"
  {
    type: 'token',
    re: /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)(?!\[REDACTED)[^\s"',;]{1,512}/gi,
    replace: (_m, head: string) => `${head}${ph('token')}`,
  },
  {
    type: 'token',
    re: /(\bBearer\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,512}/g,
    replace: (_m, head: string) => `${head}${ph('token')}`,
  },

  // Generic NAME=value / NAME: value (value only is redacted)
  {
    type: 'password', // refined per-match (password|token)
    re: /((?:password|passwd|secret|token|api[_-]?key|apikey)(?:[_-]?(?:key|secret|value|id|hash|string))?\\*["']?[ \t]*[=:][ \t]*)(?:\\?"([^"\\\n]{3,300})\\?"|'([^'\n]{3,300})'|([^\s"',;)}\]]{4,300}))/gi,
    replace: assignmentReplace as Replacer,
  },

  // Email
  {
    type: 'email',
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g,
  },

  // IPv4 (valid octets only; loopback / unspecified kept)
  {
    type: 'ip',
    re: /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\w|-[A-Za-z]|\.\d)/g,
    replace: ipv4Replace as Replacer,
  },

  // IPv6 (candidate token, then validated)
  {
    type: 'ip',
    re: /(?<![\w:.])[0-9a-fA-F:]{3,45}(?!\w|:|\.\d)/g,
    replace: ipv6Replace,
  },

  // Phone: international (+CC ...) and US (xxx) xxx-xxxx / xxx-xxx-xxxx
  {
    type: 'phone',
    re: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}(?!\w)/g,
    replace: phoneReplace,
  },
  {
    type: 'phone',
    re: /(?<![\w.-])(?:\(\d{3}\)[ .-]?|\d{3}[-. ])\d{3}[-. ]\d{4}(?![\w-]|\.\d)/g,
    replace: phoneReplace,
  },
];

export function redact(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args: any[]) => {
      const m = args[0] as string;
      let out: string | null;
      let type = rule.type;
      if (rule.replace) {
        out = rule.replace(m, ...args.slice(1));
        if (out !== null && rule.replace === (assignmentReplace as Replacer)) {
          type = out.includes('[REDACTED:password]') ? 'password' : 'token';
        }
      } else {
        out = ph(rule.type);
      }
      if (out === null) return m;
      counts[type] = (counts[type] ?? 0) + 1;
      return out;
    });
  }
  return { text, counts };
}

export function redactText(input: string): string {
  return redact(input).text;
}
