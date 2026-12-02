// The page docs/first-series.md, played command by command: an owner issues
// a key that writes, and the key creates a project, a participant with its
// time zone, a meter, sends four quarter-hours of offtake and reads them
// back as one hour. The figures are the page's: 0.25 + 0.30 + 0.20 + 0.25
// = 1.00 kWh between 08:00 and 09:00 UTC, four samples of four.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { main } from '../src/index.js';
import { USER_A, freshDatabase, sqlClient } from '../../../tests/helpers/db.js';

let db: PGlite;

async function run(argv: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, '--json'], {
    out: (l) => out.push(l), err: (l) => err.push(l),
    env: { NEXGEN_DB_URL: 'pglite://', ...env }, open: async () => sqlClient(db),
  });
  if (code !== 0) throw new Error(err.join('\n'));
  return JSON.parse(out.join('\n'));
}

beforeAll(async () => {
  db = await freshDatabase();
  await db.query('insert into auth.users (id) values ($1) on conflict do nothing', [USER_A]);
});

afterAll(async () => {
  await db.close();
});

describe('from zero to a first series', () => {
  it('plays the page: a key, a project, a participant, a meter, four quarter-hours sent and one hour read', async () => {
    // 1. The owner: an organisation and a key that writes.
    const owner = { NEXGEN_ACT_AS_USER_ID: USER_A };
    const organisation = await run(['organisation', 'create', '--name', 'Harbour cooperative'], owner);
    const key = await run(['key', 'create', '--organisation', organisation.id, '--name', 'Meter import', '--write'], owner);
    expect(key.secret).toMatch(/^ngk_/);

    // 2. The installation's owner names where the readings come from.
    await db.query(`insert into nexgen.sources (code, name, kind, description)
                    values ('harbour_meter_export', 'Harbour cooperative meter export', 'file', 'The quarter-hour readings the cooperative exports from its metering system.')`);

    // 3. The key describes the place.
    const asKey = { NEXGEN_API_KEY: key.secret };
    const project = await run(['project', 'create', '--organisation', organisation.id, '--name', 'Harbour', '--country', 'ZZ'], asKey);
    const participant = await run(['participant', 'add', '--project', project.id, '--name', 'Bakery', '--time-zone', 'Europe/Brussels',
      '--place', JSON.stringify({ country: 'ZZ', geometry: { type: 'Point', coordinates: [4.35, 50.85, 0] }, location_precision: 'street' })], asKey);
    const meter = await run(['meter', 'declare', '--participant', participant.id, '--identifier', '541448000000000001', '--scheme', 'gs1_gsrn'], asKey);

    // 4. Four quarter-hours sent, each dated at the start of its interval.
    const dir = await mkdtemp(join(tmpdir(), 'nexgen-first-series-'));
    const values = join(dir, 'readings.json');
    await writeFile(values, JSON.stringify([
      { at: '2026-06-01T08:00:00Z', value: 0.25 },
      { at: '2026-06-01T08:15:00Z', value: 0.3 },
      { at: '2026-06-01T08:30:00Z', value: 0.2 },
      { at: '2026-06-01T08:45:00Z', value: 0.25 },
    ]));
    const stored = await run(['series', 'store', '--values', values, '--organisation', organisation.id, '--object-kind', 'meter', '--object', meter.id,
      '--quantity', 'offtake_energy', '--source', 'harbour_meter_export', '--step', '15 minutes'], asKey);
    expect(stored.inserted).toBe(4);

    // Sent again, the same values replace themselves: one series, still four values.
    const again = await run(['series', 'store', '--values', values, '--organisation', organisation.id, '--object-kind', 'meter', '--object', meter.id,
      '--quantity', 'offtake_energy', '--source', 'harbour_meter_export', '--step', '15 minutes'], asKey);
    expect(again.seriesId).toBe(stored.seriesId);

    // 5. Read back as one hour.
    const hour = await run(['series', 'read', '--series', stored.seriesId, '--from', '2026-06-01T08:00:00Z', '--to', '2026-06-01T09:00:00Z', '--step', '1 hour'], asKey);
    expect(hour).toHaveLength(1);
    expect(hour[0]).toMatchObject({ samples: 4, expected: 4 });
    expect(hour[0].value).toBeCloseTo(1, 12);
  });

});
