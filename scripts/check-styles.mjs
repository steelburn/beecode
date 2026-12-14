// Guards the layered stylesheet wiring: layer order, import targets, layer governance and
// line endings. Run by `npm run check`; costs a few milliseconds and no dependencies.
import fs from 'node:fs';
import path from 'node:path';

const RENDERER = 'src/renderer';
const DIR = path.join(RENDERER, 'styles');
const ENTRY = path.join(RENDERER, 'styles.css');
const LAYER_ORDER = ['reset', 'tokens', 'base', 'components', 'utilities'];
const LAYER_OF = { '01': 'tokens', '02': 'reset', '03': 'base', '34': 'utilities' };
// literal-value rungs the stylesheet may reference (defined in 01-tokens.css)
const SCALE = /^--(?:space|radius|font-size)-\d+$/;
const Z_RUNGS = new Set(['--z-grip', '--z-hover-strip', '--z-sheet']);

const fail = [];
const note = [];
const read = (p) => fs.readFileSync(p, 'utf8');

// ---- entry --------------------------------------------------------------
const entry = read(ENTRY);
const declared = /@layer\s+([^;]+);/.exec(entry);
if (!declared) fail.push('styles.css has no @layer statement');
else {
  const order = declared[1].split(',').map((s) => s.trim());
  if (order.join(',') !== LAYER_ORDER.join(',')) fail.push(`layer order is "${order.join(', ')}", expected "${LAYER_ORDER.join(', ')}"`);
}

const imports = [...entry.matchAll(/@import\s+url\("([^"]+)"\)\s+layer\(([^)]+)\);/g)].map((m) => ({ url: m[1], layer: m[2].trim() }));
if (!imports.length) fail.push('styles.css imports nothing');
const seen = new Set();
for (const imp of imports) {
  if (!LAYER_ORDER.includes(imp.layer)) fail.push(`import ${imp.url} targets unknown layer "${imp.layer}"`);
  const target = path.join(RENDERER, imp.url.replace(/^\.\//, ''));
  if (!fs.existsSync(target)) fail.push(`import target missing: ${imp.url}`);
  const base = path.basename(target);
  if (seen.has(base)) fail.push(`imported twice: ${base}`);
  seen.add(base);
}

// ---- module set ---------------------------------------------------------
const modules = fs.readdirSync(DIR).filter((f) => f.endsWith('.css')).sort();
for (const m of modules) if (!seen.has(m)) fail.push(`orphan module not imported by styles.css: styles/${m}`);
for (const m of modules) {
  const css = read(path.join(DIR, m));
  if (/(?<!\r)\n/.test(css)) fail.push(`${m} has bare LF line endings (this repo is CRLF)`);
  if (/@import/.test(css)) fail.push(`${m} contains @import — only the entry may import`);
}

// ---- layer governance ---------------------------------------------------
function selectors(css) {
  const out = [];
  const body = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const m of body.matchAll(/([^{}]+)\{/g)) {
    const sel = m[1].trim();
    if (!sel || sel.startsWith('@')) continue;
    out.push(sel.replace(/\s+/g, ' '));
  }
  return out;
}
for (const m of modules) {
  const layer = LAYER_OF[m.slice(0, 2)];
  if (!layer) continue;
  for (const sel of selectors(read(path.join(DIR, m)))) {
    if (layer === 'reset' && !/^\*/.test(sel)) fail.push(`reset layer holds a non-* selector (${m}): ${sel}`);
    if (layer === 'base' && /[.#\[]/.test(sel.replace(/:focus-visible/g, ''))) fail.push(`base layer holds a class/id/attr rule (${m}): ${sel} — it cannot beat a component from an earlier layer`);
    if (layer === 'utilities' && sel.replace(/\s+/g, '') !== '.hidden') fail.push(`utilities layer holds an unexpected rule (${m}): ${sel}`);
  }
}

// ---- tokens -------------------------------------------------------------
const defined = new Set();
for (const m of modules) {
  for (const d of read(path.join(DIR, m)).matchAll(/(--[a-z0-9-]+)\s*:/g)) defined.add(d[1]);
}
let important = 0;
for (const m of modules) {
  const css = read(path.join(DIR, m));
  important += (css.match(/!important/g) || []).length;
  for (const use of css.matchAll(/var\((--[a-z0-9-]+)/g)) {
    const name = use[1];
    if (defined.has(name)) continue;
    if (name === '--reveal-w') continue; // set inline from the drag handler
    if (SCALE.test(name) || Z_RUNGS.has(name)) fail.push(`${m} references undefined token ${name}`);
  }
}
if (important > 3) fail.push(`!important count is ${important}; the refactor baseline is 3 — a new one usually means a cascade problem`);

note.push(`${imports.length} imports, ${modules.length} modules, ${important} !important, ${defined.size} tokens defined`);

// ---- report -------------------------------------------------------------
if (fail.length) {
  console.error(`[styles] FAILED (${fail.length})`);
  for (const f of fail) console.error('  - ' + f);
  process.exit(1);
}
console.log(`[styles] ok — ${note.join(' · ')}`);
