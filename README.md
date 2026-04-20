# MoroJS migrations

Small tooling to move existing **Express** code toward **[MoroJS](https://morojs.com/)** ([`@morojs/moro`](https://www.npmjs.com/package/@morojs/moro)) with predictable, mechanical rewrites.

## What’s here

| Path | Purpose |
|------|---------|
| `express/scripts/migrate-express.mjs` | Walks a directory tree and rewrites Express imports and the usual factory/middleware helpers to MoroJS equivalents. |

## Usage

From the repo root (or anywhere), run Node against the script and pass the **root of the codebase** you want to scan:

```bash
node express/scripts/migrate-express.mjs /path/to/your/app           # dry-run: prints diffs, no writes
node express/scripts/migrate-express.mjs /path/to/your/app --write # apply changes in place
```

Optional:

- **`--ext=ts,js`** — comma-separated extensions (default: `ts`, `tsx`, `js`, `mjs`, `cjs`)

The script skips `node_modules`, `dist`, `build`, `.git`, `.next`, and `coverage`.

## Rewrites

| Express | MoroJS |
|---------|--------|
| `require('express')` / `from 'express'` | `@morojs/moro` |
| `express()` (default binding) | `createApp()` |
| `express.Router()` | `createRouter()` |
| `express.json(...)` | `json(...)` |
| `express.urlencoded(...)` | `urlencoded(...)` |
| `express.static(...)` | `staticFiles(...)` |

## Limitations

The codemod only does the swaps above. It does **not** rewrite arbitrary middleware or routing APIs. Aliases like `import { Router as R } from 'express'` get the import source updated; local names stay as you wrote them. See the header comment in `express/scripts/migrate-express.mjs` for the full list.

## Tests

`express/tests/migrate-express.test.ts` exercises the script via subprocess against temp fixtures. Run it with your usual Jest setup once dependencies and `package.json` are configured for this repo.
