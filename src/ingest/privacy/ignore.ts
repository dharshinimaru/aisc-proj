import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import ignore from 'ignore';

export interface IntentIgnore {
  ignores(relPath: string): boolean;
  filter(paths: string[]): string[];
  patterns: string[];
  error?: string;
}

export interface LoadOpts {
  /** Defaults to ~/.personify/intentignore. Overridable for tests. */
  globalPath?: string;
}

/** Returns lines, [] if missing, or throws for any other read error. */
function readPatterns(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** Normalize to repo-relative posix path, or null if outside the repo / unusable. */
function normalizeRel(p: string): string | null {
  if (typeof p !== 'string') return null;
  let s = p.replace(/\\/g, '/');
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) return null;
  s = path.posix.normalize(s);
  if (s === '..' || s.startsWith('../')) return null;
  if (s === '.' || s === './') return '';
  return s.replace(/^\.\//, '');
}

export function loadIntentIgnore(repoRoot: string, opts: LoadOpts = {}): IntentIgnore {
  const globalPath = opts.globalPath ?? path.join(homedir(), '.personify', 'intentignore');
  const files = [globalPath, path.join(repoRoot, '.intentignore')];
  const ig = ignore();
  const patterns: string[] = [];
  let error: string | undefined;
  try {
    for (const f of files) {
      const lines = readPatterns(f);
      ig.add(lines);
      for (const l of lines) {
        const t = l.trim();
        if (t && !t.startsWith('#')) patterns.push(t);
      }
    }
  } catch (e) {
    error = `could not read intentignore: ${(e as Error).message}`;
  }

  // Fail closed on read errors: ignore everything.
  const ignores = (relPath: string): boolean => {
    if (error) return true;
    const n = normalizeRel(relPath);
    if (n === null) return true;
    if (n === '') return false;
    try {
      return ig.ignores(n);
    } catch {
      return true;
    }
  };

  const result: IntentIgnore = {
    ignores,
    filter: (paths) => paths.filter((p) => !ignores(p)),
    patterns,
  };
  if (error) result.error = error;
  return result;
}

function normalizeRepo(r: string): string {
  let s = r.trim();
  if (s === '~') s = homedir();
  else if (s.startsWith('~/')) s = path.join(homedir(), s.slice(2));
  if (path.isAbsolute(s)) return path.resolve(s); // also strips trailing slashes
  return s.replace(/\/+$/, '');
}

/** Opt-in: empty list includes nothing. Exact, case-sensitive match on name or absolute path. */
export function isRepoIncluded(repo: string, includedRepos: string[]): boolean {
  if (!repo || !includedRepos?.length) return false;
  const target = normalizeRepo(repo);
  if (!target) return false;
  return includedRepos.some((r) => {
    const n = normalizeRepo(r);
    return n !== '' && n === target;
  });
}

export function shouldIngest(
  opts: { repoRoot: string; repoName: string; includedRepos: string[]; relPath?: string },
  ig?: IntentIgnore,
): boolean {
  const included =
    isRepoIncluded(opts.repoName, opts.includedRepos) ||
    isRepoIncluded(opts.repoRoot, opts.includedRepos);
  if (!included) return false;
  const matcher = ig ?? loadIntentIgnore(opts.repoRoot);
  if (matcher.error) return false;
  if (opts.relPath === undefined) return true;
  return !matcher.ignores(opts.relPath);
}
