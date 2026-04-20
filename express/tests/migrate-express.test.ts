/* eslint-disable */
// Unit tests for scripts/migrate-express.mjs
// Spawns the script as a subprocess against tmp fixtures and inspects output.

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'migrate-express.mjs');

describe('migrate-express script', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moro-migrate-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (args: string[] = []) =>
    execFileSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8' });

  it('rewrites CommonJS require + express() + router/json/urlencoded/static', () => {
    const input = `
const express = require('express');
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/public', express.static('./public'));
const router = express.Router();
app.use('/api', router);
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('files changed:   1');

    const out = readFileSync(join(dir, 'app.js'), 'utf8');
    expect(out).toContain("require('@morojs/moro')");
    expect(out).toContain('createApp()');
    expect(out).toContain('json()');
    expect(out).toContain('urlencoded({ extended: true })');
    expect(out).toContain("staticFiles('./public')");
    expect(out).toContain('createRouter()');
    expect(out).not.toContain('express.');
    expect(out).not.toContain("require('express')");
  });

  it('rewrites ESM default + named imports', () => {
    const input = `import express, { Router } from 'express';
const app = express();
const r = Router();
app.use('/api', r);
`;
    writeFileSync(join(dir, 'esm.ts'), input);

    run(['--write']);
    const out = readFileSync(join(dir, 'esm.ts'), 'utf8');
    expect(out).toContain("from '@morojs/moro'");
    expect(out).toContain('createApp()');
    // `Router` as a named import is kept (we export it as an alias for createRouter)
    expect(out).toContain('{ Router }');
  });

  it('dry-run does not modify files', () => {
    const input = `const express = require('express');\nconst app = express();\n`;
    writeFileSync(join(dir, 'a.js'), input);

    const stdout = run();
    expect(stdout).toContain('dry-run');
    expect(stdout).toContain('Re-run with');

    const out = readFileSync(join(dir, 'a.js'), 'utf8');
    expect(out).toBe(input); // unchanged
  });

  it('skips node_modules and dist', () => {
    mkdirSync(join(dir, 'node_modules'));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(
      join(dir, 'node_modules', 'x.js'),
      `const express = require('express'); express();`
    );
    writeFileSync(join(dir, 'dist', 'y.js'), `const express = require('express'); express();`);
    writeFileSync(join(dir, 'app.js'), `const express = require('express'); express();`);

    run(['--write']);

    expect(readFileSync(join(dir, 'node_modules', 'x.js'), 'utf8')).toContain("require('express')");
    expect(readFileSync(join(dir, 'dist', 'y.js'), 'utf8')).toContain("require('express')");
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain("require('@morojs/moro')");
  });

  it('leaves files without express references untouched', () => {
    const input = `const foo = require('lodash');\nfoo.get({}, 'x');\n`;
    writeFileSync(join(dir, 'unrelated.js'), input);

    run(['--write']);
    expect(readFileSync(join(dir, 'unrelated.js'), 'utf8')).toBe(input);
  });

  it('honors custom --ext filter', () => {
    writeFileSync(join(dir, 'a.js'), `const express = require('express'); express();`);
    writeFileSync(join(dir, 'b.ts'), `const express = require('express'); express();`);

    run(['--write', '--ext=ts']);

    // .js untouched; .ts rewritten
    expect(readFileSync(join(dir, 'a.js'), 'utf8')).toContain("require('express')");
    expect(readFileSync(join(dir, 'b.ts'), 'utf8')).toContain("require('@morojs/moro')");
  });
});
