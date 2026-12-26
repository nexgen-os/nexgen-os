import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES, MAX_ROWS, MAX_VALUES, rowLimit } from '../packages/core/src/index.js';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('the limits of a request, one figure each', () => {
  it('PostgREST returns at most MAX_ROWS rows', () => {
    expect(read('supabase/config.toml')).toMatch(new RegExp(`^max_rows = ${MAX_ROWS}$`, 'm'));
  });

  it('window() reads at most MAX_VALUES values by default, in the schema and in the Python client', () => {
    expect(read('supabase/migrations/20261012200700_core_series.sql'))
      .toContain(`"window"(p_series_id uuid, p_from timestamptz, p_to timestamptz, p_limit integer default ${MAX_VALUES})`);
    expect(read('packages/python/nexgen_os/client.py')).toContain(`limit: int = ${MAX_VALUES})`);
  });

  it('a requested count of rows stays between 1 and MAX_ROWS', () => {
    expect([rowLimit(0), rowLimit(20), rowLimit(MAX_ROWS + 1)]).toEqual([1, 20, MAX_ROWS]);
  });

  it('docs/usage.md says the figures of the code', () => {
    const page = read('docs/usage.md');
    expect(page).toContain(`**${MAX_ROWS}** (\`MAX_ROWS\`)`);
    expect(page).toContain(`**${MAX_BODY_BYTES}** (\`MAX_BODY_BYTES\`)`);
    expect(page.match(new RegExp(`\\*\\*${MAX_VALUES}\\*\\* \\(\`MAX_VALUES\`\\)`, 'g'))).toHaveLength(2);
  });
});
