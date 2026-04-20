#!/usr/bin/env node
// Express → MoroJS migration script.
//
// Rewrites the small set of syntactic differences between Express and MoroJS:
//   express()                → createApp()
//   express.Router()         → createRouter()
//   express.json()           → json()
//   express.urlencoded()     → urlencoded()
//   express.static(path)     → staticFiles(path)
//   require('express')       → import from '@morojs/moro'
//   import ... from 'express' → import ... from '@morojs/moro'
//
// Usage:
//   node scripts/migrate-express.mjs <dir>              # dry-run (prints diff, no writes)
//   node scripts/migrate-express.mjs <dir> --write      # apply changes in place
//   node scripts/migrate-express.mjs <dir> --ext=ts,js  # limit file extensions (default: ts,tsx,js,mjs,cjs)
//
// Limitations (documented, not fixed):
//   - Does not rewrite runtime middleware logic beyond the name swaps above.
//   - Does not convert app.listen() callback style — already compatible.
//   - Does not rewrite `next(err)` or 4-arg error middleware — already compatible.
//   - Aliased named imports like `import { Router as R } from 'express'` are swapped
//     to the @morojs/moro import source, but subsequent uses of `R` are left alone
//     (the name is already bound, no rewrite needed).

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

// Stats
const stats = {
  scanned: 0,
  changed: 0,
  rewrites: {
    requireCall: 0,
    importDefault: 0,
    importNamed: 0,
    appCall: 0,
    router: 0,
    json: 0,
    urlencoded: 0,
    static: 0,
  },
};

/**
 * Detect the local name used for the Express default import/require.
 * Supports:
 *   const express = require('express');
 *   const e = require('express');
 *   import express from 'express';
 *   import e from 'express';
 * Returns an array of binding names (usually 0 or 1).
 */
function detectDefaultBindings(source) {
  const names = new Set();
  const patterns = [
    /\bconst\s+(\w+)\s*=\s*require\(['"]express['"]\)/g,
    /\blet\s+(\w+)\s*=\s*require\(['"]express['"]\)/g,
    /\bvar\s+(\w+)\s*=\s*require\(['"]express['"]\)/g,
    /\bimport\s+(\w+)\s+from\s+['"]express['"]/g,
    /\bimport\s+(\w+)\s*,\s*\{[^}]*\}\s+from\s+['"]express['"]/g,
  ];
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(source))) names.add(m[1]);
  }
  return [...names];
}

/**
 * Rewrite a single source string. Returns { output, changes: Record<rewrite, count> }.
 */
function rewrite(source) {
  let out = source;
  const changes = {};
  const bump = (key, n = 1) => {
    changes[key] = (changes[key] || 0) + n;
    stats.rewrites[key] += n;
  };

  const defaultBindings = detectDefaultBindings(out);

  // 1. require('express') → require('@morojs/moro')
  out = out.replace(/require\(\s*['"]express['"]\s*\)/g, () => {
    bump('requireCall');
    return `require('${MORO_PKG}')`;
  });

  // 2. import ... from 'express' → from '@morojs/moro'
  //    (both default and named-imports go through the same source swap)
  out = out.replace(
    /(import\s+[\s\S]+?from\s+)['"]express['"]/g,
    (_m, prefix) => {
      // Classify for stats
      if (/\bimport\s+\w+\s+from/.test(prefix)) bump('importDefault');
      else bump('importNamed');
      return `${prefix}'${MORO_PKG}'`;
    }
  );

  // 3. For each default binding, rewrite method calls.
  //    `<binding>()` → `createApp()`
  //    `<binding>.Router()` → `createRouter()`
  //    `<binding>.json(...)` → `json(...)`
  //    `<binding>.urlencoded(...)` → `urlencoded(...)`
  //    `<binding>.static(...)` → `staticFiles(...)`
  for (const b of defaultBindings) {
    const esc = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // <binding>.Router()
    const routerRe = new RegExp(`\\b${esc}\\s*\\.\\s*Router\\s*\\(\\s*\\)`, 'g');
    out = out.replace(routerRe, () => {
      bump('router');
      return 'createRouter()';
    });

    // <binding>.json(...)   — keep arg list
    const jsonRe = new RegExp(`\\b${esc}\\s*\\.\\s*json\\s*\\(`, 'g');
    out = out.replace(jsonRe, () => {
      bump('json');
      return 'json(';
    });

    // <binding>.urlencoded(...)
    const urlRe = new RegExp(`\\b${esc}\\s*\\.\\s*urlencoded\\s*\\(`, 'g');
    out = out.replace(urlRe, () => {
      bump('urlencoded');
      return 'urlencoded(';
    });

    // <binding>.static(...)  → staticFiles(...)
    const staticRe = new RegExp(`\\b${esc}\\s*\\.\\s*static\\s*\\(`, 'g');
    out = out.replace(staticRe, () => {
      bump('static');
      return 'staticFiles(';
    });

    // <binding>()  → createApp()   — must run AFTER the dotted forms above
    //                               and must not match a preceding dot (property access)
    const appRe = new RegExp(`(?<![\\w.])${esc}\\s*\\(\\s*\\)`, 'g');
    out = out.replace(appRe, () => {
      bump('appCall');
      return 'createApp()';
    });
  }

  return { output: out, changes };
}

/**
 * Minimal unified-ish diff renderer — prints changed lines with context.
 */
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

/**
 * Walk dir, apply rewrite to matching files, honor --write.
 */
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

    const { output, changes } = rewrite(src);
    if (output === src) continue;

    stats.changed++;
    const rel = relative(process.cwd(), full);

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

if (!write && stats.changed > 0) {
  console.log(
    `\n${C.yellow}Dry-run only.${C.reset} Re-run with ${C.bold}--write${C.reset} to apply.`
  );
}

if (stats.changed === 0) {
  console.log(`\n${C.dim}No changes needed.${C.reset}`);
}
