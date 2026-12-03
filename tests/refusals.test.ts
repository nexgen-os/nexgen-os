import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error a script of the repository, plain JavaScript without types
import { catalogue, page, render } from '../scripts/refusals.mjs';

type Refusal = { layer: string; name: string; functions: string[]; messages: string[]; files: string[] };
const { refusals, unnamed } = catalogue() as { refusals: Refusal[]; unnamed: { file: string; text: string }[] };

describe('the catalogue of named refusals (decision 0038)', () => {
  it('docs/refusals.md is what the migrations raise, written by the script', () => {
    expect(readFileSync(page, 'utf8')).toBe(render());
  });

  it('every refusal of a migration starts with a name in snake case', () => {
    expect(unnamed).toEqual([]);
    for (const r of refusals) expect(r.name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('holds the core and every module that raises, each name once per layer', () => {
    const layers = new Set(refusals.map((r) => r.layer));
    for (const layer of ['core', 'solar', 'heat', 'flexibility', 'community', 'kpis']) expect(layers).toContain(layer);
    const keys = refusals.map((r) => `${r.layer}.${r.name}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('names the function that raises and what to do, read from the SQL', () => {
    const levelised = refusals.find((r) => r.layer === 'heat' && r.name === 'cost_invalid');
    expect(levelised?.functions).toEqual(['heat.levelised_cost']);
    expect(levelised?.messages[0]).toBe('investment …, fixed cost … and energy cost … are amounts of zero or more');
  });

  it('carries every name the database refuses that AGENTS.md tells an agent to read', () => {
    const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
    const section = agents.slice(agents.indexOf('## When the database says no'), agents.indexOf('## For an agent working on the code'));
    const named = [...section.matchAll(/`([a-z][a-z0-9_]+)`/g)].map((m) => m[1]);
    const known = new Set(refusals.map((r) => r.name));
    // crs_required is a refusal of the format libraries, named in their README.
    expect(named.filter((n) => !known.has(n) && n !== 'crs_required')).toEqual([]);
  });
});
