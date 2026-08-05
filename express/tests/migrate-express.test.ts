/* eslint-disable */
// Unit tests for express/scripts/migrate-express.mjs
// Spawns the script as a subprocess against tmp fixtures and inspects output.
//
// Assertions are pinned to the real @morojs/moro 1.8.3 API surface:
//   - createApp() is async and MUST be awaited
//   - @morojs/moro has NO default export, so the default binding must be dropped
//   - staticFiles is NOT a root export; only middleware.staticFiles exists
//   - staticFiles takes { root }, not a bare path string

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, '..', 'scripts', 'migrate-express.mjs');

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
app.use(express.static('./public'));
const router = express.Router();
app.use('/api', router);
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('files changed:   1');

    const out = readFileSync(join(dir, 'app.js'), 'utf8');
    expect(out).toContain("require('@morojs/moro')");
    // createApp is async — a bare createApp() leaves `app` as a Promise.
    expect(out).toContain('await createApp()');
    expect(out).toContain('json()');
    expect(out).toContain('urlencoded({ extended: true })');
    // staticFiles is not root-exported and takes { root }, not a path string.
    expect(out).toContain("middleware.staticFiles({ root: './public' })");
    expect(out).toContain('createRouter()');
    expect(out).not.toContain('express.');
    expect(out).not.toContain("require('express')");
  });

  it('rebuilds the CJS require to bind every name the output uses', () => {
    const input = `const express = require('express');
const app = express();
app.use(express.json());
const r = express.Router();
`;
    writeFileSync(join(dir, 'app.js'), input);
    run(['--write']);
    const out = readFileSync(join(dir, 'app.js'), 'utf8');

    // Every introduced name must be bound, or the output is a ReferenceError.
    const importLine = out.split('\n')[0];
    expect(importLine).toContain('createApp');
    expect(importLine).toContain('createRouter');
    expect(importLine).toContain('json');
    expect(importLine).toMatch(/^const \{ .* \} = require\('@morojs\/moro'\);$/);
  });

  it('drops the ESM default binding (@morojs/moro has no default export)', () => {
    const input = `import express, { Router } from 'express';
const app = express();
const r = Router();
app.use('/api', r);
`;
    writeFileSync(join(dir, 'esm.ts'), input);

    run(['--write']);
    const out = readFileSync(join(dir, 'esm.ts'), 'utf8');

    expect(out).toContain("from '@morojs/moro'");
    expect(out).toContain('await createApp()');
    // `import express from '@morojs/moro'` is a hard ESM error — must be gone.
    expect(out).not.toMatch(/import\s+express\b/);
    // Router is a real MoroJS export (alias for createRouter), so it survives.
    expect(out).toContain('Router');
  });

  it('maps express type imports onto MoroJS types', () => {
    const input = `import type { Request, Response } from 'express';
export const h = (req: Request, res: Response) => res.json({});
`;
    writeFileSync(join(dir, 'types.ts'), input);

    run(['--write']);
    const out = readFileSync(join(dir, 'types.ts'), 'utf8');

    expect(out).toContain("import type { HttpRequest as Request, HttpResponse as Response } from '@morojs/moro';");
    // Body annotations are untouched because the imports are aliased.
    expect(out).toContain('(req: Request, res: Response)');
  });

  it('warns that app.use(prefix, middleware) is a silent no-op', () => {
    const input = `const express = require('express');
const app = express();
app.use('/admin', function (req, res, next) { next(); });
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('Needs manual work');
    expect(stdout).toContain('SILENT NO-OP');
  });

  it('moves a prefixed express.static() mount into the prefix option', () => {
    const input = `const express = require('express');
const app = express();
app.use('/public', express.static('./public'));
app.use(express.static('./assets'));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    const out = readFileSync(join(dir, 'app.js'), 'utf8');

    expect(out).toContain(
      "app.use(middleware.staticFiles({ root: './public', prefix: '/public' }));"
    );
    // An unprefixed mount stays as it was
    expect(out).toContain("app.use(middleware.staticFiles({ root: './assets' }));");
    expect(stdout).not.toContain('SILENT NO-OP');
  });

  it('warns when a prefixed mount also sets the prefix option', () => {
    const input = `import express from 'express';
const app = express();
app.use('/public', middleware.staticFiles({ root: './public', prefix: '/cdn' }));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    const out = readFileSync(join(dir, 'app.js'), 'utf8');

    expect(stdout).toContain('sets the mount point twice');
    expect(out).toContain("app.use('/public', middleware.staticFiles({ root: './public', prefix: '/cdn' }));");
  });

  it('does not warn for app.use(prefix, router) — that form is supported', () => {
    const input = `const express = require('express');
const app = express();
const router = express.Router();
app.use('/api', router);
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).not.toContain('SILENT NO-OP');
  });

  it('warns about top-level await in CommonJS', () => {
    const input = `const express = require('express');\nconst app = express();\n`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('CommonJS top level');
    expect(stdout).toContain('async IIFE');
  });

  it('warns about wildcard route paths', () => {
    const input = `const express = require('express');
const app = express();
app.get('/files/*', (req, res) => res.send('x'));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('wildcard');
  });

  it('warns that express.static maxAge units differ', () => {
    const input = `const express = require('express');
const app = express();
app.use(express.static('./public', { maxAge: 86400000 }));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('MILLISECONDS');
    // The root still gets rewritten; only the options need hand-porting.
    const out = readFileSync(join(dir, 'app.js'), 'utf8');
    expect(out).toContain("middleware.staticFiles({ root: './public' })");
  });

  it('warns about express APIs with no MoroJS equivalent', () => {
    const input = `const express = require('express');
const app = express();
app.set('view engine', 'pug');
app.locals.title = 'x';
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('app.set()');
    expect(stdout).toContain('app.locals');
  });

  it('keeps a nested call expression intact as the static root', () => {
    const input = `const express = require('express');
const path = require('path');
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
`;
    writeFileSync(join(dir, 'app.js'), input);

    run(['--write']);
    const out = readFileSync(join(dir, 'app.js'), 'utf8');
    expect(out).toContain("middleware.staticFiles({ root: path.join(__dirname, 'public') })");
  });

  it('warns when the file already binds a local `middleware`', () => {
    const input = `const express = require('express');
const middleware = require('./lib/middleware');
const app = express();
app.use(express.static('./public'));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).toContain('already binds a local');
  });

  it('does not warn about `middleware` when the file has no local binding', () => {
    const input = `const express = require('express');
const app = express();
app.use(express.static('./public'));
`;
    writeFileSync(join(dir, 'app.js'), input);

    const stdout = run(['--write']);
    expect(stdout).not.toContain('already binds a local');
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
