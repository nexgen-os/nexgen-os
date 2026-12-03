// The catalogue of the named refusals of the database (decision 0038).
//
//   node scripts/refusals.mjs          writes docs/refusals.md
//   node scripts/refusals.mjs --check  exits 1 when docs/refusals.md is behind
//
// The migrations are the one source: every `raise exception '<name>: …'` of
// the core (`supabase/migrations`) and of each module
// (`modules/<module>/supabase/migrations`) gives a row — the name, the
// functions that raise it and what the message says to do. The page is
// written from them, never by hand, and a test holds it equal to them.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
export const page = join(root, 'docs', 'refusals.md');

function sqlFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => join(dir, name));
}

/** The migrations of the core, then of each module, as [layer, file]. */
function migrations() {
  const out = sqlFiles(join(root, 'supabase', 'migrations')).map((file) => ['core', file]);
  const modules = join(root, 'modules');
  for (const name of readdirSync(modules).sort()) {
    const dir = join(modules, name, 'supabase', 'migrations');
    if (statSync(join(modules, name)).isDirectory() && safeIsDir(dir)) {
      for (const file of sqlFiles(dir)) out.push([name, file]);
    }
  }
  return out;
}

function safeIsDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const RAISE = /raise\s+exception\s+'((?:[^']|'')*)'/gi;
const FUNCTION = /create\s+(?:or\s+replace\s+)?function\s+([a-z_][a-z0-9_.]*)/gi;
const NAME = /^([a-z][a-z0-9_]*)(?::\s*([\s\S]*))?$/;

/**
 * Every named refusal of the migrations: one entry per layer and name, with
 * the functions that raise it and the distinct messages that follow the name.
 * A raise whose text does not start with a name is returned in `unnamed`.
 */
export function catalogue() {
  const entries = new Map();
  const unnamed = [];
  for (const [layer, file] of migrations()) {
    const sql = readFileSync(file, 'utf8');
    const functions = [...sql.matchAll(FUNCTION)].map((m) => ({ at: m.index, name: m[1] }));
    for (const m of sql.matchAll(RAISE)) {
      const text = m[1].replace(/''/g, "'").replace(/\s+/g, ' ').trim();
      const named = NAME.exec(text);
      if (!named) {
        unnamed.push({ file: relative(root, file), text });
        continue;
      }
      const [, name, message] = named;
      const enclosing = functions.filter((f) => f.at < m.index).at(-1)?.name;
      const key = `${layer}\u0000${name}`;
      const entry = entries.get(key) ?? { layer, name, functions: new Set(), messages: new Set(), files: new Set() };
      if (enclosing) entry.functions.add(enclosing.includes('.') ? enclosing : `${layer === 'core' ? 'nexgen' : layer}.${enclosing}`);
      if (message) entry.messages.add(message.replace(/%/g, '…'));
      entry.files.add(relative(root, file));
      entries.set(key, entry);
    }
  }
  const refusals = [...entries.values()]
    .map((e) => ({
      layer: e.layer,
      name: e.name,
      functions: [...e.functions].sort(),
      messages: [...e.messages].sort(),
      files: [...e.files].sort(),
    }))
    .sort((a, b) => (a.layer === b.layer ? a.name.localeCompare(b.name) : layerOrder(a.layer, b.layer)));
  return { refusals, unnamed };
}

function layerOrder(a, b) {
  if (a === 'core') return -1;
  if (b === 'core') return 1;
  return a.localeCompare(b);
}

const cell = (text) => text.replace(/\|/g, '\\|');

/** The page docs/refusals.md, written from the catalogue. */
export function render({ refusals } = catalogue()) {
  const layers = [...new Set(refusals.map((r) => r.layer))];
  const lines = [
    '# Refusals — every name the database raises',
    '',
    '<!-- Written by `node scripts/refusals.mjs` from the migrations; `tests/refusals.test.ts` holds it equal to them. Do not edit by hand. -->',
    '',
    'Every refusal of Nexgen OS starts with a name, in snake case and in',
    'English, followed by what is needed to act on it',
    '([0038](decisions/0038-everything-raises-by-name.md)). The name is the',
    'contract: it does not change from one release to the next, and a caller',
    'matches the name, never the sentence after it. Over the REST API the name',
    'is the start of the `message` of the error PostgREST returns; through the',
    'command line, the MCP server and the Python client it is the start of the',
    'line or of the `error` they report. A named refusal is fixed, never retried',
    'as it is.',
    '',
    `This page lists the ${refusals.length} names the schema of the core and of the modules raise, from`,
    'their migrations. "What it says" is the text after the name, `…` standing',
    'for the value the database puts in at the time. The refusals of a format',
    'library, a connector, an engine and the command line are named in their',
    'own README.',
    '',
    ...layers.map((layer) => `- [${layer === 'core' ? 'Core' : `Module \`${layer}\``}](#${anchor(layer)}) — ${refusals.filter((r) => r.layer === layer).length}`),
  ];
  for (const layer of layers) {
    lines.push('', `## ${layer === 'core' ? 'Core' : `Module \`${layer}\``}`, '', '| Name | Raised by | What it says |', '|---|---|---|');
    for (const r of refusals.filter((x) => x.layer === layer)) {
      const by = r.functions.length ? r.functions.map((f) => `\`${f}()\``).join(', ') : r.files.map((f) => `\`${f.split('/').at(-1)}\``).join(', ');
      const says = r.messages.length ? r.messages.map(cell).join('<br>') : '—';
      lines.push(`| \`${r.name}\` | ${by} | ${says} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function anchor(layer) {
  return layer === 'core' ? 'core' : `module-${layer}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const written = render();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(page, 'utf8');
    } catch {
      // no page yet
    }
    if (current !== written) {
      console.error('refusals_behind: docs/refusals.md is not what the migrations raise; run node scripts/refusals.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(page, written);
    console.log(`docs/refusals.md: ${catalogue().refusals.length} refusals`);
  }
}
