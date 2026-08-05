#!/usr/bin/env node
// Express → MoroJS migration script.
//
// Verified against @morojs/moro 1.8.3.
//
// Rewrites:
//   require('express') / import from 'express'  → named imports from '@morojs/moro'
//   express()                                   → await createApp()      (createApp is async)
//   express.Router()                            → createRouter()
//   express.json(...)                           → json(...)
//   express.urlencoded(...)                     → urlencoded(...)
//   express.static(dir)                         → middleware.staticFiles({ root: dir })
//   app.use('/p', express.static(dir))          → app.use(middleware.staticFiles({ root: dir, prefix: '/p' }))
//   type Request / Response                     → HttpRequest / HttpResponse (aliased)
//
// The import statement is rebuilt to bind exactly the names the rewritten file
// uses. This matters: `@morojs/moro` has NO default export, so leaving
// `import express from '@morojs/moro'` in place is a hard ESM error, and a bare
// `createApp()` with no import is a ReferenceError.
//
// Usage:
//   node express/scripts/migrate-express.mjs <dir>              # dry-run (prints diff, no writes)
//   node express/scripts/migrate-express.mjs <dir> --write      # apply changes in place
//   node express/scripts/migrate-express.mjs <dir> --ext=ts,js  # limit extensions (default: ts,tsx,js,mjs,cjs)
//
// Things the codemod deliberately does NOT rewrite — it reports them instead,
// because MoroJS 1.8.3 has no mechanical equivalent:
//   - app.use('/prefix', middlewareFn)  — MoroJS only honours a path prefix when
//     arg 2 is a createRouter() instance. Anything else is a SILENT no-op.
//     (express.static() at a prefix IS rewritten — its mount point moves into
//     staticFiles' `prefix` option, which needs @morojs/moro >= 1.8.8.)
//   - express.static(dir, { maxAge }) — Express maxAge is milliseconds, MoroJS
//     writes it straight into `Cache-Control: max-age=` (seconds).
//   - app.set() / app.locals / app.engine() / res.render() — no MoroJS equivalent.
//   - Wildcard route paths ('/files/*') — MoroJS's path matcher does not compile
//     `*` to a wildcard; the route will not match what you expect.
//   - Top-level `await createApp()` in a CommonJS file — top-level await is
//     ESM-only. Wrap in an async IIFE or convert the file to ESM.
//
// app.listen() callback style and 4-arg error middleware are already compatible.

import { readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { join, extname, relative } from 'path';

const args = process.argv.slice(2);
const targetDir = args.find(a => !a.startsWith('-')) || '.';
const write = args.includes('--write');
const extArg = args.find(a => a.startsWith('--ext='));
const allowedExts = new Set(
  (extArg ? extArg.slice(6) : 'ts,tsx,js,mjs,cjs').split(',').map(e => `.${e}`)
);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.next', 'coverage']);
const MORO_PKG = '@morojs/moro';

// ANSI colors (no dep)
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

const stats = {
  scanned: 0,
  changed: 0,
  rewrites: {
    importRebuilt: 0,
    appCall: 0,
    router: 0,
    json: 0,
    urlencoded: 0,
    staticFiles: 0,
    staticPrefix: 0,
    typeAlias: 0,
  },
};

/** Files → warnings, collected across the whole run and printed at the end. */
const warnings = [];
const warn = (file, line, message) => warnings.push({ file, line, message });

/** 1-indexed line number for a character offset. */
function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Brace depth at `index`, ignoring braces inside strings/comments.
 * Used to decide whether a call sits at module top level (depth 0), where
 * `await` is only legal in ESM.
 */
function braceDepthAt(source, index) {
  let depth = 0;
  let i = 0;
  while (i < index) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < index && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < index && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < index && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return depth;
}

/**
 * Given the index of an opening paren, return { args: string[], end: number }
 * where `end` is the index of the matching close paren. Splits on top-level
 * commas only, so `staticFiles(path.join(a, b))` stays one argument.
 */
function readCallArgs(source, openParenIndex) {
  let depth = 0;
  let i = openParenIndex;
  const parts = [];
  let current = '';
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let literal = ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          literal += source[i];
          i++;
        }
        literal += source[i];
        i++;
      }
      literal += quote;
      current += literal;
      i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth === 1 && ch === '(') {
        i++;
        continue; // don't emit the outermost paren
      }
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0 && ch === ')') {
        if (current.trim()) parts.push(current.trim());
        return { args: parts, end: i };
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  return { args: parts, end: -1 };
}

/** Local names bound to the Express default import/require. */
function detectDefaultBindings(source) {
  const names = new Set();
  const patterns = [
    /\b(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]express['"]\s*\)/g,
    /\bimport\s+(\w+)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"]express['"]/g,
  ];
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(source))) names.add(m[1]);
  }
  return [...names];
}

/** Named bindings pulled out of express, e.g. `{ Router, json }` or `{ Router as R }`. */
function detectNamedBindings(source) {
  const specs = [];
  const patterns = [
    /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]express['"]\s*\)/g,
    /\bimport\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]*)\}\s+from\s+['"]express['"]/g,
  ];
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(source))) {
      for (const raw of m[1].split(',')) {
        const spec = raw.trim();
        if (spec) specs.push(spec);
      }
    }
  }
  return specs;
}

// Express type names → MoroJS equivalents. Aliased on import so the body's
// annotations keep working untouched.
const TYPE_MAP = { Request: 'HttpRequest', Response: 'HttpResponse' };
// Express value names that MoroJS exports under the same name — pass through.
const PASSTHROUGH_NAMED = new Set(['Router', 'json', 'urlencoded']);

/**
 * Rewrite one source file.
 * Returns { output, changes, fileWarnings }.
 */
function rewriteSource(source, relPath) {
  let out = source;
  const changes = {};
  const fileWarnings = [];
  const bump = (key, n = 1) => {
    changes[key] = (changes[key] || 0) + n;
    stats.rewrites[key] += n;
  };
  const localWarn = (index, message) =>
    fileWarnings.push({ line: lineAt(source, index), message });

  const isCjs = /require\(\s*['"]express['"]\s*\)/.test(source);
  const defaultBindings = detectDefaultBindings(out);
  const namedSpecs = detectNamedBindings(out);

  // Names the rewritten file will need from @morojs/moro.
  const needed = new Set();
  const neededTypes = new Set();

  // ── Pass 1: rewrite `<binding>.member(...)` and `<binding>()` call sites ──
  for (const b of defaultBindings) {
    const esc = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // <binding>.static(dir[, opts]) → middleware.staticFiles({ root: dir })
    const staticRe = new RegExp(`\\b${esc}\\s*\\.\\s*static\\s*\\(`, 'g');
    let m;
    while ((m = staticRe.exec(out))) {
      const openParen = m.index + m[0].length - 1;
      const { args: callArgs, end } = readCallArgs(out, openParen);
      if (end === -1) break;
      const root = callArgs[0] ?? "'.'";
      const replacement = `middleware.staticFiles({ root: ${root} })`;
      if (callArgs.length > 1) {
        localWarn(
          m.index,
          `express.static() options are not translated. Express maxAge is in MILLISECONDS; ` +
            `MoroJS writes it straight into Cache-Control: max-age= (SECONDS). Port ${callArgs[1]} by hand.`
        );
      }
      out = out.slice(0, m.index) + replacement + out.slice(end + 1);
      staticRe.lastIndex = m.index + replacement.length;
      needed.add('middleware');
      bump('staticFiles');
    }

    // <binding>.Router()
    const routerRe = new RegExp(`\\b${esc}\\s*\\.\\s*Router\\s*\\(\\s*\\)`, 'g');
    out = out.replace(routerRe, () => {
      bump('router');
      needed.add('createRouter');
      return 'createRouter()';
    });

    // <binding>.json( / <binding>.urlencoded(
    for (const name of ['json', 'urlencoded']) {
      const re = new RegExp(`\\b${esc}\\s*\\.\\s*${name}\\s*\\(`, 'g');
      out = out.replace(re, () => {
        bump(name);
        needed.add(name);
        return `${name}(`;
      });
    }

    // <binding>()  → await createApp()
    // Runs AFTER the dotted forms. Must not match a property access, and must
    // not double-await an already-awaited call.
    const appRe = new RegExp(`(?<![\\w.])(?<!await\\s)${esc}\\s*\\(\\s*\\)`, 'g');
    out = out.replace(appRe, (match, offset) => {
      bump('appCall');
      needed.add('createApp');
      if (isCjs && braceDepthAt(out, offset) === 0) {
        fileWarnings.push({
          line: lineAt(out, offset),
          message:
            'createApp() is async and this call is at CommonJS top level, where `await` is illegal. ' +
            'Wrap the module body in an async IIFE or convert the file to ESM.',
        });
      }
      return 'await createApp()';
    });
  }

  // app.use('/prefix', middleware.staticFiles({ root: X }))
  //   → app.use(middleware.staticFiles({ root: X, prefix: '/prefix' }))
  // Runs after the static rewrite above, on its output. MoroJS honours a path
  // passed to use() only for createRouter() instances, so the mount point has to
  // move into the options object.
  const useRe = /\.use\s*\(/g;
  let um;
  while ((um = useRe.exec(out))) {
    const openParen = um.index + um[0].length - 1;
    const { args: useArgs, end } = readCallArgs(out, openParen);
    if (end === -1) break;
    if (useArgs.length !== 2) continue;

    const prefixArg = useArgs[0];
    if (!/^(['"])[^'"]*\1$/.test(prefixArg)) continue;

    const staticCall = /^middleware\s*\.\s*staticFiles\s*\(\s*\{([\s\S]*)\}\s*\)$/.exec(useArgs[1]);
    if (!staticCall) continue;

    const options = staticCall[1].trim().replace(/,$/, '');
    if (/\bprefix\s*:/.test(options)) {
      localWarn(
        um.index,
        `app.use(${prefixArg}, staticFiles({ prefix: ... })) sets the mount point twice — ` +
          `the path argument is ignored, only the prefix option applies.`
      );
      continue;
    }

    const replacement = `.use(middleware.staticFiles({ ${options}, prefix: ${prefixArg} }))`;
    out = out.slice(0, um.index) + replacement + out.slice(end + 1);
    useRe.lastIndex = um.index + replacement.length;
    bump('staticPrefix');
  }

  // Bare named usages (`Router()` from `import { Router } from 'express'`) already
  // resolve — MoroJS exports Router/json/urlencoded under the same names.
  for (const spec of namedSpecs) {
    const [orig] = spec.split(/\s+as\s+/).map(s => s.trim());
    if (TYPE_MAP[orig]) {
      neededTypes.add(spec);
      bump('typeAlias');
    } else if (PASSTHROUGH_NAMED.has(orig)) {
      needed.add(spec);
    } else if (orig === 'static') {
      needed.add('middleware');
      localWarn(
        source.indexOf(spec),
        `\`static\` imported as a named export has no MoroJS equivalent. ` +
          `Use middleware.staticFiles({ root }) instead.`
      );
    } else if (orig !== 'NextFunction') {
      // NextFunction gets a more specific message from reportUnsupported().
      localWarn(
        source.indexOf(spec),
        `\`${orig}\` is not exported by ${MORO_PKG}. Remove the import and port it by hand.`
      );
    }
  }

  // ── Pass 2: rebuild the import/require statements ──
  const valueList = [...needed].sort().join(', ');
  const typeList = [...neededTypes]
    .map(spec => {
      const [orig, alias] = spec.split(/\s+as\s+/).map(s => s.trim());
      const mapped = TYPE_MAP[orig];
      return `${mapped} as ${alias || orig}`;
    })
    .sort()
    .join(', ');

  // Each binding list is emitted exactly once, no matter how many express
  // import statements the file had — otherwise a file with both
  // `const express = require(...)` and `const { Router } = require(...)` ends up
  // with duplicate declarations.
  let valuesEmitted = false;
  let typesEmitted = false;
  let importReplaced = false;

  const takeValues = () => {
    if (!valueList || valuesEmitted) return null;
    valuesEmitted = true;
    return valueList;
  };
  const takeTypes = () => {
    if (!typeList || typesEmitted) return null;
    typesEmitted = true;
    return typeList;
  };

  // `const express = require('express')` / `const { X } = require('express')`
  out = out.replace(
    /\b(?:const|let|var)\s+(?:\w+|\{[^}]*\})\s*=\s*require\(\s*['"]express['"]\s*\)\s*;?/g,
    () => {
      bump('importRebuilt');
      importReplaced = true;
      const values = takeValues();
      return values ? `const { ${values} } = require('${MORO_PKG}');` : '';
    }
  );

  // `import type { Request } from 'express'`
  out = out.replace(/\bimport\s+type\s+\{[^}]*\}\s+from\s+['"]express['"]\s*;?/g, () => {
    bump('importRebuilt');
    importReplaced = true;
    const types = takeTypes();
    return types ? `import type { ${types} } from '${MORO_PKG}';` : '';
  });

  // `import express, { Router } from 'express'` / `import { Router } from 'express'`
  // The default binding is dropped — @morojs/moro has no default export.
  out = out.replace(
    /\bimport\s+(?:\w+\s*,\s*)?(?:\{[^}]*\}|\w+)\s+from\s+['"]express['"]\s*;?/g,
    () => {
      bump('importRebuilt');
      importReplaced = true;
      const lines = [];
      const values = takeValues();
      const types = takeTypes();
      if (values) lines.push(`import { ${values} } from '${MORO_PKG}';`);
      if (types) lines.push(`import type { ${types} } from '${MORO_PKG}';`);
      return lines.join('\n');
    }
  );

  // Bare `require('express')` with no binding, or any straggler.
  out = out.replace(/require\(\s*['"]express['"]\s*\)/g, () => {
    bump('importRebuilt');
    return `require('${MORO_PKG}')`;
  });
  out = out.replace(/(from\s+)['"]express['"]/g, (_m, prefix) => {
    bump('importRebuilt');
    return `${prefix}'${MORO_PKG}'`;
  });

  // `middleware` is a common local name in Express projects. If the file already
  // binds it, the injected import would shadow or clash — flag it rather than
  // emitting code that silently resolves to the wrong thing.
  if (needed.has('middleware')) {
    const bindsMiddleware = new RegExp(
      String.raw`(?:\b(?:const|let|var|function|class)\s+middleware\b` +
        String.raw`|\bimport\s+middleware\b` +
        String.raw`|\bimport\s*\{[^}]*\bmiddleware\b[^}]*\}\s*from\s*['"](?!${MORO_PKG})` +
        String.raw`|\b(?:const|let|var)\s*\{[^}]*\bmiddleware\b[^}]*\}\s*=\s*require\(\s*['"](?!${MORO_PKG}))`
    ).test(source);
    if (bindsMiddleware) {
      fileWarnings.push({
        line: 1,
        message:
          `This file already binds a local \`middleware\`, and the rewrite needs to import ` +
          `\`middleware\` from ${MORO_PKG}. Rename one of them, or import as ` +
          `\`{ middleware as moroMiddleware }\` and update the staticFiles call.`,
      });
    }
  }

  // Needed a name but never found an import to rebuild — surface it loudly.
  if (valueList && !importReplaced) {
    fileWarnings.push({
      line: 1,
      message: `Could not locate the express import to rebuild. Add manually: { ${valueList} } from '${MORO_PKG}'.`,
    });
  }

  // ── Pass 3: report constructs with no mechanical equivalent ──
  reportUnsupported(out, fileWarnings);

  // Dedupe (the named-import scan and the source scan can both flag a name),
  // then order by line so the report reads top-to-bottom.
  const seen = new Set();
  const ordered = fileWarnings
    .filter(w => {
      const key = `${w.line}|${w.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.line - b.line);

  for (const w of ordered) warn(relPath, w.line, w.message);
  return { output: out, changes, fileWarnings: ordered };
}

/**
 * Scan the REWRITTEN source for Express patterns that MoroJS silently drops or
 * does not implement. These are reported, never rewritten.
 */
function reportUnsupported(out, fileWarnings) {
  const push = (index, message) => fileWarnings.push({ line: lineAt(out, index), message });

  // Locals we know are routers, so `app.use('/api', router)` isn't flagged.
  const knownRouters = new Set();
  let rm;
  // `Router` is MoroJS's exported alias for createRouter, so both spellings count.
  const routerAssignRe =
    /\b(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:createRouter|Router)\s*\(\s*\)/g;
  while ((rm = routerAssignRe.exec(out))) knownRouters.add(rm[1]);

  // app.use('/prefix', <not a router>) — MoroJS only honours the prefix when
  // arg 2 is a createRouter() instance; everything else is a silent no-op.
  const useRe = /\.use\(\s*(['"][^'"]*['"])\s*,\s*/g;
  let m;
  while ((m = useRe.exec(out))) {
    const rest = out.slice(m.index + m[0].length, m.index + m[0].length + 60);
    const identMatch = /^(\w+)\s*\)/.exec(rest);
    if (identMatch && knownRouters.has(identMatch[1])) continue; // known router — supported
    if (/^middleware\s*\.\s*staticFiles/.test(rest)) {
      push(
        m.index,
        `app.use(${m[1]}, staticFiles(...)) is a SILENT NO-OP in MoroJS — a path prefix is only ` +
          `honoured for createRouter() instances. Move the mount point into the options: ` +
          `app.use(middleware.staticFiles({ root: ..., prefix: ${m[1]} })).`
      );
    } else if (/^(function\b|async\b|\(|json\s*\(|urlencoded\s*\()/.test(rest)) {
      push(
        m.index,
        `app.use(${m[1]}, <middleware>) is a SILENT NO-OP in MoroJS — a path prefix is only ` +
          `honoured when arg 2 is a createRouter() instance. Mount it on a router, or make the ` +
          `middleware check req.path itself.`
      );
    } else {
      push(
        m.index,
        `Verify app.use(${m[1]}, ...) — MoroJS only honours the prefix for createRouter() ` +
          `instances. If arg 2 is a plain middleware function it is silently ignored.`
      );
    }
  }

  // Wildcard route paths — the path matcher never compiles `*` to a wildcard.
  const wildcardRe = /\.(get|post|put|patch|delete|head|options|all)\(\s*['"]([^'"]*\*[^'"]*)['"]/g;
  while ((m = wildcardRe.exec(out))) {
    push(
      m.index,
      `Route path '${m[2]}' uses a wildcard. MoroJS's path matcher does not compile \`*\` to a ` +
        `wildcard — it survives into the regex as a quantifier, so this will not match what you expect.`
    );
  }

  // Express app/response APIs with no MoroJS equivalent.
  const noEquivalent = [
    [/\bapp\s*\.\s*set\s*\(/g, 'app.set() has no MoroJS equivalent — use createApp(options) or moro.config.js.'],
    [/\bapp\s*\.\s*locals\b/g, 'app.locals has no MoroJS equivalent — use app.decorate() or res.locals.'],
    [
      /\bapp\s*\.\s*engine\s*\(/g,
      'app.engine() has no MoroJS equivalent — third-party view engines cannot be registered.',
    ],
    [
      /\bres\s*\.\s*render\s*\(/g,
      'res.render() only exists once middleware.template({ ... }) is installed, and MoroJS ' +
        'ships its own minimal template syntax — it does not run Pug/EJS/Handlebars.',
    ],
  ];
  for (const [re, message] of noEquivalent) {
    while ((m = re.exec(out))) push(m.index, message);
  }

  // NextFunction has no MoroJS export.
  if (/\bNextFunction\b/.test(out)) {
    push(
      out.indexOf('NextFunction'),
      `NextFunction is not exported by ${MORO_PKG}. MoroJS types \`next\` as \`() => void\` ` +
        `(see the Middleware type) — declare it locally or import Middleware instead.`
    );
  }
}

/** Minimal diff renderer — prints changed lines. */
function printDiff(filePath, before, after) {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const maxLen = Math.max(beforeLines.length, afterLines.length);

  console.log(`\n${C.bold}${C.cyan}── ${filePath}${C.reset}`);
  for (let i = 0; i < maxLen; i++) {
    const b = beforeLines[i] ?? '';
    const a = afterLines[i] ?? '';
    if (b === a) continue;
    if (b) console.log(`${C.red}- ${b}${C.reset}`);
    if (a) console.log(`${C.green}+ ${a}${C.reset}`);
  }
}

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (!allowedExts.has(extname(entry))) continue;

    stats.scanned++;
    const src = readFileSync(full, 'utf8');

    // Fast skip: file doesn't mention 'express' at all
    if (!src.includes('express')) continue;

    const rel = relative(process.cwd(), full);
    const { output, changes } = rewriteSource(src, rel);
    if (output === src) continue;

    stats.changed++;

    if (write) {
      writeFileSync(full, output);
      const totalChanges = Object.values(changes).reduce((a, b) => a + b, 0);
      console.log(`${C.green}✓${C.reset} ${rel} ${C.dim}(${totalChanges} rewrites)${C.reset}`);
    } else {
      printDiff(rel, src, output);
    }
  }
}

// ───── Main ─────
console.log(
  `${C.bold}Express → MoroJS migration${C.reset} ${C.dim}(${write ? 'write' : 'dry-run'})${C.reset}`
);
console.log(`${C.dim}Target: ${targetDir}${C.reset}`);
console.log(`${C.dim}Extensions: ${[...allowedExts].join(', ')}${C.reset}\n`);

walk(targetDir);

console.log(`\n${C.bold}Summary${C.reset}`);
console.log(`  files scanned:   ${stats.scanned}`);
console.log(`  files changed:   ${stats.changed}`);
console.log(`  ${C.dim}rewrites by pattern:${C.reset}`);
for (const [k, v] of Object.entries(stats.rewrites)) {
  if (v > 0) console.log(`    ${k.padEnd(16)} ${v}`);
}

if (warnings.length > 0) {
  console.log(
    `\n${C.bold}${C.yellow}Needs manual work (${warnings.length})${C.reset}`
  );
  let lastFile = null;
  for (const w of warnings) {
    if (w.file !== lastFile) {
      console.log(`\n  ${C.cyan}${w.file}${C.reset}`);
      lastFile = w.file;
    }
    console.log(`    ${C.yellow}${w.line}:${C.reset} ${w.message}`);
  }
}

if (!write && stats.changed > 0) {
  console.log(
    `\n${C.yellow}Dry-run only.${C.reset} Re-run with ${C.bold}--write${C.reset} to apply.`
  );
}

if (stats.changed === 0) {
  console.log(`\n${C.dim}No changes needed.${C.reset}`);
}
