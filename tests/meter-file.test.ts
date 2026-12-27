// An operator's index file lands on a meter as its energy, once: the file
// counts it on the distributor's dials, on the supplier's and on a totaliser,
// and whatever adds up the series of the meter must find it a single time.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { aggregate, meterSeriesOfR6x, readMeterFile, registerSource, storeSeries, type Db } from '@nexgen-os/core';
import { freshDatabase, insert, one, organisation } from './helpers/db.js';

const PRM = '00000000000001';
const hub = { time_zone: 'Europe/Paris', quality_codes: { missing: 3, none: 0 } };
const text = readFileSync(new URL('../packages/formats/enedis-r6x/tests/fixtures/r64-index.json', import.meta.url), 'utf8');
type Quantity = { calendrier: { libelleGrille: string }[] };
/** The file with only the grids `keep` lets through. */
const withGrids = (keep: (grid: string) => boolean) => {
  const doc = JSON.parse(text) as { mesures: { contexte: { grandeur: Quantity[] }[] }[] };
  for (const g of doc.mesures[0]!.contexte[0]!.grandeur) g.calendrier = g.calendrier.filter((c) => keep(c.libelleGrille));
  return meterSeriesOfR6x(readMeterFile(doc, hub), PRM).map((s) => [s.quantity_code, s.name]);
};

describe('an index file as the series of a meter', () => {
  it('keeps the dials of the distributor, else those of the supplier, else the totaliser', () => {
    expect(withGrids(() => true)).toEqual([['offtake_energy', 'DI000002/HP'], ['offtake_energy', 'DI000002/HC'], ['injection_energy', null]]);
    expect(withGrids((grid) => grid === 'Fournisseur')).toEqual([['offtake_energy', 'FC000049/BASE'], ['injection_energy', null]]);
    expect(withGrids(() => false)).toEqual([['offtake_energy', null], ['injection_energy', null]]);
  });
});

describe('on a database', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  it('gives the participant the energy of the day once', async () => {
    const org = await organisation(db, 'Community');
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Community', kind: 'energy_community', country: 'FR' });
    const home = (await one<{ id: string }>(db, `select join_project($1, 'Home', $2, 'consumer', null, null, 'simulation', $3) id`, [project, { country: 'FR' }, hub.time_zone])).id;
    const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448800000000017', 'gs1_gsrn') id`, [home])).id;
    await registerSource(db as unknown as Db, { code: 'operator_file', name: 'Files of the operator', published_by: 'tests' });
    for (const series of meterSeriesOfR6x(readMeterFile(text, hub), PRM)) {
      await storeSeries(db as unknown as Db, { organisationId: org, objectKind: 'meter', objectId: meter, kind: 'measured', sourceCode: 'operator_file' }, series);
    }
    const day = async (quantity: string) => {
      const { ids } = await one<{ ids: string[] }>(db, `select array_agg(id) ids from participant_series($1, $2) id`, [home, quantity]);
      return (await aggregate(db as unknown as Db, ids, '2026-01-14T23:00:00Z', '2026-01-15T23:00:00Z', '1 day'))[0]!.value;
    };
    // What the totaliser of the file counts: 2 340.5 - 2 323.3 kWh.
    expect(await day('offtake_energy')).toBeCloseTo(17.2, 6);
    expect(await day('injection_energy')).toBeCloseTo(2.5, 6);
  });
});
