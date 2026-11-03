import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { summarizeCode, summarizeText } from '../../src/ingest/privacy/summarize.js';

/** Literals / comments planted in code samples. None may ever appear in output. */
const FORBIDDEN_LITERALS = [
  'hunter2-secret-value',
  'sk-live-9999abcd',
  'sk-ant-api03',
  'TODO',
  'password leak',
  'abc123',
  'sekret',
];

function expectNoLeak(out: string): void {
  for (const lit of FORBIDDEN_LITERALS) {
    expect(out, `output leaked "${lit}": ${out}`).not.toContain(lit);
  }
}

describe('summarizeCode: basic structure', () => {
  it('new file importing redis -> mentions Redis client and new file', () => {
    const out = summarizeCode("import Redis from 'redis';\nconst client = new Redis();", {
      isNewFile: true,
      filePath: 'src/cache.ts',
    });
    expect(out).toContain('Redis client');
    expect(out).toContain('new file');
  });

  it('function in existing file -> modified function parseConfig in src/config.ts', () => {
    const out = summarizeCode('export function parseConfig(raw: string) {\n  return JSON.parse(raw);\n}', {
      filePath: 'src/config.ts',
      isNewFile: false,
    });
    expect(out).toBe('modified function parseConfig in src/config.ts');
  });

  it('four functions -> count plus at most 3 names', () => {
    const code = [
      'function alpha() {}',
      'function beta() {}',
      'function gamma() {}',
      'function delta() {}',
    ].join('\n');
    const out = summarizeCode(code, { language: 'ts' });
    expect(out).toContain('4 functions');
    expect(out).toContain('alpha');
    expect(out).toContain('beta');
    expect(out).toContain('gamma');
    expect(out).not.toContain('delta');
  });

  it('two classes -> count plus names', () => {
    const code = 'class Alpha {}\n\nclass Beta {}\n';
    const out = summarizeCode(code, { language: 'ts' });
    expect(out).toContain('2 classes');
    expect(out).toContain('Alpha');
    expect(out).toContain('Beta');
  });

  it('imports only -> names package roots', () => {
    const out = summarizeCode("import fs from 'fs';\nimport path from 'node:path';\n", { language: 'ts' });
    expect(out).toContain('import of');
    expect(out).toContain('fs');
    expect(out).toContain('path');
  });

  it('relative imports are not named', () => {
    const out = summarizeCode(
      "import { x } from './utils/secret-helper';\nimport y from '../lib/internal';\n",
      { language: 'ts' },
    );
    expect(out).not.toContain('import of');
    expect(out).not.toContain('utils');
    expect(out).not.toContain('secret-helper');
    expect(out).not.toContain('lib');
    expect(out).not.toContain('internal');
    expect(out).toContain('TypeScript change');
  });
});

describe('summarizeCode: tests', () => {
  it('vitest describe/it -> counts tests', () => {
    const code = [
      "import { describe, it } from 'vitest';",
      "describe('x', () => {",
      "  it('a', () => {});",
      "  it('b', () => {});",
      '});',
    ].join('\n');
    const out = summarizeCode(code, { filePath: 'test/x.test.ts', isNewFile: false });
    expect(out).toMatch(/test suite \(2 tests\)/);
  });

  it('single test uses singular "test"', () => {
    const out = summarizeCode("describe('x', () => {\n  it('a', () => {});\n});", { language: 'ts' });
    expect(out).toMatch(/test suite \(1 test\)/);
  });

  it('python def test_ functions are counted', () => {
    const code = 'def test_one():\n    assert True\n\ndef test_two():\n    assert True\n';
    const out = summarizeCode(code, { language: 'py' });
    expect(out).toMatch(/test suite \(2 tests\)/);
  });
});

describe('summarizeCode: SQL', () => {
  it('create table -> database migration', () => {
    const out = summarizeCode('CREATE TABLE users (id int);', { language: 'sql' });
    expect(out).toContain('database migration');
    expect(out).toContain('create table users');
  });

  it('alter and drop table -> database migration', () => {
    const out = summarizeCode('ALTER TABLE users ADD COLUMN email text;\nDROP TABLE old_users;', {
      language: 'sql',
    });
    expect(out).toContain('database migration');
    expect(out).toContain('alter table users');
    expect(out).toContain('drop table old_users');
  });

  it('long SQL identifier is truncated to 40 chars', () => {
    const out = summarizeCode(`CREATE TABLE ${'t'.repeat(60)} (id int);`, { language: 'sql' });
    expect(out).toContain('t'.repeat(40));
    expect(out).not.toContain('t'.repeat(41));
  });
});

describe('summarizeCode: shell and config', () => {
  it("'npm install redis' -> names the install", () => {
    const out = summarizeCode('npm install redis', { language: 'sh' });
    expect(out).toContain('npm install redis');
  });

  it('JSON config -> config file', () => {
    const out = summarizeCode('{"name": "x", "version": "1.0.0"}', {
      filePath: 'package.json',
      isNewFile: false,
    });
    expect(out).toContain('config file');
    expect(out).toContain('package.json');
    expect(out).not.toContain('1.0.0');
  });
});

describe('summarizeCode: diffs', () => {
  it('diff fences are summarized as modified', () => {
    const diff = ['--- a/src/x.ts', '+++ b/src/x.ts', '@@ -1 +1 @@', '-const a = 1;', '+const a = 2;'].join('\n');
    const out = summarizeCode(diff, { language: 'diff' });
    expect(out).toMatch(/^modified /);
    expect(out).not.toContain('const a');
  });
});

describe('summarizeCode: other languages', () => {
  it('python new file with import and class/function', () => {
    const code = 'import requests\n\ndef fetch(url):\n    return requests.get(url)\n\nclass Client:\n    pass\n';
    const out = summarizeCode(code, { filePath: 'app.py', isNewFile: true });
    expect(out).toContain('HTTP client');
    expect(out).toContain('function fetch');
    expect(out).toContain('class Client');
  });

  it('go: func, struct, and import', () => {
    const code = 'package main\n\nimport "github.com/go-redis/redis/v8"\n\nfunc Run() {}\n\ntype Cache struct {\n}\n';
    const out = summarizeCode(code, { language: 'go', isNewFile: true });
    expect(out).toContain('Redis client');
    expect(out).toContain('function Run');
    expect(out).toContain('class Cache');
  });

  it('rust: fn, struct, and use', () => {
    const code = 'use serde::Deserialize;\n\npub struct Config {\n    pub name: String,\n}\n\nfn load() -> Config {\n    todo!()\n}\n';
    const out = summarizeCode(code, { language: 'rust' });
    expect(out).toContain('import of serde');
    expect(out).toContain('function load');
    expect(out).toContain('class Config');
  });

  it('java: class, method, and import', () => {
    const code = [
      'import org.springframework.web.Controller;',
      '',
      'public class UserService {',
      '    public void save(User u) {',
      '    }',
      '}',
    ].join('\n');
    const out = summarizeCode(code, { language: 'java' });
    expect(out).toContain('org.springframework');
    expect(out).toContain('function save');
    expect(out).toContain('class UserService');
  });
});

describe('summarizeCode: fallback phrases and size', () => {
  it('small change (<=10 lines, no entities)', () => {
    const out = summarizeCode('const a = 1;\nconst b = 2;', { filePath: 'src/a.ts', isNewFile: false });
    expect(out).toBe('modified small TypeScript change in src/a.ts');
  });

  it('medium change (11-99 lines, no entities)', () => {
    const code = Array.from({ length: 50 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const out = summarizeCode(code, { language: 'ts', isNewFile: true });
    expect(out).toBe('added medium TypeScript change in new file');
  });

  it('large change (100+ lines, no entities) uses large phrase', () => {
    const code = Array.from({ length: 120 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const out = summarizeCode(code, { language: 'ts' });
    expect(out).toBe('added large TypeScript change');
  });

  it('100+ lines with entities gets " (large change)" suffix', () => {
    const body = Array.from({ length: 100 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const out = summarizeCode(`function foo() {}\n${body}`, { language: 'ts' });
    expect(out).toContain('function foo');
    expect(out).toMatch(/\(large change\)$/);
  });

  it('fewer than 100 lines with entities has no large suffix', () => {
    const out = summarizeCode('function foo() {}', { language: 'ts' });
    expect(out).not.toContain('large change');
  });
});

describe('summarizeCode: file paths', () => {
  it.each([
    ['.env', '.env'],
    ['config/secrets.json', 'secrets'],
    ['/home/u/.ssh/id_rsa.pem', 'id_rsa'],
  ])('sensitive path %s is omitted from output', (filePath, marker) => {
    const out = summarizeCode('function f() {}', { filePath, isNewFile: false });
    expect(out).not.toContain(marker);
    expect(out).not.toContain('.env');
    expect(out).not.toContain('.pem');
    expect(out).not.toContain('.ssh');
    expect(out).not.toContain('/');
  });

  it('absolute path is trimmed to last 3 segments', () => {
    const out = summarizeCode('function parseConfig() {}', {
      filePath: '/Users/alice/work/project/src/config.ts',
      isNewFile: false,
    });
    expect(out).toBe('modified function parseConfig in project/src/config.ts');
    expect(out).not.toContain('Users');
    expect(out).not.toContain('alice');
  });
});

describe('summarizeCode: path username scrubbing', () => {
  const run = (filePath: string) => summarizeCode('function f() {}', { filePath, isNewFile: false });

  it.each([
    ['/home/alice/a.ts', 'alice', '~/a.ts'],
    ['/Users/dharshinimarudhu/personify/src/x.ts', 'dharshinimarudhu', '~/personify/src/x.ts'],
    ['C:\\Users\\bob\\app\\x.ts', 'bob', '~/app/x.ts'],
    ['/root/proj/a.ts', 'root', '~/proj/a.ts'],
  ])('%s hides the username', (filePath, user, shown) => {
    const out = run(filePath);
    expect(out).toContain('~');
    expect(out).toContain(shown);
    expect(out).not.toContain(user);
    expect(out).not.toContain('Users');
    expect(out).not.toContain('home/');
  });

  it('never emits the real home directory', () => {
    const home = homedir();
    const out = run(`${home}/proj/src/a.ts`);
    expect(out).toContain('~/proj/src/a.ts');
    expect(out).not.toContain(home);
    const user = home.split('/').filter(Boolean).pop() ?? '';
    if (user.length > 2) expect(out).not.toContain(user);
  });

  it('deep non-home absolute paths still trim to last 3 segments', () => {
    expect(run('/srv/a/b/c/d.ts')).toContain('in b/c/d.ts');
  });
});

describe('summarizeCode: privacy (hard requirement)', () => {
  it('TypeScript: string literals, comments, API keys are not emitted', () => {
    const code = [
      "// TODO fix password leak",
      "const TOKEN = 'hunter2-secret-value';",
      "const key = 'sk-ant-api03-AAAABBBBCCCCDDDD1111';",
      '/* hunter2-secret-value */',
      "export function login() {",
      "  return fetch('https://x', { headers: { 'x': 'hunter2-secret-value' } });",
      '}',
    ].join('\n');
    expectNoLeak(summarizeCode(code, { language: 'ts' }));
    expectNoLeak(summarizeCode(code, { filePath: 'src/auth.ts', isNewFile: true }));
  });

  it('Python: comments, literals, and URL credentials are not emitted', () => {
    const code = [
      '# TODO fix password leak',
      'import psycopg',
      'API_KEY = "sk-live-9999abcd"',
      '"""docstring with hunter2-secret-value"""',
      'def connect():',
      '    return psycopg.connect("postgres://u:hunter2-secret-value@h/db")',
    ].join('\n');
    expectNoLeak(summarizeCode(code, { language: 'py' }));
    expectNoLeak(summarizeCode(code, { filePath: 'db.py', isNewFile: true }));
  });

  it('SQL with literal values and comments is not emitted', () => {
    const code = [
      "-- TODO fix password leak",
      "INSERT INTO users (email, pw) VALUES ('alice@example.com', 'hunter2-secret-value');",
      "SELECT * FROM users WHERE token = 'abc123secret';",
      "UPDATE users SET pw = 'sk-live-9999abcd' WHERE id = 1;",
    ].join('\n');
    const out = summarizeCode(code, { language: 'sql' });
    expectNoLeak(out);
    expect(out).not.toContain('alice');
    expect(out).not.toContain('example.com');
  });

  it('shell with --token and export KEY=... is not emitted', () => {
    const code = [
      'curl -H "Authorization: x" https://api.example.com --token abc123',
      'export KEY=sekret',
      'npm install redis --token abc123 # TODO fix password leak',
    ].join('\n');
    const out = summarizeCode(code, { language: 'sh' });
    expectNoLeak(out);
    expect(out).not.toContain('KEY');
    expect(out).not.toContain('Authorization');
  });

  it('shell: secret-looking package token is not emitted as a package name', () => {
    const out = summarizeCode('npm install hunter2-secret-value', { language: 'sh' });
    expectNoLeak(out);
    expect(out).toBe('ran npm install');
  });

  it('Go: literals and comments are not emitted', () => {
    const code = [
      'package main',
      'import "fmt"',
      'const apiKey = "sk-live-9999abcd"',
      '// TODO fix password leak',
      'func Send() { fmt.Println("hunter2-secret-value") }',
    ].join('\n');
    expectNoLeak(summarizeCode(code, { language: 'go' }));
  });

  it('Rust: literals and comments are not emitted', () => {
    const code = [
      '// TODO fix password leak',
      'const KEY: &str = "sk-live-9999abcd";',
      'fn run() { println!("hunter2-secret-value"); }',
    ].join('\n');
    expectNoLeak(summarizeCode(code, { language: 'rust' }));
  });

  it('Java: literals and comments are not emitted', () => {
    const code = [
      '// TODO fix password leak',
      'public class Auth {',
      '  private static final String KEY = "sk-live-9999abcd";',
      '  public void login() { String p = "hunter2-secret-value"; }',
      '}',
    ].join('\n');
    expectNoLeak(summarizeCode(code, { language: 'java' }));
  });

  it('100-char function name is truncated to 40 chars', () => {
    const name = 'x'.repeat(100);
    const out = summarizeCode(`function ${name}() {}`, { language: 'ts' });
    expect(out).toContain('x'.repeat(40));
    expect(out).not.toContain('x'.repeat(41));
  });

  it('100-char python class name is truncated to 40 chars', () => {
    const name = 'C'.repeat(100);
    const out = summarizeCode(`class ${name}:\n    pass\n`, { language: 'py' });
    expect(out).toContain('C'.repeat(40));
    expect(out).not.toContain('C'.repeat(41));
  });

  it('identifiers with odd / unicode characters are sanitized', () => {
    // Identifier regex stops at non-ASCII; output must stay printable ASCII.
    const out = summarizeCode('function na\u00efve\u202e_fn() {}\nfunction a$b_c() {}', { language: 'ts' });
    expect(out).toMatch(/^[\x20-\x7e]*$/);
    expect(out).not.toMatch(/[\u00ef\u202e]/);
  });

  it('unicode/odd package token in install is dropped', () => {
    const out = summarizeCode('npm install "weird\u202epkg\'s"', { language: 'sh' });
    expect(out).toMatch(/^[\x20-\x7e]*$/);
    expect(out).not.toContain('weird');
  });

  it('output is deterministic', () => {
    const code = "import Redis from 'redis';\nexport function a() {}\nclass B {}";
    const opts = { filePath: 'src/x.ts', isNewFile: false };
    const first = summarizeCode(code, opts);
    for (let i = 0; i < 20; i++) {
      expect(summarizeCode(code, opts)).toBe(first);
    }
  });
});

describe('summarizeText', () => {
  it('empty string -> empty string', () => {
    expect(summarizeText('')).toBe('');
  });

  it('prose with no code is unchanged', () => {
    const text = 'Just a plain sentence with no code.';
    expect(summarizeText(text)).toBe(text);
  });

  it('prose around code is preserved', () => {
    const text = 'Please refactor the parser.\n\nKeep the API stable.';
    expect(summarizeText(text)).toBe(text);
  });

  it('fenced block with language tag is replaced with summary', () => {
    const text = "Here:\n```ts\nconst a = 'hunter2-secret-value';\nfunction foo() {}\n```\nDone.";
    expect(summarizeText(text)).toBe('Here:\n[summary: added function foo]\nDone.');
  });

  it('fenced block without language tag is replaced', () => {
    const text = 'Try:\n```\nfunction bar() {}\n```\nOk.';
    expect(summarizeText(text)).toBe('Try:\n[summary: added function bar]\nOk.');
  });

  it('~~~ fenced block is replaced', () => {
    const text = 'Run:\n~~~python\ndef hello():\n    pass\n~~~\nEnd.';
    const out = summarizeText(text);
    expect(out).toBe('Run:\n[summary: added function hello]\nEnd.');
  });

  it('unterminated fence is replaced through end of text', () => {
    const text = "Look:\n```ts\nfunction zed() { return 'hunter2-secret-value'; }";
    const out = summarizeText(text);
    expect(out).toBe('Look:\n[summary: added function zed]');
    expectNoLeak(out);
  });

  it('multiple fenced blocks are each replaced', () => {
    const text = 'A:\n```ts\nfunction one() {}\n```\nB:\n```ts\nfunction two() {}\n```\n';
    const out = summarizeText(text);
    expect(out).toBe('A:\n[summary: added function one]\nB:\n[summary: added function two]\n');
  });

  it('inline triple-backtick code is replaced', () => {
    const text = 'Use ```const x = 1``` inline here.';
    const out = summarizeText(text);
    expect(out).toContain('[summary:');
    expect(out).not.toContain('const x = 1');
    expect(out.startsWith('Use ')).toBe(true);
    expect(out.endsWith(' inline here.')).toBe(true);
  });

  it('3+ line indented code block is replaced', () => {
    const text = 'Example:\n\n    function a() {}\n    function b() {}\n    function c() {}\n\nAfter.';
    const out = summarizeText(text);
    expect(out).toBe('Example:\n\n[summary: added 3 functions (a, b, c)]\n\nAfter.');
  });

  it('nested markdown bullet lists are NOT replaced', () => {
    const text = '- item one\n    - nested a\n    - nested b\n    - nested c';
    expect(summarizeText(text)).toBe(text);
  });

  it('numbered nested list is NOT replaced', () => {
    const text = '1. one\n    1. sub a\n    2. sub b\n    3. sub c';
    expect(summarizeText(text)).toBe(text);
  });

  it('2-line indented text is NOT replaced', () => {
    const text = 'Para:\n\n    line one\n    line two\n\nEnd.';
    expect(summarizeText(text)).toBe(text);
  });

  it('secrets in prose are redacted (AWS key, email)', () => {
    const text = 'Contact bob@example.com and use AKIAIOSFODNN7EXAMPLE for S3.';
    const out = summarizeText(text);
    expect(out).not.toContain('bob@example.com');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).toContain('S3.');
  });
});
