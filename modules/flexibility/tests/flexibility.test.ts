// The `flexibility` module: a PV system of 10 kW whose production is read
// hour by hour over a morning, the power it can give up worked out by hand —
// its operating point, capped by the power downwards it declares, read from
// a power series or from an energy series turned into its mean power — and
// an activation asked of it, carried out as a command of `actions`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

const START = Date.parse('2026-06-01T06:00:00Z');
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

/** The production power of the system, kW, every 15 minutes from 06:00 to 08:00. */
const POWER = [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5];

let db: PGlite;
let pv: string;
let power: string;
let energy: string;

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

const available = async (seriesId: string, step = '1 hour') =>
  (await db.query<{ bucket: Date; operating_kw: number; available_kw: number }>(
    `select bucket, operating_kw, available_kw from flexibility.power_down_available($1, $2, $3, $4::interval)`,
    [seriesId, at(0), at(120), step])).rows
    .map((r) => [r.bucket.toISOString(), Number(r.operating_kw.toFixed(6)), Number(r.available_kw.toFixed(6))]);

beforeAll(async () => {
  db = await freshDatabase(['actions', 'flexibility']);
  const org = await organisation(db, 'A solar cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  const site = await participant(db, { organisation_id: org, name: 'Barn roof', country: 'ZZ', time_zone: 'UTC' });
  pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Barn PV', null, 10, '2025-01-01') id`, [site])).id;
  ({ seriesId: power } = await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_power', step: '15 minutes' },
    POWER.map((value, i) => ({ at: at(15 * i), value }))));
  // The same production as energy per quarter hour: kW x 0.25 h.
  ({ seriesId: energy } = await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_energy', step: '15 minutes' },
    POWER.map((value, i) => ({ at: at(15 * i), value: value * 0.25 }))));
});

afterAll(async () => {
  await db.close();
});

describe('a flexible device', () => {
  it('is a device of any type, with the same id and its organisation, and refuses what cannot be asked', async () => {
    await db.query(`insert into flexibility.devices (id, power_down_kw, ramp_kw_per_min, notice) values ($1, null, 2, '5 minutes')`, [pv]);
    expect((await one<{ same: boolean }>(db, `select f.organisation_id = d.organisation_id same from flexibility.devices f join devices d using (id) where f.id = $1`, [pv])).same).toBe(true);
    expect(await refusal(() => db.query(`update flexibility.devices set power_down_kw = -1 where id = $1`, [pv]))).toMatch(/devices_power_non_negative/);
    expect(await refusal(() => db.query(`update flexibility.devices set min_duration = '2 hours', max_duration = '1 hour' where id = $1`, [pv]))).toMatch(/devices_durations/);
    expect(await refusal(() => db.query(`insert into flexibility.devices (id) values (gen_random_uuid())`))).toBe('device_not_found');
  });

  it('is read by its organisation and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from flexibility.devices'))).rows).toHaveLength(1);
    expect((await asUser(db, USER_B, () => db.query('select id from flexibility.devices'))).rows).toHaveLength(0);
  });
});

describe('the power a generator can give up', () => {
  it('is its operating point when it declares no cap: the mean of each hour', async () => {
    // 06:00: (0.5 + 1.5 + 2.5 + 3.5) / 4 = 2; 07:00: (4.5 + 5.5 + 6.5 + 7.5) / 4 = 6.
    expect(await available(power)).toEqual([
      ['2026-06-01T06:00:00.000Z', 2, 2],
      ['2026-06-01T07:00:00.000Z', 6, 6],
    ]);
  });

  it('reads an energy series as its mean power, the same figures', async () => {
    // 06:00: (0.125 + 0.375 + 0.625 + 0.875) kWh in one hour = 2 kW.
    expect(await available(energy)).toEqual(await available(power));
    // At its own step: 0.125 kWh in a quarter hour = 0.5 kW.
    expect((await available(energy, '15 minutes'))[0]).toEqual(['2026-06-01T06:00:00.000Z', 0.5, 0.5]);
  });

  it('is capped by the power downwards the device declares, and never more than it produces', async () => {
    await db.query(`update flexibility.devices set power_down_kw = 4 where id = $1`, [pv]);
    expect(await available(power)).toEqual([
      ['2026-06-01T06:00:00.000Z', 2, 2],
      ['2026-06-01T07:00:00.000Z', 6, 4],
    ]);
  });

  it('is not read from an energy kept by a longer step, nor from a part of one', async () => {
    const kept = async (name: string, step: string, values: { at: string; value: number }[]) =>
      (await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_energy', step, name }, values)).seriesId;
    // 4 kWh in an hour is 4 kW, never 16 in its first quarter hour.
    const hours = await kept('by hour', '1 hour', [{ at: at(0), value: 4 }, { at: at(60), value: 4 }]);
    expect(await refusal(() => available(hours, '15 minutes'))).toBe('series_step_too_long');
    expect((await available(hours)).map((r) => r[1])).toEqual([4, 4]);
    // The second hour lacks one of its quarter hours.
    const gap = await kept('a gap', '15 minutes', [0, 1, 2, 3, 4, 5, 7].map((i) => ({ at: at(15 * i), value: 1 })));
    expect((await available(gap)).map((r) => [r[0], r[1]])).toEqual([[at(0), 4]]);
  });

  it('is not read from a register in the step it falls silent', async () => {
    const register = async (name: string, step: string | null, values: { at: string; value: number }[]) =>
      (await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_energy', value_kind: 'cumulative', step, name }, values)).seriesId;
    // 4 kW throughout, 1 kWh a quarter hour, read at 06:00, 06:15, 06:30, then not before 07:30.
    const silent = await register('silent', '15 minutes', [0, 1, 2, 6, 7, 8].map((i) => ({ at: at(15 * i), value: 100 + i })));
    // The quarter hour of 06:30 holds the 4 kWh of an hour: 16 kW nobody produced.
    expect((await available(silent, '15 minutes')).map((r) => [r[0], r[1]])).toEqual([[at(0), 4], [at(15), 4], [at(90), 4], [at(105), 4]]);
    // Neither hour was read at 07:00.
    expect(await available(silent)).toEqual([]);
    // Read at both edges, a register forgets nothing of what is between them.
    const edges = await register('edges', '15 minutes', [0, 4, 8].map((i) => ({ at: at(15 * i), value: 100 + i })));
    expect((await available(edges)).map((r) => [r[0], r[1]])).toEqual([[at(0), 4], [at(60), 4]]);
    // Without a step, a minute after the edge is at the edge, seven are not.
    const free = await register('free', null, [0, 16, 31, 52, 61].map((m) => ({ at: at(m), value: 100 + m / 15 })));
    expect((await available(free, '15 minutes')).map((r) => r[0])).toEqual([at(0), at(15)]);
  });

  it('is refused by name on a series that is not the production of a device', async () => {
    const { seriesId: setpoint } = await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_power', kind: 'setpoint', value_kind: 'instant', name: 'setpoint' },
      [{ at: at(0), value: 3 }]);
    const { seriesId: consumption } = await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'consumption_power', step: '15 minutes' },
      [{ at: at(0), value: 1 }]);
    expect(await refusal(() => available(consumption))).toBe('production_series_required');
    expect(await refusal(() => available(setpoint))).toBe('production_series_required');
    expect(await refusal(() => db.query(`select * from flexibility.power_down_available(gen_random_uuid(), now(), now())`))).toBe('series_not_found');
    expect(await refusal(() => available(power, '1 month'))).toBe('step_unsupported');
  });

  it('is not read by another organisation', async () => {
    expect(await asUser(db, USER_B, () => refusal(() => available(power)))).toBe('series_not_found');
  });
});

describe('an activation', () => {
  const activate = (kw: number, direction = 'down', from = at(0), to = at(30)) =>
    db.query<{ id: string }>(`select flexibility.activate($1, $2, $3, $4, $5, null, 'aggregator', 'ACT-1') id`, [pv, direction, from, to, kw]);

  beforeAll(async () => {
    // No notice: the activations below are asked of a morning already past.
    await db.query(`update flexibility.devices set power_down_kw = 4, power_up_kw = 0, min_step_kw = 0.5, min_duration = '15 minutes', max_duration = '1 hour', notice = null where id = $1`, [pv]);
  });

  it('is kept with the command that carries it out, on the setpoint series of power of the device, at its start', async () => {
    const { id } = (await activate(3)).rows[0];
    const a = await one<{ direction: string; requested_kw: string; requested_role: string; external_ref: string; same_org: boolean; command_id: string }>(db,
      `select a.direction, a.requested_kw::text, a.requested_role, a.external_ref, a.organisation_id = d.organisation_id same_org, a.command_id
         from flexibility.activations a join devices d on d.id = a.device_id where a.id = $1`, [id]);
    expect(a).toMatchObject({ direction: 'down', requested_kw: '3.000', requested_role: 'aggregator', external_ref: 'ACT-1', same_org: true });
    const c = await one<{ kind: string; status: string; object_id: string; value: number; due_at: Date; source_ref: string; series_kind: string; quantity_code: string }>(db,
      `select x.kind, x.status, x.object_id, x.value, x.due_at, x.source_ref, s.kind series_kind, s.quantity_code
         from actions.actions x join series s on s.id = x.series_id where x.id = $1`, [a.command_id]);
    expect(c).toMatchObject({ kind: 'command', status: 'proposed', object_id: pv, value: 3, source_ref: `flexibility.activations:${id}`, series_kind: 'setpoint', quantity_code: 'power' });
    expect(c.due_at.toISOString()).toBe(at(0));
  });

  it('is refused by name when the device cannot be asked it', async () => {
    expect(await refusal(() => activate(5))).toBe('activation_power_invalid');
    expect(await refusal(() => activate(1, 'up'))).toBe('activation_power_invalid');
    expect(await refusal(() => activate(1.2))).toBe('activation_step_invalid');
    expect(await refusal(() => activate(1, 'down', at(0), at(10)))).toBe('activation_duration_invalid');
    expect(await refusal(() => activate(1, 'down', at(0), at(120)))).toBe('activation_duration_invalid');
    expect(await refusal(() => activate(1, 'down', at(30), at(0)))).toBe('activation_period_invalid');
    expect(await refusal(() => activate(1, 'sideways'))).toBe('direction_invalid');
    expect(await refusal(() => db.query(`select flexibility.activate(gen_random_uuid(), 'down', now(), now() + interval '30 minutes', 1)`))).toBe('device_not_flexible');
  });

  it('is asked with the notice its device needs, from the moment it is asked to its start', async () => {
    const soon = (minutes: number) => db.query(
      `select flexibility.activate($1, 'down', now() + make_interval(mins => $2), now() + make_interval(mins => $2 + 30), 1) id`, [pv, minutes]);
    await db.query('begin');
    await db.query(`update flexibility.devices set notice = '1 hour' where id = $1`, [pv]);
    expect(await refusal(() => soon(30))).toBe('activation_notice_short');
    await db.query('rollback');
    await db.query('begin');
    await db.query(`update flexibility.devices set notice = '1 hour' where id = $1`, [pv]);
    expect(await refusal(() => soon(90))).toBe('accepted');
    await db.query('rollback');
  });

  it('is read by the organisation of its device and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from flexibility.activations'))).rows).toHaveLength(1);
    expect((await asUser(db, USER_B, () => db.query('select id from flexibility.activations'))).rows).toHaveLength(0);
  });
});

describe('what an activation delivered', () => {
  // A second system and a heat pump on the same roof, each asked one
  // activation from 06:00 to 06:30; the quarter hour before, 05:45, is the
  // baseline of Meter Before / Meter After.
  let field: string;
  let heatPump: string;
  let fieldPower: string;
  let offtake: string;
  let site: string;

  const results = async (id: string) => {
    const r = await one<{ method: string; provenance: string; results: Record<string, number | unknown[]> }>(db,
      `select method, provenance, results from flexibility.settlements where id = $1`, [id]);
    const round = (x: unknown) => Number((x as number).toFixed(6));
    const x = r.results;
    return {
      method: r.method, provenance: r.provenance,
      baseline_kw: round(x.baseline_kw), delivered_kw: round(x.delivered_kw),
      requested_kwh: round(x.requested_kwh), adjusted_kwh: round(x.adjusted_kwh),
      deviation_kw: round(x.deviation_kw), deviation_pct: round(x.deviation_pct), realisation: round(x.realisation),
      ramped_kwh: round(x.ramped_kwh), realisation_at_ramp: round(x.realisation_at_ramp),
      intervals: (x.intervals as { at: string; delivered_kw: number; ramped_kw: number }[])
        .map((i) => [new Date(i.at).toISOString(), round(i.delivered_kw), round(i.ramped_kw)]),
    };
  };
  const settle = (activation: string, series: string, step = '15 minutes', method = 'meter_before_meter_after') =>
    db.query<{ id: string }>(`select flexibility.settle($1, $2, $3, $4::interval) id`, [activation, series, method, step]).then((r) => r.rows[0].id);
  const activate = (device: string, direction: string, kw: number) =>
    one<{ id: string }>(db, `select flexibility.activate($1, $2, $3, $4, $5, null, 'aggregator', 'ACT-2') id`, [device, direction, at(0), at(30), kw]).then((r) => r.id);

  beforeAll(async () => {
    site = (await one<{ id: string }>(db, `select participant_id id from devices where id = $1`, [pv])).id;
    field = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Field PV', null, 10, '2025-01-01') id`, [site])).id;
    heatPump = (await one<{ id: string }>(db, `select install_device($1, 'heat_pump', 'Heat pump', null, 6, '2025-01-01') id`, [site])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 6)`, [field]);
    await db.query(`insert into flexibility.devices (id, power_up_kw) values ($1, 4)`, [heatPump]);
    // The field produces 6 kW at 05:45, then 3.2 and 3 kW while asked 3 kW down.
    ({ seriesId: fieldPower } = await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_power', step: '15 minutes' },
      [6, 3.2, 3].map((value, i) => ({ at: at(15 * (i - 1)), value }))));
    // The meter of the roof takes 1 kWh at 05:45 (4 kW), then 0.5 and 0.55 kWh
    // (2 and 2.2 kW) while the heat pump is asked 2 kW up: less offtake.
    const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448000000000001', 'gs1_gsrn') id`, [site])).id;
    ({ seriesId: offtake } = await store(db, { object_kind: 'meter', object_id: meter, quantity_code: 'offtake_energy', step: '15 minutes' },
      [1, 0.5, 0.55].map((value, i) => ({ at: at(15 * (i - 1)), value }))));
  });

  it('is the production given up against the quarter hour before, down', async () => {
    const id = await settle(await activate(field, 'down', 3), fieldPower);
    // Delivered: 6 - 3.2 = 2.8 and 6 - 3 = 3 kW, a mean of 2.9 kW;
    // adjusted (2.8 + 3) x 0.25 h = 1.45 kWh of the 3 kW x 0.5 h = 1.5 kWh asked;
    // deviation 2.9 - 3 = -0.1 kW, -0.1 / 3 = -3.333 %; realisation 1.45 / 1.5.
    expect(await results(id)).toEqual({
      method: 'meter_before_meter_after', provenance: 'flexibility.settle 0.6.0',
      baseline_kw: 6, delivered_kw: 2.9, requested_kwh: 1.5, adjusted_kwh: 1.45,
      deviation_kw: -0.1, deviation_pct: -3.333333, realisation: 0.966667,
      // No ramp declared: the power asked is reached at once.
      ramped_kwh: 1.5, realisation_at_ramp: 0.966667,
      intervals: [[at(0), 2.8, 3], [at(15), 3, 3]],
    });
  });

  it('is the offtake a load gave up, read at the meter of its participant, up', async () => {
    const id = await settle(await activate(heatPump, 'up', 2), offtake);
    // Offtake as mean power: 4 kW before, then 2 and 2.2 kW; less offtake is
    // up: delivered 2 and 1.8 kW, a mean of 1.9; adjusted 0.95 of 1 kWh asked;
    // deviation -0.1 kW, -5 %.
    expect(await results(id)).toEqual({
      method: 'meter_before_meter_after', provenance: 'flexibility.settle 0.6.0',
      baseline_kw: 4, delivered_kw: 1.9, requested_kwh: 1, adjusted_kwh: 0.95,
      deviation_kw: -0.1, deviation_pct: -5, realisation: 0.95,
      ramped_kwh: 1, realisation_at_ramp: 0.95,
      intervals: [[at(0), 2, 2], [at(15), 1.8, 2]],
    });
  });

  it('is kept once per activation and method, a new computation replacing it, and read by the organisation of its device only', async () => {
    const activation = (await one<{ id: string }>(db, `select activation_id id from flexibility.settlements where device_id = $1`, [field])).id;
    const again = await settle(activation, fieldPower);
    expect((await one<{ n: number; id: string }>(db, `select count(*)::int n, min(id::text) id from flexibility.settlements where activation_id = $1`, [activation]))).toEqual({ n: 1, id: again });
    const same = await one<{ same: boolean }>(db, `select s.organisation_id = d.organisation_id same from flexibility.settlements s join devices d on d.id = s.device_id where s.id = $1`, [again]);
    expect(same.same).toBe(true);
    expect((await asUser(db, USER_A, () => db.query('select id from flexibility.settlements'))).rows).toHaveLength(2);
    expect((await asUser(db, USER_B, () => db.query('select id from flexibility.settlements'))).rows).toHaveLength(0);
  });

  it('is refused by name when it cannot be read', async () => {
    const activation = await activate(field, 'down', 2);
    const { seriesId: setpoint } = await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_power', kind: 'setpoint', value_kind: 'instant', name: 'setpoint' },
      [{ at: at(0), value: 1 }]);
    const { seriesId: neighbour } = await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_power', step: '15 minutes', name: 'neighbour' },
      [{ at: at(-15), value: 1 }]);
    const { seriesId: voltage } = await store(db, { object_kind: 'device', object_id: field, quantity_code: 'voltage', step: '15 minutes' },
      [{ at: at(0), value: 230 }]);
    expect(await refusal(() => settle(activation, setpoint))).toBe('delivery_series_required');
    expect(await refusal(() => settle(activation, neighbour))).toBe('delivery_series_required');
    expect(await refusal(() => settle(activation, voltage))).toBe('delivery_series_required');
    expect(await refusal(() => settle(activation, fieldPower, '15 minutes', 'average_of_days'))).toBe('baseline_method_unknown');
    expect(await refusal(() => settle(activation, fieldPower, '20 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => settle(activation, fieldPower, '1 day'))).toBe('step_unsupported');
    expect(await refusal(() => settle(activation, gen()))).toBe('series_not_found');
    expect(await refusal(() => settle(gen(), fieldPower))).toBe('activation_not_found');
    // Nothing measured in the quarter hour before 06:00, or one quarter hour missing during the activation.
    const { seriesId: late } = await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_power', step: '15 minutes', name: 'late' },
      [{ at: at(0), value: 3 }, { at: at(15), value: 3 }]);
    expect(await refusal(() => settle(activation, late))).toBe('baseline_values_required');
    const { seriesId: short } = await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_power', step: '15 minutes', name: 'short' },
      [{ at: at(-15), value: 6 }, { at: at(0), value: 3 }]);
    expect(await refusal(() => settle(activation, short))).toBe('delivery_values_required');
  });

  it('is never read from a part of the energy of a step, nor from a longer one, nor from the silence of a register', async () => {
    const activation = await activate(field, 'down', 1);
    const kept = async (name: string, step: string, values: { at: string; value: number }[]) =>
      (await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_energy', step, name }, values)).seriesId;
    // 6 kW before and 5 kW during, as energy every 5 minutes from 05:45 to 06:30.
    const fives = Array.from({ length: 9 }, (_, i) => ({ at: at(5 * i - 15), value: (i < 3 ? 6 : 5) / 12 }));
    expect((await results(await settle(activation, await kept('whole', '5 minutes', fives)))).delivered_kw).toBe(1);
    // 06:05 missing: 3.33 kW in its quarter hour, 2.67 kW that nobody gave up.
    expect(await refusal(async () => settle(activation, await kept('a gap', '5 minutes', fives.filter((_, i) => i !== 4))))).toBe('delivery_values_required');
    expect(await refusal(async () => settle(activation, await kept('a gap before', '5 minutes', fives.filter((_, i) => i !== 1))))).toBe('baseline_values_required');
    expect(await refusal(async () => settle(activation, await kept('by hour', '1 hour', [{ at: at(-60), value: 6 }, { at: at(0), value: 5 }])))).toBe('series_step_too_long');
    // 6 kW until 06:00 and 5 kW after, on a register read every 15 minutes from 05:45.
    const index = (i: number) => 1000 + (i < 1 ? 0 : 1.5 + (i - 1) * 1.25);
    const register = async (name: string, read: number[]) =>
      (await store(db, { object_kind: 'device', object_id: field, quantity_code: 'production_energy', value_kind: 'cumulative', step: '15 minutes', name },
        read.map((i) => ({ at: at(15 * (i - 1)), value: index(i) })))).seriesId;
    expect((await results(await settle(activation, await register('register', [0, 1, 2, 3])))).delivered_kw).toBe(1);
    // Silent from 06:15 to 07:30: 6.25 kWh in the last quarter hour, 25 kW.
    expect(await refusal(async () => settle(activation, await register('silent after', [0, 1, 2, 7])))).toBe('delivery_values_required');
    // Silent from 05:45 to 06:15: 2.75 kWh in the quarter hour before, a baseline of 11 kW.
    expect(await refusal(async () => settle(activation, await register('silent before', [0, 2, 3])))).toBe('baseline_values_required');
  });

  it('is read against the power the device could reach at the ramp it declares', async () => {
    // A third system that changes by 0.15 kW a minute, asked 3 kW down from
    // 06:00 to 06:30: it reaches 3 kW at 3 / 0.15 = 20 minutes. Its mean
    // power at its ramp is 0.15 x (0 + 15) / 2 = 1.125 kW in the first quarter
    // hour, and (0.15 x (20² - 15²) / 2 + 3 x (30 - 20)) / 15 = 2.875 kW in
    // the second: (1.125 + 2.875) x 0.25 h = 1 kWh it could adjust.
    const shed = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Shed PV', null, 10, '2025-01-01') id`, [site])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw, ramp_kw_per_min) values ($1, 6, 0.15)`, [shed]);
    const { seriesId: shedPower } = await store(db, { object_kind: 'device', object_id: shed, quantity_code: 'production_power', step: '15 minutes' },
      [6, 4.6, 3].map((value, i) => ({ at: at(15 * (i - 1)), value })));
    const id = await settle(await activate(shed, 'down', 3), shedPower);
    // Delivered 1.4 and 3 kW: 1.1 kWh adjusted, 1.1 / 1.5 of the energy asked,
    // 1.1 / 1 of what its ramp allowed.
    expect(await results(id)).toEqual({
      method: 'meter_before_meter_after', provenance: 'flexibility.settle 0.6.0',
      baseline_kw: 6, delivered_kw: 2.2, requested_kwh: 1.5, adjusted_kwh: 1.1,
      deviation_kw: -0.8, deviation_pct: -26.666667, realisation: 0.733333,
      ramped_kwh: 1, realisation_at_ramp: 1.1,
      intervals: [[at(0), 1.4, 1.125], [at(15), 3, 2.875]],
    });
    const inputs = await one<{ ramp: number }>(db, `select (inputs->>'ramp_kw_per_min')::float8 ramp from flexibility.settlements where id = $1`, [id]);
    expect(inputs.ramp).toBe(0.15);
    // Outside an offer, an activation has no price and no remuneration.
    const paid = await one<{ remuneration: unknown }>(db, `select results->'remuneration' remuneration from flexibility.settlements where id = $1`, [id]);
    expect(paid.remuneration).toBeNull();
  });
});

const gen = () => '00000000-0000-4000-8000-0000000000ff';

describe('an offer', () => {
  // The barn roof offers its PV system for a product of Testland that buys
  // power downwards only, 2 kW at least, from 06:00 to 08:00.
  let site: string;
  let other: string;
  let otherPv: string;
  let offer: string;

  const newOffer = (fields: Record<string, unknown> = {}) =>
    one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, $2, $3, $4, $5, $6, 120) returning id`,
      [fields.participant ?? site, fields.product ?? 'zz_reserve_down', fields.direction ?? 'down', at(0), at(120), fields.volume ?? 3]);
  const activate = (direction: string, from: string, to: string, offerId: string | null, device = pv) =>
    one<{ id: string }>(db, `select flexibility.activate($1, $2, $3, $4, 2, null, 'aggregator', 'OFFER-1', 'person', $5) id`,
      [device, direction, from, to, offerId]);

  beforeAll(async () => {
    site = (await one<{ id: string }>(db, `select participant_of('device', $1) id`, [pv])).id;
    const org = (await one<{ id: string }>(db, `select organisation_id id from participants where id = $1`, [site])).id;
    await db.query(`insert into sources (code, name) values ('zz_tso', 'The grid operator of Testland') on conflict do nothing`);
    await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                    values ('YY', 'Otherland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:yy')`);
    await db.query(`insert into flexibility.products (code, country, name, direction, min_volume_kw, source_code, reference, published_by) values
                    ('zz_reserve_down', 'ZZ', 'Downward reserve', 'down', 2, 'zz_tso', 'Rules of the reserve, article 4', 'pack:zz'),
                    ('yy_reserve', 'YY', 'Reserve of Otherland', null, null, 'zz_tso', 'Rules of Otherland', 'pack:yy')`);
    other = await participant(db, { organisation_id: org, name: 'Mill roof', country: 'ZZ', time_zone: 'UTC' });
    otherPv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Mill PV', null, 10, '2025-01-01') id`, [other])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 6)`, [otherPv]);
  });

  it('pools devices of the participant that offers, for a product of its country, and carries its organisation', async () => {
    offer = (await newOffer()).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [offer, pv]);
    const o = await one<{ status: string; same_org: boolean; currency: string }>(db,
      `select o.status, o.organisation_id = p.organisation_id same_org, c.currency
         from flexibility.offers o join participants p on p.id = o.participant_id
         join flexibility.products f on f.code = o.product_code join countries c on c.code = f.country
        where o.id = $1`, [offer]);
    expect(o).toEqual({ status: 'draft', same_org: true, currency: 'ZZZ' });
  });

  it('is refused by name when its product, its volume or its devices do not fit', async () => {
    expect(await refusal(() => newOffer({ product: 'yy_reserve' }))).toBe('offer_product_country');
    expect(await refusal(() => newOffer({ direction: 'up' }))).toBe('offer_direction_invalid');
    expect(await refusal(() => newOffer({ volume: 1.5 }))).toBe('offer_volume_invalid');
    expect(await refusal(() => newOffer({ product: 'zz_unknown' }))).toMatch(/foreign key/);
    expect(await refusal(() => db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [offer, otherPv])))
      .toBe('offer_device_foreign');
  });

  it('carries an activation only once accepted, on one of its devices, in its direction and inside its window', async () => {
    expect(await refusal(() => activate('down', at(0), at(30), offer))).toBe('offer_not_accepted');
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offer]);
    expect(await refusal(() => activate('down', at(105), at(135), offer))).toBe('activation_outside_offer');
    expect(await refusal(() => activate('down', at(0), at(30), offer, otherPv))).toBe('activation_outside_offer');
    await db.query(`update flexibility.devices set power_up_kw = 4 where id = $1`, [pv]);
    expect(await refusal(() => activate('up', at(0), at(30), offer))).toBe('activation_outside_offer');
    const { id } = await activate('down', at(30), at(60), offer);
    expect((await one<{ offer_id: string }>(db, `select offer_id from flexibility.activations where id = $1`, [id])).offer_id).toBe(offer);
  });

  it('is paid the energy its activation adjusted, at its price, in the currency of the country of its product', async () => {
    // The barn system ran at 6 kW from 06:15 and gave up 2 kW from 06:30 to
    // 07:00, as asked: 2 kW x 0.5 h = 1 kWh adjusted, 0.001 MWh x 120 = 0.12.
    await store(db, { object_kind: 'device', object_id: pv, quantity_code: 'production_power', step: '15 minutes' },
      [6, 4, 4].map((value, i) => ({ at: at(15 * (i + 1)), value })));
    const activation = (await one<{ id: string }>(db, `select id from flexibility.activations where offer_id = $1`, [offer])).id;
    const settlement = (await one<{ id: string }>(db, `select flexibility.settle($1, $2) id`, [activation, power])).id;
    const r = await one<{ adjusted: number; remuneration: number; price: number; currency: string }>(db,
      `select (results->>'adjusted_kwh')::float8 adjusted, (results->>'remuneration')::float8 remuneration,
              (inputs->>'price_per_mwh')::float8 price, inputs->>'currency' currency
         from flexibility.settlements where id = $1`, [settlement]);
    expect({ ...r, adjusted: Number(r.adjusted.toFixed(6)), remuneration: Number(r.remuneration.toFixed(6)) })
      .toEqual({ adjusted: 1, remuneration: 0.12, price: 120, currency: 'ZZZ' });
  });

  it('is read by the organisation of its participant and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from flexibility.offers'))).rows).toHaveLength(1);
    expect((await asUser(db, USER_B, () => db.query('select id from flexibility.offers'))).rows).toHaveLength(0);
    expect((await asUser(db, USER_B, () => db.query('select offer_id from flexibility.offer_devices'))).rows).toHaveLength(0);
    expect((await asUser(db, USER_B, () => db.query('select code from flexibility.products'))).rows).toHaveLength(2);
  });

  it('never offers more than the capacity prequalified, when its product asks a prequalification', async () => {
    // A product of Testland whose market prequalifies the pool first; the
    // barn roof drafts an offer of 3 kW downwards from 06:00 to 08:00.
    await db.query(`insert into flexibility.products (code, country, name, direction, source_code, reference, published_by, prequalification_required)
                    values ('zz_balancing_down', 'ZZ', 'Prequalified downward reserve', 'down', 'zz_tso', 'Rules of the reserve, article 9', 'pack:zz', true)`);
    const id = (await newOffer({ product: 'zz_balancing_down' })).id;
    const submit = (status = 'submitted') => db.query(`update flexibility.offers set status = $2 where id = $1`, [id, status]);
    const prequalify = (kw: number, from: string, to: string | null) =>
      db.query(`insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, valid_to, reference)
                values ($1, 'zz_balancing_down', 'down', $2, $3, $4, 'PQ-2026-17')`, [site, kw, from, to]);
    const granted = async (from: string, to: string) =>
      (await one<{ kw: string | null }>(db, `select flexibility.prequalified_kw($1, 'zz_balancing_down', 'down', $2, $3) kw`, [site, from, to])).kw;

    // A draft is prepared before the test; submitted without a prequalification, it is refused.
    expect(await refusal(() => submit())).toBe('offer_not_prequalified');
    expect(await granted(at(0), at(120))).toBeNull();

    // 2 kW granted until 07:00: the window of the offer is not covered.
    await prequalify(2, at(-60), at(60));
    expect(await granted(at(0), at(60))).toBe('2.000');
    expect(await granted(at(0), at(120))).toBeNull();
    expect(await refusal(() => submit())).toBe('offer_not_prequalified');

    // 2 kW granted from then on, the earlier one closed: 3 kW offered is more.
    await prequalify(2, at(-60), null);
    expect(await granted(at(0), at(120))).toBe('2.000');
    expect(await refusal(() => submit())).toBe('offer_not_prequalified');
    await db.query(`update flexibility.offers set volume_kw = 2 where id = $1`, [id]);
    expect(await asUser(db, USER_A, () => refusal(() => submit()))).toBe('accepted');
    await submit('accepted');

    // Once offered, its volume and its window stay within what was granted.
    expect(await refusal(() => db.query(`update flexibility.offers set volume_kw = 3 where id = $1`, [id]))).toBe('offer_not_prequalified');
    expect(await refusal(() => db.query(`update flexibility.offers set window_start = $2 where id = $1`, [id, at(-90)])))
      .toBe('offer_not_prequalified');

    // A product that asks none is not held to it; a prequalification says what it rests on.
    expect(await refusal(() => prequalify(0, at(0), null))).toMatch(/prequalifications_capacity/);
    expect(await refusal(() => db.query(
      `insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, reference)
       values ($1, 'zz_balancing_down', 'down', 2, $2, ' ')`, [site, at(0)]))).toMatch(/prequalifications_reference/);

    // Read by the organisation of the participant, and by nobody else.
    expect((await asUser(db, USER_A, () => db.query('select id from flexibility.prequalifications'))).rows).toHaveLength(2);
    expect((await asUser(db, USER_B, () => db.query('select id from flexibility.prequalifications'))).rows).toHaveLength(0);
  });

  it('joins two prequalifications that follow each other to cover a window', async () => {
    // The operator granted 3 kW until 07:00, then 2 kW from 07:00: the
    // window of the offer, 06:00 to 08:00, crosses the change.
    await db.query(`insert into flexibility.products (code, country, name, direction, source_code, reference, published_by, prequalification_required)
                    values ('zz_balancing_joined', 'ZZ', 'Prequalified downward reserve, renewed', 'down', 'zz_tso', 'Rules of the reserve, article 9', 'pack:zz', true)`);
    const id = (await newOffer({ product: 'zz_balancing_joined', volume: 2 })).id;
    const submit = () => db.query(`update flexibility.offers set status = 'submitted' where id = $1`, [id]);
    const prequalify = (kw: number, from: string, to: string | null) =>
      db.query(`insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, valid_to, reference)
                values ($1, 'zz_balancing_joined', 'down', $2, $3, $4, 'PQ-2026-21')`, [site, kw, from, to]);
    const granted = async (from: string, to: string) =>
      (await one<{ kw: string | null }>(db, `select flexibility.prequalified_kw($1, 'zz_balancing_joined', 'down', $2, $3) kw`, [site, from, to])).kw;

    // A gap between the two: 3 kW until 06:30, 2 kW from 07:00.
    await prequalify(3, at(-60), at(30));
    await prequalify(2, at(60), null);
    expect(await granted(at(0), at(30))).toBe('3.000');
    expect(await granted(at(0), at(120))).toBeNull();
    expect(await refusal(() => submit())).toBe('offer_not_prequalified');

    // The gap closed, 3 kW from 06:30 to 07:00: the window is covered, at
    // the lowest capacity that holds over it.
    await prequalify(3, at(30), at(60));
    expect(await granted(at(0), at(60))).toBe('3.000');
    expect(await granted(at(0), at(120))).toBe('2.000');
    expect(await granted(at(60), at(120))).toBe('2.000');
    expect(await refusal(() => submit())).toBe('accepted');
    expect(await refusal(() => db.query(`update flexibility.offers set volume_kw = 3 where id = $1`, [id]))).toBe('offer_not_prequalified');

    // Where two hold at once, the larger counts.
    await prequalify(5, at(0), at(120));
    expect(await granted(at(0), at(120))).toBe('5.000');
    expect(await granted(at(-60), at(120))).toBe('3.000');
  });

  it('is never asked more than the capacity prequalified when the order runs, lowered or withdrawn after it was accepted', async () => {
    // 3 kW granted from 05:00 with no end; the offer of 3 kW downwards from
    // 06:00 to 08:00 on the barn PV is accepted.
    await db.query(`insert into flexibility.products (code, country, name, direction, source_code, reference, published_by, prequalification_required)
                    values ('zz_balancing_lowered', 'ZZ', 'Prequalified downward reserve, lowered', 'down', 'zz_tso', 'Rules of the reserve, article 9', 'pack:zz', true)`);
    // A second system on the barn roof, 5 kW downwards, asked by this offer only.
    const shed = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Barn shed PV', null, 5, '2025-01-01') id`, [site])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 5)`, [shed]);
    const id = (await newOffer({ product: 'zz_balancing_lowered', volume: 3 })).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [id, shed]);
    const first = (await one<{ id: string }>(db,
      `insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, valid_to, reference)
       values ($1, 'zz_balancing_lowered', 'down', 3, $2, null, 'PQ-2026-30') returning id`, [site, at(-60)])).id;
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [id]);

    // While 3 kW holds, an order of 2 kW runs.
    const asked = (await activate('down', at(0), at(15), id, shed)).id;

    // The operator lowers it to 1 kW from 07:00: the earlier one closed, the next opened.
    await db.query(`update flexibility.prequalifications set valid_to = $2 where id = $1`, [first, at(60)]);
    await db.query(`insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, valid_to, reference)
                    values ($1, 'zz_balancing_lowered', 'down', 1, $2, null, 'PQ-2026-31')`, [site, at(60)]);
    // The offer stays as it is; an order of 2 kW from 07:00, or across the change, is more than holds then.
    expect((await one<{ status: string; volume_kw: string }>(db, `select status, volume_kw from flexibility.offers where id = $1`, [id])))
      .toEqual({ status: 'accepted', volume_kw: '3.000' });
    expect(await refusal(() => activate('down', at(60), at(75), id, shed))).toBe('offer_not_prequalified');
    expect(await refusal(() => activate('down', at(45), at(75), id, shed))).toBe('offer_not_prequalified');
    // Before 07:00 the 3 kW still hold; an order kept is not checked again, a change of it is.
    expect(await refusal(() => activate('down', at(15), at(30), id, shed))).toBe('accepted');
    expect(await refusal(() => db.query(`update flexibility.activations set start_at = $2, end_at = $3 where id = $1`, [asked, at(60), at(75)])))
      .toBe('offer_not_prequalified');

    // Withdrawn from 07:30: nothing more can be asked from then on.
    await db.query(`update flexibility.prequalifications set valid_to = $1 where valid_to is null and product_code = 'zz_balancing_lowered'`, [at(90)]);
    expect(await refusal(() => activate('down', at(90), at(105), id, shed))).toBe('offer_not_prequalified');
  });
});

describe('an offer of a group', () => {
  // A supplier pools the batteries of its households: a group of Testland
  // holds two households, one directly and one through a street it groups.
  // The group offers 5 kW downwards; each battery gives 3 kW at most. A
  // household of another project, and one of Otherland, stay out.
  let group: string;
  let pooled: string;
  let batteries: string[];
  let outsider: string;
  let foreign: string;
  let houses: string[];
  let street: string;

  const device = async (participantId: string, name: string) => {
    const id = (await one<{ id: string }>(db, `select install_device($1, 'battery', $2, null, 5, '2025-01-01') id`, [participantId, name])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 3)`, [id]);
    return id;
  };
  const member = (project: string, org: string, name: string, parent: string, country = 'ZZ') =>
    one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, parent_id, name, country, time_zone) values ($1, $2, $3, $4, $5, 'UTC') returning id`,
      [org, project, parent, name, country]).then((r) => r.id);
  const pool = (offerId: string, deviceId: string) =>
    db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [offerId, deviceId]);
  const asOwner = <T>(sql: string, params: unknown[] = []) =>
    asUser(db, USER_A, async () => (await db.query<T>(sql, params)).rows);
  /**
   * A key of the organisation that offers, issued by its owner with
   * `capabilities` and delegated to the group: the access of the party an
   * offer is made to. Each call is one transaction that presents the key.
   */
  const groupKey = async (capabilities: string) => {
    const org = (await one<{ id: string }>(db, `select organisation_id id from participants where id = $1`, [group])).id;
    const key = await asUser(db, USER_A, async () => {
      const k = await one<{ api_key_id: string; secret: string }>(db,
        `select * from create_api_key($1, 'Balance responsible party', $2::text[])`, [org, capabilities]);
      await db.query('select * from delegate_api_key($1, $2)', [k.api_key_id, group]);
      return k;
    });
    return async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      await db.exec('begin');
      try {
        await db.query('select use_api_key($1)', [key.secret]);
        await db.exec('set local role authenticated');
        const rows = (await db.query<T>(sql, params)).rows;
        await db.exec('commit');
        return rows;
      } catch (error) {
        await db.exec('rollback');
        throw error;
      }
    };
  };

  beforeAll(async () => {
    const org = (await one<{ id: string }>(db, `select organisation_id id from flexibility.devices where id = $1`, [pv])).id;
    const project = (await one<{ id: string }>(db,
      `insert into projects (organisation_id, name, country) values ($1, 'Households of a supplier', 'ZZ') returning id`, [org])).id;
    group = (await one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, name) values ($1, $2, 'Virtual battery') returning id`, [org, project])).id;
    street = (await one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, parent_id, name) values ($1, $2, $3, 'Mill street') returning id`,
      [org, project, group])).id;
    const first = await member(project, org, 'House 1', group);
    const second = await member(project, org, 'House 2', street);
    const abroad = await member(project, org, 'House abroad', group, 'YY');
    houses = [first, second];
    batteries = [await device(first, 'Battery 1'), await device(second, 'Battery 2')];
    foreign = await device(abroad, 'Battery abroad');
    const alone = await participant(db, { organisation_id: org, name: 'House apart', country: 'ZZ', time_zone: 'UTC' });
    outsider = await device(alone, 'Battery apart');
    pooled = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 5, 120) returning id`, [group, at(0), at(120)])).id;
  });

  it('is in the country of the project of the group, which has no place', async () => {
    expect((await one<{ country: string | null }>(db, `select country_of('participant', $1) country`, [group])).country).toBeNull();
    expect((await one<{ country: string }>(db, `select flexibility.offer_country($1) country`, [group])).country).toBe('ZZ');
    expect(await refusal(() => db.query(
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw)
       values ($1, 'yy_reserve', 'down', $2, $3, 5)`, [group, at(0), at(120)]))).toBe('offer_product_country');
  });

  it('pools the devices of the participants it groups, at any depth, and no other', async () => {
    for (const battery of batteries) await pool(pooled, battery);
    const rows = await db.query<{ device_id: string }>(
      `select device_id from flexibility.offer_devices where offer_id = $1 order by device_id`, [pooled]);
    expect(rows.rows.map((r) => r.device_id)).toEqual([...batteries].sort());
    expect(await refusal(() => pool(pooled, outsider))).toBe('offer_device_foreign');
    expect(await refusal(() => pool(pooled, pv))).toBe('offer_device_foreign');
    expect(await refusal(() => pool(pooled, foreign))).toBe('offer_product_country');
  });

  it('carries an activation of each pooled device, and of no other', async () => {
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [pooled]);
    for (const battery of batteries) {
      const { id } = await one<{ id: string }>(db,
        `select flexibility.activate($1, 'down', $2, $3, 2.5, null, 'aggregator', 'POOL-1', 'person', $4) id`,
        [battery, at(30), at(60), pooled]);
      expect((await one<{ offer_id: string }>(db, `select offer_id from flexibility.activations where id = $1`, [id])).offer_id).toBe(pooled);
    }
    expect(await refusal(() => db.query(
      `select flexibility.activate($1, 'down', $2, $3, 2.5, null, 'aggregator', 'POOL-1', 'person', $4)`,
      [outsider, at(30), at(60), pooled]))).toBe('activation_outside_offer');
  });

  it('carries an activation only of a participant that takes part, and of a group it is in, on its days', async () => {
    const ask = (battery: string) => db.query(
      `select flexibility.activate($1, 'down', $2, $3, 2.5, null, 'aggregator', 'POOL-2', 'person', $4)`,
      [battery, at(60), at(90), pooled]);
    // House 1 left its supplier on 31 May; the street House 2 is in joins on 2 June.
    await db.query(`update participants set leave_date = '2026-05-31' where id = $1`, [houses[0]]);
    await db.query(`update participants set join_date = '2026-06-02' where id = $1`, [street]);
    expect(await refusal(() => ask(batteries[0]))).toBe('activation_outside_participation');
    expect(await refusal(() => ask(batteries[1]))).toBe('activation_outside_participation');
    // Leaving on the day of the activation still counts that day; the street joined on it.
    await db.query(`update participants set leave_date = '2026-06-01' where id = $1`, [houses[0]]);
    await db.query(`update participants set join_date = '2026-06-01' where id = $1`, [street]);
    expect(await refusal(() => ask(batteries[0]))).toBe('accepted');
    expect(await refusal(() => ask(batteries[1]))).toBe('accepted');
    await db.query(`update participants set leave_date = null where id = $1`, [houses[0]]);
    await db.query(`update participants set join_date = null where id = $1`, [street]);
  });

  it('asks a pooled device no more than the offer allows of it, and nothing when it allows nothing', async () => {
    const ask = (battery: string, kw: number) => db.query(
      `select flexibility.activate($1, 'down', $2, $3, $4, null, 'aggregator', 'POOL-3', 'person', $5)`,
      [battery, at(90), at(105), kw, pooled]);
    // The supplier lets House 1 give 2 kW of its 3 kW; House 2 withdrew its consent.
    await db.query(`update flexibility.offer_devices set max_kw = 2 where offer_id = $1 and device_id = $2`, [pooled, batteries[0]]);
    await db.query(`update flexibility.offer_devices set max_kw = 0 where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    expect(await refusal(() => ask(batteries[0], 2.5))).toBe('activation_power_invalid');
    expect(await refusal(() => ask(batteries[0], 2))).toBe('accepted');
    expect(await refusal(() => ask(batteries[1], 1))).toBe('activation_power_invalid');
    const asked = (await one<{ id: string }>(db, `select id from flexibility.activations where external_ref = 'POOL-3'`)).id;
    expect(await refusal(() => db.query(`update flexibility.activations set requested_kw = 2.5 where id = $1`, [asked])))
      .toBe('activation_power_invalid');
    expect(await refusal(() => db.query(`update flexibility.offer_devices set max_kw = -1 where offer_id = $1 and device_id = $2`, [pooled, batteries[0]])))
      .toMatch(/offer_devices_max_kw/);
    await db.query(`update flexibility.offer_devices set max_kw = null where offer_id = $1`, [pooled]);
  });

  it('gives the power its devices can give together, never a household', async () => {
    const capacity = async () => {
      const r = await one<{ devices: number; capacity_kw: string | null; volume_kw: string }>(db,
        `select devices, capacity_kw, volume_kw from flexibility.offer_capacity($1)`, [pooled]);
      return [r.devices, r.capacity_kw === null ? null : Number(r.capacity_kw), Number(r.volume_kw)];
    };
    // Two batteries declaring 3 kW downwards each.
    expect(await capacity()).toEqual([2, 6, 5]);
    // The offer allows 2 kW of the first: 2 + 3.
    await db.query(`update flexibility.offer_devices set max_kw = 2 where offer_id = $1 and device_id = $2`, [pooled, batteries[0]]);
    expect(await capacity()).toEqual([2, 5, 5]);
    // The second declares nothing and the offer says nothing of it: undecided.
    await db.query(`update flexibility.devices set power_down_kw = null where id = $1`, [batteries[1]]);
    expect(await capacity()).toEqual([2, null, 5]);
    // The offer allows 1 kW of it: 2 + 1.
    await db.query(`update flexibility.offer_devices set max_kw = 1 where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    expect(await capacity()).toEqual([2, 3, 5]);
    await db.query(`update flexibility.devices set power_down_kw = 3 where id = $1`, [batteries[1]]);
    await db.query(`update flexibility.offer_devices set max_kw = null where offer_id = $1`, [pooled]);
    expect(await refusal(() => db.query(`select * from flexibility.offer_capacity($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_capacity($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives the same power device type by device type, rows that sum to the pool', async () => {
    const byType = async () => (await db.query<{ device_type: string; devices: number; capacity_kw: string | null }>(
      `select device_type, devices, capacity_kw from flexibility.offer_capacity_by_type($1)`, [pooled])).rows
      .map((r) => [r.device_type, r.devices, r.capacity_kw === null ? null : Number(r.capacity_kw)]);
    const pool = async () => {
      const r = await one<{ devices: number; capacity_kw: string | null }>(db,
        `select devices, capacity_kw from flexibility.offer_capacity($1)`, [pooled]);
      return [r.devices, r.capacity_kw === null ? null : Number(r.capacity_kw)];
    };
    // Two batteries of 3 kW each: one type.
    expect(await byType()).toEqual([['battery', 2, 6]]);
    // The first household adds a heat pump that can give 2 kW downwards.
    const heatPump = (await one<{ id: string }>(db,
      `select install_device($1, 'heat_pump', 'Heat pump 1', null, 4, '2025-01-01') id`, [houses[0]])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 2)`, [heatPump]);
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [pooled, heatPump]);
    expect(await byType()).toEqual([['battery', 2, 6], ['heat_pump', 1, 2]]);
    expect(await pool()).toEqual([3, 8]);
    // The household allows 1 kW of it: the type and the pool read the same lesser.
    await db.query(`update flexibility.offer_devices set max_kw = 1 where offer_id = $1 and device_id = $2`, [pooled, heatPump]);
    expect(await byType()).toEqual([['battery', 2, 6], ['heat_pump', 1, 1]]);
    expect(await pool()).toEqual([3, 7]);
    // A heat pump that says nothing leaves its type, and the pool, undecided; the batteries stay decided.
    await db.query(`update flexibility.offer_devices set max_kw = null where offer_id = $1 and device_id = $2`, [pooled, heatPump]);
    await db.query(`update flexibility.devices set power_down_kw = null where id = $1`, [heatPump]);
    expect(await byType()).toEqual([['battery', 2, 6], ['heat_pump', 1, null]]);
    expect(await pool()).toEqual([3, null]);
    await db.query(`delete from flexibility.offer_devices where offer_id = $1 and device_id = $2`, [pooled, heatPump]);
    await db.query(`delete from flexibility.devices where id = $1`, [heatPump]);
    expect(await byType()).toEqual([['battery', 2, 6]]);
    expect(await refusal(() => db.query(`select * from flexibility.offer_capacity_by_type($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_capacity_by_type($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives the quarter hours each device type was a member and available over its window', async () => {
    const intervals = async (step = '15 minutes') => (await db.query<{
      device_type: string; devices: number; intervals: number; member_intervals: number; available_intervals: number | null;
    }>(`select * from flexibility.offer_intervals_by_type($1, $2::interval)`, [pooled, step])).rows
      .map((r) => [r.device_type, r.devices, r.intervals, r.member_intervals, r.available_intervals]);
    // Two batteries over a window of two hours: eight quarter hours each, all of them members and available.
    expect(await intervals()).toEqual([['battery', 2, 8, 16, 16]]);
    expect(await intervals('1 hour')).toEqual([['battery', 2, 2, 4, 4]]);
    // House 1 left its supplier on 31 May: its battery is no member of the window.
    await db.query(`update participants set leave_date = '2026-05-31' where id = $1`, [houses[0]]);
    expect(await intervals()).toEqual([['battery', 2, 8, 8, 8]]);
    await db.query(`update participants set leave_date = null where id = $1`, [houses[0]]);
    // The supplier withdrew the consent of House 2: a member, never available.
    await db.query(`update flexibility.offer_devices set max_kw = 0 where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    expect(await intervals()).toEqual([['battery', 2, 8, 16, 8]]);
    await db.query(`update flexibility.offer_devices set max_kw = null where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    // House 1 allows nothing from 07:00: its last four quarter hours are no longer available.
    const { id: zero } = await one<{ id: string }>(db,
      `insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source)
       values ('device', $1, 'flexibility_household_down_kw', '0', $2, 'the household, in its app') returning id`, [batteries[0], at(60)]);
    expect(await intervals()).toEqual([['battery', 2, 8, 16, 12]]);
    await db.query('delete from attributes where id = $1', [zero]);
    // A heat pump that says nothing it can give: a member, its availability undecided; the batteries stay decided.
    const heatPump = (await one<{ id: string }>(db,
      `select install_device($1, 'heat_pump', 'Heat pump 1', null, 4, '2025-01-01') id`, [houses[0]])).id;
    await db.query(`insert into flexibility.devices (id) values ($1)`, [heatPump]);
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [pooled, heatPump]);
    expect(await intervals()).toEqual([['battery', 2, 8, 16, 16], ['heat_pump', 1, 8, 8, null]]);
    await db.query(`delete from flexibility.offer_devices where offer_id = $1 and device_id = $2`, [pooled, heatPump]);
    await db.query(`delete from flexibility.devices where id = $1`, [heatPump]);
    expect(await intervals()).toEqual([['battery', 2, 8, 16, 16]]);
    expect(await refusal(() => intervals('7 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => intervals('1 day'))).toBe('step_unsupported');
    expect(await refusal(() => db.query(`select * from flexibility.offer_intervals_by_type($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_intervals_by_type($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives the same quarter hours month by month over the offers of the group, for the buckets in the period', async () => {
    const monthly = async (from: string, to: string, step = '15 minutes') => (await db.query<{
      month: Date; device_type: string; offers: number; devices: number; member_intervals: number; available_intervals: number | null;
    }>(`select * from flexibility.offers_monthly_intervals($1, $2, $3, $4::interval)`, [group, from, to, step])).rows
      .map((r) => [r.month.toISOString().slice(0, 7), r.device_type, r.offers, r.devices, r.member_intervals, r.available_intervals]);
    const byOffer = (await db.query<{ member_intervals: number; available_intervals: number }>(
      `select member_intervals, available_intervals from flexibility.offer_intervals_by_type($1)`, [pooled])).rows[0]!;
    // The month of June holds the whole window of the offer: the same figures as the offer reads.
    expect(await monthly('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z'))
      .toEqual([['2026-06', 'battery', 1, 2, byOffer.member_intervals, byOffer.available_intervals]]);
    // A period that starts at 07:00 counts the buckets that start in it: four quarter hours of each battery.
    expect(await monthly(at(60), '2026-07-01T00:00:00Z')).toEqual([['2026-06', 'battery', 1, 2, 8, 8]]);
    // House 2 withdrew its consent: a member, never available.
    await db.query(`update flexibility.offer_devices set max_kw = 0 where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    expect(await monthly('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z')).toEqual([['2026-06', 'battery', 1, 2, 16, 8]]);
    await db.query(`update flexibility.offer_devices set max_kw = null where offer_id = $1 and device_id = $2`, [pooled, batteries[1]]);
    // No offer in May.
    expect(await monthly('2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z')).toEqual([]);
    // The party the offers are made to reads the same figures with its key, the group's and no other.
    const sql = 'select * from flexibility.offers_monthly_intervals($1, $2, $3)';
    const june = [group, '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z'];
    const withKey = await groupKey('{flexibility.read}');
    expect(await withKey(sql, june)).toEqual(await asOwner(sql, june));
    const apart = (await one<{ id: string }>(db, `select participant_of('device', $1) id`, [outsider])).id;
    expect(await refusal(() => withKey(sql, [apart, june[1], june[2]]))).toBe('participant_not_found');
    // The module cuts the buckets for itself: the API roles never call it.
    expect(await refusal(() => asUser(db, USER_A, () => db.query('select * from flexibility.offer_device_buckets($1)', [pooled]))))
      .not.toBe('accepted');
    expect(await refusal(() => monthly('2026-07-01T00:00:00Z', '2026-06-01T00:00:00Z'))).toBe('period_invalid');
    expect(await refusal(() => monthly('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', '7 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => asUser(db, USER_B, () => monthly('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z'))))
      .toBe('participant_not_found');
  });

  it('gives what it delivered over the activations asked under it, never a household', async () => {
    const delivery = async () => {
      const r = await one<Record<string, unknown>>(db,
        `select direction, currency, activations, devices, settled, requested_kwh, adjusted_kwh, realisation,
                realisation_at_ramp, remuneration
           from flexibility.offer_delivery($1)`, [pooled]);
      return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? Number(v.toFixed(6)) : v]));
    };
    // Five activations of the two batteries (POOL-1 twice, POOL-2 twice, POOL-3 once), none settled yet.
    expect(await delivery()).toEqual({ direction: 'down', currency: 'ZZZ', activations: 5, devices: 2, settled: 0,
      requested_kwh: null, adjusted_kwh: null, realisation: null, realisation_at_ramp: null, remuneration: null });
    // Each battery injected 3 kW, then 0.5 kW while POOL-1 asked 2.5 kW less from 06:30 to 07:00.
    for (const battery of batteries) {
      const { seriesId } = await store(db, { object_kind: 'device', object_id: battery, quantity_code: 'production_power', step: '15 minutes' },
        [3, 3, 0.5, 0.5, 3, 3, 3, 3].map((value, i) => ({ at: at(15 * i), value })));
      const asked = (await one<{ id: string }>(db,
        `select id from flexibility.activations where external_ref = 'POOL-1' and device_id = $1`, [battery])).id;
      await db.query(`select flexibility.settle($1, $2)`, [asked, seriesId]);
    }
    // 2.5 kW x 0.5 h = 1.25 kWh asked and adjusted of each; 0.0025 MWh x 120 = 0.3.
    expect(await delivery()).toEqual({ direction: 'down', currency: 'ZZZ', activations: 5, devices: 2, settled: 2,
      requested_kwh: 2.5, adjusted_kwh: 2.5, realisation: 1, realisation_at_ramp: 1, remuneration: 0.3 });
    expect(await refusal(() => db.query(`select * from flexibility.offer_delivery($1, 'day_matching')`, [pooled])))
      .toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(`select * from flexibility.offer_delivery($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_delivery($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives what it delivered interval by interval, the power asked against the power delivered, which sums to what it delivered', async () => {
    const intervals = async (offer = pooled) => (await db.query<Record<string, unknown>>(
      `select interval_start, interval_end, activations, devices, requested_kw, delivered_kw, ramped_kw, deviation_kw, realisation
         from flexibility.offer_delivery_intervals($1)`, [offer])).rows
      .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) =>
        [k, v instanceof Date ? v.toISOString() : typeof v === 'number' ? Number(v.toFixed(6)) : v])));
    // POOL-1 is settled on both batteries: 2.5 kW asked of each from 06:30 to 07:00, and delivered.
    const quarter = (from: number) => ({ interval_start: at(from), interval_end: at(from + 15), activations: 2, devices: 2,
      requested_kw: 5, delivered_kw: 5, ramped_kw: 5, deviation_kw: 0, realisation: 1 });
    expect(await intervals()).toEqual([quarter(30), quarter(45)]);
    // House 2 gave only 1.5 kW of its 2.5 in the second quarter hour: the gap shows there, and the energy agrees.
    const second = await one<{ id: string; device_id: string }>(db,
      `select id, device_id from flexibility.activations where external_ref = 'POOL-1' and device_id = $1`, [batteries[1]]);
    const { seriesId } = await store(db, { object_kind: 'device', object_id: second.device_id, quantity_code: 'production_power', step: '15 minutes' },
      [3, 3, 0.5, 1.5, 3, 3, 3, 3].map((value, i) => ({ at: at(15 * i), value })));
    await db.query(`select flexibility.settle($1, $2)`, [second.id, seriesId]);
    expect(await intervals()).toEqual([quarter(30), { ...quarter(45), delivered_kw: 4, deviation_kw: -1, realisation: 0.8 }]);
    const whole = await one<{ adjusted_kwh: number }>(db, `select adjusted_kwh from flexibility.offer_delivery($1)`, [pooled]);
    const rows = await intervals();
    expect(Number(rows.reduce((n, r) => n + (r.delivered_kw as number) * 0.25, 0).toFixed(6))).toBe(Number(whole.adjusted_kwh.toFixed(6)));
    // As it was, for the tests that follow.
    await store(db, { object_kind: 'device', object_id: second.device_id, quantity_code: 'production_power', step: '15 minutes' },
      [3, 3, 0.5, 0.5, 3, 3, 3, 3].map((value, i) => ({ at: at(15 * i), value })));
    await db.query(`select flexibility.settle($1, $2)`, [second.id, seriesId]);
    expect(await intervals()).toEqual([quarter(30), quarter(45)]);
    expect(await refusal(() => db.query(`select * from flexibility.offer_delivery_intervals($1, 'day_matching')`, [pooled])))
      .toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(`select * from flexibility.offer_delivery_intervals($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_delivery_intervals($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives whoever offers the share of each participant in it, which sums to what it delivered', async () => {
    const shares = (await db.query<Record<string, unknown>>(
      `select participant_id, currency, activations, devices, settled, requested_kwh, adjusted_kwh, realisation, remuneration
         from flexibility.offer_shares($1)`, [pooled])).rows
      .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? Number(v.toFixed(6)) : v])));
    // House 1: POOL-1, POOL-2 and POOL-3; House 2: POOL-1 and POOL-2. POOL-1 of each is settled: 1.25 kWh, 0.15.
    const share = (participantId: string, activations: number) => ({ participant_id: participantId, currency: 'ZZZ', activations,
      devices: 1, settled: 1, requested_kwh: 1.25, adjusted_kwh: 1.25, realisation: 1, remuneration: 0.15 });
    expect(shares).toEqual([share(houses[0], 3), share(houses[1], 2)].sort((a, b) => a.participant_id.localeCompare(b.participant_id)));
    const whole = await one<{ activations: number; remuneration: number }>(db,
      `select activations, remuneration from flexibility.offer_delivery($1)`, [pooled]);
    expect(shares.reduce((n, s) => n + (s.activations as number), 0)).toBe(whole.activations);
    expect(Number(shares.reduce((n, s) => n + (s.remuneration as number), 0).toFixed(6))).toBe(Number(whole.remuneration.toFixed(6)));
    expect(await refusal(() => db.query(`select * from flexibility.offer_shares($1, 'day_matching')`, [pooled])))
      .toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(`select * from flexibility.offer_shares($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_shares($1)`, [pooled]))))
      .toBe('offer_not_found');
  });

  it('gives what the offers of the group delivered, month by month, which sums to what each delivered', async () => {
    const months = `select month, direction, currency, offers, activations, devices, settled, requested_kwh, adjusted_kwh,
                           realisation, realisation_at_ramp, remuneration
                      from flexibility.offers_monthly($1, $2, $3)`;
    const round = (rows: Record<string, unknown>[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) =>
      [k, v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'number' ? Number(v.toFixed(6)) : v])));
    const year = ['2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'];
    // One offer of the group in June, its five activations, POOL-1 settled on both batteries.
    const rows = round((await db.query<Record<string, unknown>>(months, [group, ...year])).rows);
    expect(rows).toEqual([{ month: '2026-06-01', direction: 'down', currency: 'ZZZ', offers: 1, activations: 5, devices: 2,
      settled: 2, requested_kwh: 2.5, adjusted_kwh: 2.5, realisation: 1, realisation_at_ramp: 1, remuneration: 0.3 }]);
    // The months sum to what the offer delivered.
    const whole = round([await one<Record<string, unknown>>(db,
      `select activations, settled, adjusted_kwh, remuneration from flexibility.offer_delivery($1)`, [pooled])])[0];
    expect({ activations: rows[0].activations, settled: rows[0].settled, adjusted_kwh: rows[0].adjusted_kwh, remuneration: rows[0].remuneration })
      .toEqual(whole);
    // An activation counts in the month it starts: none before June, none for a household that offers nothing.
    expect((await db.query(months, [group, '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z'])).rows).toEqual([]);
    expect((await db.query(months, [houses[0], ...year])).rows).toEqual([]);
    // The party the offers are made to reads the same figures with its key, the group's and no other.
    const withKey = await groupKey('{flexibility.read}');
    expect(await withKey(months, [group, ...year])).toEqual(await asOwner(months, [group, ...year]));
    const apart = (await one<{ id: string }>(db, `select participant_of('device', $1) id`, [outsider])).id;
    expect(await refusal(() => withKey(months, [apart, ...year]))).toBe('participant_not_found');
    // Refused by name.
    expect(await refusal(() => db.query(months, [group, year[1], year[0]]))).toBe('period_invalid');
    expect(await refusal(() => db.query(`select * from flexibility.offers_monthly($1, $2, $3, 'day_matching')`, [group, ...year])))
      .toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(months, [gen(), ...year]))).toBe('participant_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(months, [group, ...year])))).toBe('participant_not_found');
  });

  it('gives whoever offers the share of each household in the month, which sums to the month of the group', async () => {
    const shares = `select month, participant_id, direction, currency, offers, activations, devices, settled, requested_kwh, adjusted_kwh,
                           realisation, realisation_at_ramp, remuneration
                      from flexibility.offers_monthly_shares($1, $2, $3)`;
    const round = (rows: Record<string, unknown>[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) =>
      [k, v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'number' ? Number(v.toFixed(6)) : v])));
    const year = ['2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'];
    // June: House 1 was asked POOL-1, POOL-2 and POOL-3, House 2 POOL-1 and POOL-2; POOL-1 of each is settled, 1.25 kWh, 0.15.
    const rows = round((await db.query<Record<string, unknown>>(shares, [group, ...year])).rows);
    const share = (participantId: string, activations: number) => ({ month: '2026-06-01', participant_id: participantId, direction: 'down',
      currency: 'ZZZ', offers: 1, activations, devices: 1, settled: 1, requested_kwh: 1.25, adjusted_kwh: 1.25, realisation: 1,
      realisation_at_ramp: 1, remuneration: 0.15 });
    expect(rows).toEqual([share(houses[0], 3), share(houses[1], 2)].sort((a, b) => a.participant_id.localeCompare(b.participant_id)));
    // The households of a month sum to the month of the group.
    const month = round((await db.query<Record<string, unknown>>(
      `select activations, settled, adjusted_kwh, remuneration from flexibility.offers_monthly($1, $2, $3)`, [group, ...year])).rows)[0];
    const sum = (k: string) => Number(rows.reduce((n, r) => n + (r[k] as number), 0).toFixed(6));
    expect({ activations: sum('activations'), settled: sum('settled'), adjusted_kwh: sum('adjusted_kwh'), remuneration: sum('remuneration') })
      .toEqual(month);
    // Over its one offer, each household's month is its share of the offer.
    const ofOffer = round((await db.query<Record<string, unknown>>(
      `select participant_id, activations, adjusted_kwh, remuneration from flexibility.offer_shares($1) order by participant_id`, [pooled])).rows);
    expect(rows.map((r) => ({ participant_id: r.participant_id, activations: r.activations, adjusted_kwh: r.adjusted_kwh, remuneration: r.remuneration })))
      .toEqual(ofOffer);
    // An activation counts in the month it starts: none before June, none for a household that offers nothing.
    expect((await db.query(shares, [group, '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z'])).rows).toEqual([]);
    expect((await db.query(shares, [houses[0], ...year])).rows).toEqual([]);
    // The organisation that offers reads them; the party its offers are made to reads no household.
    expect(round(await asOwner<Record<string, unknown>>(shares, [group, ...year]))).toEqual(rows);
    const withKey = await groupKey('{flexibility.read}');
    expect(await refusal(() => withKey(shares, [group, ...year]))).toBe('participant_not_found');
    // Refused by name.
    expect(await refusal(() => db.query(shares, [group, year[1], year[0]]))).toBe('period_invalid');
    expect(await refusal(() => db.query(`select * from flexibility.offers_monthly_shares($1, $2, $3, 'day_matching')`, [group, ...year])))
      .toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(shares, [gen(), ...year]))).toBe('participant_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(shares, [group, ...year])))).toBe('participant_not_found');
  });

  it('splits one order on the offer over the devices that take part, pro rata to what each can give', async () => {
    // A second offer of the group, 15 kW downwards: the supplier lets House 1
    // give 2 kW of its battery, House 2 the 3 kW its battery declares. The
    // orders below are asked from 06:00 to 06:30, before anything else, each
    // dismissed before the next: a battery is never asked more at once than
    // it can give.
    const ordered = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 15, 120) returning id`, [group, at(0), at(120)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id, max_kw) values ($1, $2, 2), ($1, $3, null)`,
      [ordered, batteries[0], batteries[1]]);
    const order = (kw: number, ref: string, from = at(0), to = at(30)) => db.query<{ device_id: string; requested_kw: string }>(
      `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', $5)`,
      [ordered, from, to, kw, ref]);
    const split = async (kw: number, ref: string) =>
      Object.fromEntries((await order(kw, ref)).rows.map((r) => [r.device_id, Number(r.requested_kw)]));
    const kept = async (ref: string) => (await db.query<{ offer_id: string; command_id: string | null }>(
      `select offer_id, command_id from flexibility.activations where external_ref = $1`, [ref])).rows;
    const dismiss = async (ref: string) => {
      for (const a of await kept(ref)) await db.query(`update actions.actions set status = 'dismissed' where id = $1`, [a.command_id]);
    };

    expect(await refusal(() => order(4, 'ORDER-0'))).toBe('offer_not_accepted');
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [ordered]);

    // 4 kW of 5: 4 x 3/5 = 2.4 of House 2, 4 x 2/5 = 1.6 of House 1, each an activation carried out as a command.
    expect(await split(4, 'ORDER-1')).toEqual({ [batteries[1]]: 2.4, [batteries[0]]: 1.6 });
    const first = await kept('ORDER-1');
    expect(first).toHaveLength(2);
    expect(first.every((a) => a.offer_id === ordered && a.command_id !== null)).toBe(true);
    // While it holds, the batteries can still give 0.4 and 0.6 kW: 1.5 kW more is refused.
    expect(await refusal(() => order(1.5, 'ORDER-X'))).toBe('activation_power_invalid');
    expect(await split(1, 'ORDER-1B')).toEqual({ [batteries[1]]: 0.6, [batteries[0]]: 0.4 });
    await dismiss('ORDER-1');
    await dismiss('ORDER-1B');
    expect(await refusal(() => order(5.5, 'ORDER-X'))).toBe('activation_power_invalid');
    expect(await refusal(() => order(0, 'ORDER-X'))).toBe('activation_power_invalid');
    expect(await refusal(() => order(4, 'ORDER-X', at(45), at(15)))).toBe('activation_period_invalid');
    expect(await refusal(() => order(2, 'ORDER-X', at(90), at(150)))).toBe('activation_outside_offer');

    // A battery that needs more notice than the order gives is left out: House 2 asks an hour, the order runs at once.
    await db.query('begin');
    await db.query(`update flexibility.devices set notice = '1 hour' where id = $1`, [batteries[1]]);
    expect(await split(2, 'ORDER-N')).toEqual({ [batteries[0]]: 2 });
    expect(await refusal(() => order(1, 'ORDER-X'))).toBe('activation_power_invalid');
    await db.query('rollback');

    // The street of House 2 joins on 2 June: only House 1 takes part, 2 kW at most.
    await db.query(`update participants set join_date = '2026-06-02' where id = $1`, [street]);
    expect(await refusal(() => order(3, 'ORDER-X'))).toBe('activation_power_invalid');
    expect(await split(2, 'ORDER-2')).toEqual({ [batteries[0]]: 2 });
    await dismiss('ORDER-2');
    await db.query(`update participants set join_date = null where id = $1`, [street]);

    // The battery of House 2 moves by steps of 1 kW: it is served first, 2.4 rounded down
    // to 2, and House 1 takes the rest; a rest the steps cannot hold refuses the whole order.
    await db.query(`update flexibility.devices set min_step_kw = 1 where id = $1`, [batteries[1]]);
    expect(await split(4, 'ORDER-3')).toEqual({ [batteries[1]]: 2, [batteries[0]]: 2 });
    await dismiss('ORDER-3');
    expect(await refusal(() => order(4.5, 'ORDER-4'))).toBe('activation_step_invalid');
    expect(await kept('ORDER-4')).toHaveLength(0);
    await db.query(`update flexibility.devices set min_step_kw = null where id = $1`, [batteries[1]]);

    // A battery that declares nothing, of which the offer says nothing: the order cannot be split.
    await db.query(`update flexibility.devices set power_down_kw = null where id = $1`, [batteries[1]]);
    expect(await refusal(() => order(1, 'ORDER-X'))).toBe('offer_capacity_undecided');
    await db.query(`update flexibility.devices set power_down_kw = 3 where id = $1`, [batteries[1]]);

    expect(await kept('ORDER-X')).toHaveLength(0);
    expect(await refusal(() => db.query(`select * from flexibility.activate_offer($1, $2, $3, 1)`, [gen(), at(15), at(45)])))
      .toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.activate_offer($1, $2, $3, 1)`,
      [ordered, at(15), at(45)])))).toBe('offer_not_found');
  });

  it('forecasts, quarter hour by quarter hour, what the devices that take part can still give', async () => {
    // A third offer of the group, 5 kW downwards from 06:00 to 08:00: the
    // supplier lets House 1 give 2 kW of its battery, House 2 the 3 kW its
    // battery declares. The orders under the second offer were dismissed and
    // hold nothing.
    const planned = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 5, 120) returning id`, [group, at(0), at(120)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id, max_kw) values ($1, $2, 2), ($1, $3, null)`,
      [planned, batteries[0], batteries[1]]);
    const forecast = async (step = '15 minutes') => (await db.query<Record<string, unknown>>(
      `select bucket, devices, capacity_kw, asked_kw, available_kw, available_kwh, cumulative_kwh
         from flexibility.offer_forecast($1, $2::interval)`, [planned, step])).rows
      .map((r) => [(r.bucket as Date).toISOString().slice(11, 16), r.devices,
        ...['capacity_kw', 'asked_kw', 'available_kw', 'available_kwh', 'cumulative_kwh']
          .map((k) => (r[k] === null ? null : Number(Number(r[k]).toFixed(6))))]);
    // Every activation so far, by battery and quarter hour (kW asked, downwards):
    //   06:30-07:00 POOL-1 2.5 + 2.5; 07:00-07:30 POOL-2 2.5 + 2.5; 07:30-07:45 POOL-3 2 of House 1.
    // House 1 can give 2 kW under this offer, House 2 3 kW; what another offer asked beyond
    // leaves nothing, never less: from 06:30 POOL-1 asks 2.5 kW of each, House 1 has nothing
    // left, House 2 0.5 kW.
    expect(await forecast()).toEqual([
      ['06:00', 2, 5, 0, 5, 1.25, 1.25],
      ['06:15', 2, 5, 0, 5, 1.25, 2.5],
      ['06:30', 2, 5, 5, 0.5, 0.125, 2.625],
      ['06:45', 2, 5, 5, 0.5, 0.125, 2.75],
      ['07:00', 2, 5, 5, 0.5, 0.125, 2.875],
      ['07:15', 2, 5, 5, 0.5, 0.125, 3],
      ['07:30', 2, 5, 2, 3, 0.75, 3.75],
      ['07:45', 2, 5, 0, 5, 1.25, 5],
    ]);
    // An hour reads the mean of what is asked over it: from 06:00, each house is asked
    // 2.5 / 2 = 1.25 kW, 0.75 + 1.75 left; from 07:00, House 1 2.5 / 2 + 2 / 4 = 1.75 kW
    // and House 2 1.25 kW: 0.25 + 1.75 left.
    expect(await forecast('1 hour')).toEqual([
      ['06:00', 2, 5, 2.5, 2.5, 2.5, 2.5],
      ['07:00', 2, 5, 3, 2, 2, 4.5],
    ]);
    // House 1 leaves on 31 May: only House 2 takes part, its 3 kW, and only what is asked of it counts.
    await db.query(`update participants set leave_date = '2026-05-31' where id = $1`, [houses[0]]);
    expect((await forecast()).slice(-2)).toEqual([
      ['07:30', 1, 3, 0, 3, 0.75, 2.75],
      ['07:45', 1, 3, 0, 3, 0.75, 3.5],
    ]);
    await db.query(`update participants set leave_date = null where id = $1`, [houses[0]]);
    // A command dismissed holds nothing: POOL-3 dismissed frees 07:30.
    const pool3 = (await one<{ command_id: string }>(db, `select command_id from flexibility.activations where external_ref = 'POOL-3'`)).command_id;
    await db.query(`update actions.actions set status = 'dismissed' where id = $1`, [pool3]);
    expect((await forecast())[6]).toEqual(['07:30', 2, 5, 0, 5, 1.25, 4.25]);
    // A battery that declares nothing, of which the offer says nothing: undecided, and the cumulated energy with it.
    await db.query(`update flexibility.devices set power_down_kw = null where id = $1`, [batteries[1]]);
    expect((await forecast()).slice(0, 2)).toEqual([
      ['06:00', 2, null, 0, null, null, null],
      ['06:15', 2, null, 0, null, null, null],
    ]);
    await db.query(`update flexibility.devices set power_down_kw = 3 where id = $1`, [batteries[1]]);
    expect(await refusal(() => forecast('7 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => forecast('1 day'))).toBe('step_unsupported');
    expect(await refusal(() => db.query(`select * from flexibility.offer_forecast($1)`, [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query(`select * from flexibility.offer_forecast($1)`, [planned]))))
      .toBe('offer_not_found');
  });

  it('is read by the organisation of the group and by nobody else', async () => {
    const mine = await asUser(db, USER_A, () => db.query(`select offer_id from flexibility.offer_devices where offer_id = $1`, [pooled]));
    expect(mine.rows).toHaveLength(2);
    expect((await asUser(db, USER_B, () => db.query(`select id from flexibility.offers where id = $1`, [pooled]))).rows).toHaveLength(0);
  });

  it('is read by the party it is made to with a key that reads offers, never a household', async () => {
    // The supplier issues a key that holds flexibility.read alone, delegated to
    // the group that offers: the access of its balance responsible party.
    const withKey = await groupKey('{flexibility.read}');

    // The offers of the group, and no other offer of the organisation.
    const offers = await withKey<{ id: string; participant_id: string }>('select id, participant_id from flexibility.offers');
    expect(offers.map((o) => o.id)).toContain(pooled);
    expect(new Set(offers.map((o) => o.participant_id))).toEqual(new Set([group]));
    // The figures of the pool, the same as the organisation that offers reads.
    for (const sql of [
      'select * from flexibility.offer_capacity($1)',
      'select * from flexibility.offer_capacity_by_type($1)',
      'select * from flexibility.offer_intervals_by_type($1)',
      'select * from flexibility.offer_forecast($1)',
      'select * from flexibility.offer_delivery($1)',
    ]) {
      const read = await withKey(sql, [pooled]);
      expect(read.length).toBeGreaterThan(0);
      expect(read).toEqual(await asOwner(sql, [pooled]));
    }
    // Nothing of a household: no participant, device, series or activation, no share.
    for (const table of ['participants', 'devices', 'series', 'flexibility.devices', 'flexibility.offer_devices', 'flexibility.activations', 'flexibility.settlements']) {
      expect(await withKey(`select 1 from ${table}`)).toEqual([]);
    }
    expect((await asOwner('select * from flexibility.offer_shares($1)', [pooled])).length).toBeGreaterThan(0);
    expect(await withKey('select * from flexibility.offer_shares($1)', [pooled])).toEqual([]);
    // It reads only: no order, no offer.
    const activations = async () => (await one<{ n: number }>(db, 'select count(*)::int n from flexibility.activations')).n;
    const before = await activations();
    expect(await refusal(() => withKey(
      `select * from flexibility.activate_offer($1, $2, $3, 1, null, 'balance_responsible', 'BRP-1')`, [pooled, at(15), at(45)])))
      .toBe('not_allowed');
    expect(await activations()).toBe(before);
    expect(await refusal(() => withKey(`update flexibility.offers set status = 'withdrawn' where id = $1`, [pooled])))
      .toMatch(/read-only/);
    // An offer of the organisation outside the group stays out of its reach.
    const apart = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw)
       select participant_id, 'zz_reserve_down', 'down', $2, $3, 3 from flexibility.devices f join devices d using (id) where f.id = $1
       returning id`, [pv, at(0), at(120)])).id;
    expect(await refusal(() => withKey('select * from flexibility.offer_capacity($1)', [apart]))).toBe('offer_not_found');
    expect(await refusal(() => withKey('select * from flexibility.offer_capacity_by_type($1)', [apart]))).toBe('offer_not_found');
    expect(await refusal(() => withKey('select * from flexibility.offer_intervals_by_type($1)', [apart]))).toBe('offer_not_found');
    expect(await refusal(() => withKey('select * from flexibility.offer_forecast($1)', [apart]))).toBe('offer_not_found');
    expect(await refusal(() => withKey('select * from flexibility.offer_delivery($1)', [apart]))).toBe('offer_not_found');
    await db.query('delete from flexibility.offers where id = $1', [apart]);
  });

  it('takes an order from the party it is made to with a key that orders, each share a command the organisation validates', async () => {
    // An offer of the group accepted for 5 kW downwards; the key of its balance
    // responsible party holds flexibility.read and flexibility.order.
    const asked = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 5, 120) returning id`, [group, at(0), at(120)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [asked, batteries[0], batteries[1]]);
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [asked]);
    const withKey = await groupKey('{flexibility.read,flexibility.order}');

    // 3 kW of 6: 1.5 kW of each battery, split as for whoever writes the devices.
    const split = await withKey<{ requested_kw: string }>(
      `select requested_kw from flexibility.activate_offer($1, $2, $3, 3, null, 'balance_responsible', 'BRP-ORDER-1')`, [asked, at(105), at(120)]);
    expect(split.map((r) => Number(r.requested_kw))).toEqual([1.5, 1.5]);
    // Kept as two activations, each carried out as a command that is only proposed.
    const kept = await asOwner<{ command_id: string; status: string }>(
      `select a.command_id, c.status from flexibility.activations a join actions.actions c on c.id = a.command_id
        where a.offer_id = $1 and a.external_ref = 'BRP-ORDER-1'`, [asked]);
    expect(kept.map((c) => c.status)).toEqual(['proposed', 'proposed']);
    const command = kept[0]!.command_id;

    // The key still reads no household, and validates nothing.
    for (const table of ['participants', 'devices', 'flexibility.activations', 'actions.actions']) {
      expect(await withKey(`select 1 from ${table}`)).toEqual([]);
    }
    expect(await refusal(() => withKey(`select actions.decide($1, 'validated')`, [command]))).not.toBe('accepted');
    expect((await asOwner<{ status: string }>('select status from actions.actions where id = $1', [command]))[0]!.status).toBe('proposed');
    // Nor does it ask one device, or change an offer.
    expect(await refusal(() => withKey(
      `select flexibility.activate($1, 'down', $2, $3, 1, null, 'balance_responsible', 'BRP-ORDER-2', 'person', $4)`,
      [batteries[0], at(105), at(120), asked]))).not.toBe('accepted');
    expect(await withKey(`update flexibility.offers set volume_kw = 6 where id = $1 returning id`, [asked])).toEqual([]);
    expect(await asOwner(`select 1 from flexibility.activations where external_ref = 'BRP-ORDER-2'`)).toEqual([]);

    // It reads where its order stands, one row of the pool, never a household:
    // the power asked, the devices it was split over, the status of their commands.
    const orders = async (read: typeof withKey) =>
      (await read<Record<string, unknown>>('select * from flexibility.offer_orders($1)', [asked]))
        .map((o) => ({ ...o, requested_kw: Number(o.requested_kw), start_at: (o.start_at as Date).toISOString() }));
    expect(await orders(withKey)).toEqual([{
      offer_id: asked, external_ref: 'BRP-ORDER-1', requested_role: 'balance_responsible', start_at: at(105),
      end_at: expect.any(Date), requested_kw: 3, devices: 2,
      proposed: 2, validated: 0, launched: 0, done: 0, failed: 0, dismissed: 0,
    }]);
    // The organisation validates one share and dismisses the other: the key reads it.
    const commands = (await asOwner<{ command_id: string }>(
      `select command_id from flexibility.activations where offer_id = $1 order by device_id`, [asked])).map((c) => c.command_id);
    await asUser(db, USER_A, () => db.query(`select actions.move($1, 'validated')`, [commands[0]]));
    await asUser(db, USER_A, () => db.query(`select actions.move($1, 'dismissed')`, [commands[1]]));
    const [standing] = await orders(withKey);
    expect(standing).toMatchObject({ proposed: 0, validated: 1, dismissed: 1 });
    expect(await orders(withKey)).toEqual(await orders(asOwner));
    expect(Object.keys(standing!)).not.toContain('device_id');
    // An offer the key cannot read is refused by name.
    expect(await refusal(() => db.query('select * from flexibility.offer_orders($1)', [gen()]))).toBe('offer_not_found');
    expect(await refusal(() => asUser(db, USER_B, () => db.query('select * from flexibility.offer_orders($1)', [asked]))))
      .toBe('offer_not_found');

    // A member who reads and does not write the devices reads the offer and may not order on it.
    const org = (await one<{ id: string }>(db, `select organisation_id id from participants where id = $1`, [group])).id;
    await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_B]);
    await db.query(`insert into organisation_members (organisation_id, user_id, role) values ($1, $2, 'viewer')`, [org, USER_B]);
    expect(await refusal(() => asUser(db, USER_B, () => db.query(
      `select * from flexibility.activate_offer($1, $2, $3, 1)`, [asked, at(105), at(120)])))).toBe('not_allowed');
    await db.query(`delete from organisation_members where organisation_id = $1 and user_id = $2`, [org, USER_B]);
  });

  it('dismisses the commands still waiting of a household that leaves, its history kept', async () => {
    // An offer of the group in three days, 5 kW downwards from 18:00 to 19:00;
    // two orders on it, 18:00 to 18:30 and 18:30 to 19:00, 2 kW of each battery.
    const now = new Date();
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 3));
    const date = (offset: number) => new Date(day.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const hour = (h: number) => new Date(day.getTime() + h * 3_600_000).toISOString();
    const later = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 5, 120, 'accepted') returning id`, [group, hour(18), hour(19)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [later, batteries[0], batteries[1]]);
    for (const [ref, from, to] of [['LEAVE-1', hour(18), hour(18.5)], ['LEAVE-2', hour(18.5), hour(19)]] as const) {
      await db.query(`select * from flexibility.activate_offer($1, $2, $3, 4, null, 'balance_responsible', $4)`, [later, from, to, ref]);
    }
    const commands = async (battery: string) => (await db.query<{ ref: string; status: string; notes: string | null }>(
      `select a.external_ref ref, c.status, c.notes from flexibility.activations a join actions.actions c on c.id = a.command_id
        where a.offer_id = $1 and a.device_id = $2 order by a.start_at`, [later, battery])).rows;
    // The organisation validates the first share of House 1; the second waits, proposed.
    const first = (await commands(batteries[0]))[0]!;
    const firstId = (await one<{ command_id: string }>(db,
      `select command_id from flexibility.activations where offer_id = $1 and device_id = $2 and external_ref = $3`,
      [later, batteries[0], first.ref])).command_id;
    await asUser(db, USER_A, () => db.query(`select actions.move($1, 'validated')`, [firstId]));
    // What House 1 was asked before today is its history, whatever its status.
    const history = async () => (await db.query<{ id: string; status: string }>(
      `select c.id, c.status from flexibility.activations a join actions.actions c on c.id = a.command_id
        where a.device_id = $1 and a.end_at < now() order by c.id`, [batteries[0]])).rows;
    const before = await history();
    expect(before.length).toBeGreaterThan(0);

    // Leaving on the day of the orders still takes part that day: nothing moves.
    await db.query(`update participants set leave_date = $2 where id = $1`, [houses[0], date(0)]);
    expect((await commands(batteries[0])).map((c) => c.status)).toEqual(['validated', 'proposed']);
    // Leaving the day before: House 1 is back to its own control, both its commands dismissed and saying why.
    await db.query(`update participants set leave_date = $2 where id = $1`, [houses[0], date(-1)]);
    const left = await commands(batteries[0]);
    expect(left.map((c) => c.status)).toEqual(['dismissed', 'dismissed']);
    expect(left.every((c) => c.notes?.includes('House 1 no longer takes part'))).toBe(true);
    // House 2 still takes part; the history of House 1 is untouched.
    expect((await commands(batteries[1])).map((c) => c.status)).toEqual(['proposed', 'proposed']);
    expect(await history()).toEqual(before);
    // The party the offer is made to reads it on its orders, never a household.
    const orders = await db.query<{ external_ref: string; proposed: number; validated: number; dismissed: number }>(
      'select external_ref, proposed, validated, dismissed from flexibility.offer_orders($1)', [later]);
    expect(orders.rows).toEqual([
      { external_ref: 'LEAVE-1', proposed: 1, validated: 0, dismissed: 1 },
      { external_ref: 'LEAVE-2', proposed: 1, validated: 0, dismissed: 1 },
    ]);
    // Coming back does not ask again: a dismissed command stays dismissed.
    await db.query(`update participants set leave_date = null where id = $1`, [houses[0]]);
    expect((await commands(batteries[0])).map((c) => c.status)).toEqual(['dismissed', 'dismissed']);

    // A group that joins after the orders takes the households it holds with it: House 2, through its street.
    await db.query(`update participants set join_date = $2 where id = $1`, [street, date(1)]);
    expect((await commands(batteries[1])).map((c) => c.status)).toEqual(['dismissed', 'dismissed']);
    await db.query(`update participants set join_date = null where id = $1`, [street]);
  });

  it('no longer counts nor asks a device that is taken out, its history kept', async () => {
    // House 1 adds a battery; an offer of the group in five days pools it with that of House 2, 3 kW each.
    const now = new Date();
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 5));
    const date = (offset: number) => new Date(day.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const hour = (h: number) => new Date(day.getTime() + h * 3_600_000).toISOString();
    const battery = await device(houses[0], 'Battery to replace');
    const offer = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 6, 120, 'accepted') returning id`, [group, hour(18), hour(19)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [offer, battery, batteries[1]]);
    const capacity = async () => {
      const r = await one<{ devices: number; kw: number }>(db, 'select devices, capacity_kw::float8 kw from flexibility.offer_capacity($1)', [offer]);
      return [r.devices, r.kw];
    };
    const forecast = async () => (await db.query<{ devices: number; kw: number }>(
      `select devices, capacity_kw::float8 kw from flexibility.offer_forecast($1, '30 minutes') order by bucket`, [offer])).rows.map((r) => [r.devices, r.kw]);
    const commands = async (id: string) => (await db.query<{ status: string; notes: string | null }>(
      `select c.status, c.notes from flexibility.activations a join actions.actions c on c.id = a.command_id where a.device_id = $1 order by a.start_at`, [id])).rows;
    expect(await capacity()).toEqual([2, 6]);
    expect(await forecast()).toEqual([[2, 6], [2, 6]]);
    await db.query(`select * from flexibility.activate_offer($1, $2, $3, 4, null, 'balance_responsible', 'GONE-1')`, [offer, hour(18), hour(18.5)]);
    // Asked outside an offer too, the day before.
    await db.query(`select flexibility.activate($1, 'down', $2, $3, 1)`, [battery, hour(-6), hour(-5)]);
    expect((await commands(battery)).map((c) => c.status)).toEqual(['proposed', 'proposed']);

    // Its removal is planned for the day after the window: it is there until then.
    await db.query(`update devices set status = 'removed', removal_date = $2 where id = $1`, [battery, date(1)]);
    expect(await forecast()).toEqual([[2, 6], [2, 6]]);
    expect((await commands(battery)).map((c) => c.status)).toEqual(['proposed', 'proposed']);
    // Taken out on the day of the window: what it was asked for that day is dismissed, not what comes before.
    await db.query(`update devices set removal_date = $2 where id = $1`, [battery, date(0)]);
    const after = await commands(battery);
    expect(after.map((c) => c.status)).toEqual(['proposed', 'dismissed']);
    expect(after[1]!.notes).toContain(`Battery to replace is taken out on ${date(0)}`);
    expect(await capacity()).toEqual([2, 6]);
    expect(await forecast()).toEqual([[1, 3], [1, 3]]);
    expect((await commands(batteries[1])).at(-1)!.status).toBe('proposed');

    // Taken out today: gone from the capacity of now, from every order, and asked of nobody.
    await db.query(`update devices set removal_date = day_at('device', id, now()) where id = $1`, [battery]);
    expect((await commands(battery)).map((c) => c.status)).toEqual(['dismissed', 'dismissed']);
    expect(await capacity()).toEqual([1, 3]);
    const split = await db.query<{ device_id: string }>(
      `select device_id from flexibility.activate_offer($1, $2, $3, 3, null, 'balance_responsible', 'GONE-2')`, [offer, hour(18.5), hour(19)]);
    expect(split.rows.map((r) => r.device_id)).toEqual([batteries[1]]);
    expect(await refusal(() => db.query(`select flexibility.activate($1, 'down', $2, $3, 1, null, null, null, 'person', $4)`, [battery, hour(18.5), hour(19), offer])))
      .toBe('activation_outside_participation');
    expect(await refusal(() => db.query(`select flexibility.activate($1, 'down', $2, $3, 1)`, [battery, hour(18.5), hour(19)]))).toBe('device_retired');
  });

  it('counts now only the households that take part now', async () => {
    const capacity = async () => (await one<{ devices: number; kw: number }>(db, 'select devices, capacity_kw::float8 kw from flexibility.offer_capacity($1)', [pooled]));
    expect(await capacity()).toEqual({ devices: 2, kw: 6 });
    await db.query(`update participants set leave_date = '2026-05-31' where id = $1`, [houses[0]]);
    expect(await capacity()).toEqual({ devices: 1, kw: 3 });
    await db.query(`update participants set leave_date = null where id = $1`, [houses[0]]);
  });

  it('is no longer asked of a household that moves to another group, its history kept', async () => {
    // An offer of the group in four days, 5 kW downwards from 18:00 to 19:00;
    // one order on it, 2 kW of each battery.
    const now = new Date();
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 4));
    const hour = (h: number) => new Date(day.getTime() + h * 3_600_000).toISOString();
    const { organisation_id: org, project_id: project } = await one<{ organisation_id: string; project_id: string }>(db,
      `select organisation_id, project_id from participants where id = $1`, [group]);
    const other = (await one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, name) values ($1, $2, 'Another virtual battery') returning id`, [org, project])).id;
    const later = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 5, 120, 'accepted') returning id`, [group, hour(18), hour(19)])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [later, batteries[0], batteries[1]]);
    await db.query(`select * from flexibility.activate_offer($1, $2, $3, 4, null, 'balance_responsible', 'MOVE-1')`, [later, hour(18), hour(18.5)]);
    const commands = async (battery: string) => (await db.query<{ status: string; notes: string | null }>(
      `select c.status, c.notes from flexibility.activations a join actions.actions c on c.id = a.command_id
        where a.offer_id = $1 and a.device_id = $2 order by a.start_at`, [later, battery])).rows;
    const gaps = () => db.query<{ name: string; held: boolean }>(
      `select name, held from flexibility.participation_gaps($1, $2, $3, $4)`, [batteries[1], group, hour(18), hour(19)]);
    // What House 2 was asked before today is its history, whatever its status.
    const history = async () => (await db.query<{ id: string; status: string }>(
      `select c.id, c.status from flexibility.activations a join actions.actions c on c.id = a.command_id
        where a.device_id = $1 and a.end_at < now() order by c.id`, [batteries[1]])).rows;
    const before = await history();
    expect(before.length).toBeGreaterThan(0);

    // A move inside the group changes nothing: House 2 leaves its street for the group itself.
    await db.query(`update participants set parent_id = $2 where id = $1`, [houses[1], group]);
    expect((await commands(batteries[1])).map((c) => c.status)).toEqual(['proposed']);
    expect((await gaps()).rows).toEqual([]);

    // House 2 moves to another group: its command still waiting is dismissed and says why.
    await db.query(`update participants set parent_id = $2 where id = $1`, [houses[1], other]);
    const moved = await commands(batteries[1]);
    expect(moved.map((c) => c.status)).toEqual(['dismissed']);
    expect(moved[0]!.notes).toContain('House 2 no longer takes part');
    expect((await commands(batteries[0])).map((c) => c.status)).toEqual(['proposed']);
    expect(await history()).toEqual(before);
    expect((await gaps()).rows).toEqual([{ name: 'House 2', held: false }]);

    // A new order is split over the battery the group still holds; House 2 is refused by name.
    const split = await db.query<{ device_id: string; requested_kw: string }>(
      `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, 3, null, 'balance_responsible', 'MOVE-2')`,
      [later, hour(18.5), hour(19)]);
    expect(split.rows.map((r) => [r.device_id, Number(r.requested_kw)])).toEqual([[batteries[0], 3]]);
    expect(await refusal(() => db.query(`select * from flexibility.activate_offer($1, $2, $3, 4)`, [later, hour(18.5), hour(19)])))
      .toBe('activation_power_invalid');
    expect(await refusal(() => db.query(
      `select flexibility.activate($1, 'down', $2, $3, 1, null, null, null, 'person', $4)`, [batteries[1], hour(18.5), hour(19), later])))
      .toBe('activation_outside_participation');
    // Its forecast counts the one battery it still holds.
    const forecast = await db.query<{ devices: number }>(`select devices from flexibility.offer_forecast($1)`, [later]);
    expect(forecast.rows.length).toBeGreaterThan(0);
    expect(forecast.rows.every((r) => Number(r.devices) === 1)).toBe(true);

    // Coming back does not ask again: a dismissed command stays dismissed.
    await db.query(`update participants set parent_id = $2 where id = $1`, [houses[1], street]);
    expect((await commands(batteries[1])).map((c) => c.status)).toEqual(['dismissed']);
    expect((await gaps()).rows).toEqual([]);
  });

  it('is never asked more at once than the volume it offers', async () => {
    // An offer of the group on 5 June, 4 kW downwards from 10:00 to 12:00; its
    // two batteries can give 3 kW each, 6 kW together, more than it offers.
    const t = (h: number) => new Date(Date.UTC(2026, 5, 5) + h * 3_600_000).toISOString();
    const capped = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 4, 120, 'accepted') returning id`, [group, t(10), t(12)])).id;
    await pool(capped, batteries[0]);
    await pool(capped, batteries[1]);
    const order = (kw: number, ref: string, from: number, to: number) => db.query(
      `select * from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', $5)`, [capped, t(from), t(to), kw, ref]);
    const asked = async (from: number, to: number) => Number((await one<{ kw: string }>(db,
      `select flexibility.offer_asked_kw($1, $2, $3) kw`, [capped, t(from), t(to)])).kw);
    const kept = async (ref: string) => (await db.query(`select 1 from flexibility.activations where external_ref = $1`, [ref])).rows.length;

    // More than the volume in one order: refused, nothing kept, though the batteries could give it.
    expect(await refusal(() => order(5, 'CAP-X', 10, 11))).toBe('offer_volume_exceeded');
    expect(await kept('CAP-X')).toBe(0);

    // 3 kW from 10:00 to 11:00; from 10:30, 2 kW more would make 5: refused; 1 kW makes 4.
    await order(3, 'CAP-1', 10, 11);
    expect(await refusal(() => order(2, 'CAP-X', 10.5, 11.5))).toBe('offer_volume_exceeded');
    await order(1, 'CAP-2', 10.5, 11.5);
    // At 11:00 the first order has ended: 3 kW more make 4 again.
    await order(3, 'CAP-3', 11, 12);
    expect(await asked(10, 12)).toBe(4);
    expect(await asked(10, 10.5)).toBe(3);
    expect(await asked(11.5, 12)).toBe(3);

    // One device asked under the offer, or an activation asking more, is held to it as well.
    expect(await refusal(() => db.query(
      `select flexibility.activate($1, 'down', $2, $3, 0.5, null, null, 'CAP-X', 'person', $4)`,
      [batteries[0], t(11.25), t(11.5), capped]))).toBe('offer_volume_exceeded');
    expect(await refusal(() => db.query(
      `update flexibility.activations set requested_kw = requested_kw + 0.5 where external_ref = 'CAP-2'`))).toBe('offer_volume_exceeded');
    expect(await kept('CAP-X')).toBe(0);

    // A command dismissed frees what it held: the party the offer is made to asks anew.
    const first = (await db.query<{ command_id: string }>(
      `select command_id from flexibility.activations where external_ref = 'CAP-1'`)).rows.map((r) => r.command_id);
    for (const command of first) await db.query(`select actions.move($1, 'dismissed')`, [command]);
    expect(await asked(10, 10.5)).toBe(0);
    await order(3, 'CAP-4', 10, 10.5);
    expect(await asked(10, 12)).toBe(4);
  });

  it('gives no more than its household allows, which the household says on its device', async () => {
    // An offer of the group on 6 June, 6 kW downwards from 10:00 to 12:00;
    // the two batteries declare 3 kW each. The account of House 1 allows its
    // battery 1 kW from 11:00, with the consent it already gives.
    const t = (h: number) => new Date(Date.UTC(2026, 5, 6) + h * 3_600_000).toISOString();
    const HOUSE_1 = '00000000-0000-4000-8000-0000000000d1';
    const HOUSE_2 = '00000000-0000-4000-8000-0000000000d2';
    await db.query(`insert into auth.users (id, email) values ($1, 'house1@example.org'), ($2, 'house2@example.org') on conflict do nothing`,
      [HOUSE_1, HOUSE_2]);
    await db.query('update participants set user_id = $2 where id = $1', [houses[0], HOUSE_1]);
    await db.query('update participants set user_id = $2 where id = $1', [houses[1], HOUSE_2]);
    const allows = (user: string, battery: string, kw: number, from: number, to: number | null = null) =>
      asUser(db, user, async () => (await db.query(
        `insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source)
         values ('device', $1, 'flexibility_household_down_kw', $2, $3, $4, 'the household, in its app') returning id`,
        [battery, JSON.stringify(kw), t(from), to === null ? null : t(to)])).rows);

    const limited = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
       values ($1, 'zz_reserve_down', 'down', $2, $3, 6, 120, 'accepted') returning id`, [group, t(10), t(12)])).id;
    await pool(limited, batteries[0]);
    await pool(limited, batteries[1]);

    // The household writes it on its own device, and on no other.
    expect(await allows(HOUSE_1, batteries[0], 1, 11)).toHaveLength(1);
    expect(await refusal(() => allows(HOUSE_2, batteries[0], 0, 10))).not.toBe('accepted');
    expect(await refusal(() => allows(HOUSE_1, batteries[0], -1, 10))).toBe('invalid_value');

    // What the offer may ask of each device: the lesser of the three layers, over the period.
    const kw = async (device: string, from: number, to: number | null = null) => (await one<{ kw: string | null }>(db,
      `select flexibility.offer_device_kw($1, $2, $3, $4) kw`, [limited, device, t(from), to === null ? null : t(to)])).kw;
    expect(Number(await kw(batteries[0], 10, 11))).toBe(3);
    expect(Number(await kw(batteries[0], 10, 12))).toBe(1);
    expect(Number(await kw(batteries[0], 11))).toBe(1);
    expect(Number(await kw(batteries[1], 10, 12))).toBe(3);
    expect((await one<{ kw: string | null }>(db, `select flexibility.household_kw($1, 'down', $2, $3) kw`,
      [batteries[1], t(10), t(12)])).kw).toBeNull();

    // The forecast and the capacity read it: 6 kW from 10:00, 4 kW from 11:00, 4 kW now.
    const forecast = await db.query<{ capacity_kw: string }>(
      `select capacity_kw from flexibility.offer_forecast($1, '1 hour')`, [limited]);
    expect(forecast.rows.map((r) => Number(r.capacity_kw))).toEqual([6, 4]);
    expect(Number((await one<{ capacity_kw: string }>(db,
      `select capacity_kw from flexibility.offer_capacity($1)`, [limited])).capacity_kw)).toBe(4);

    // An order is split within it: 5 kW cannot be given from 11:00, 4 kW are 1 and 3.
    const order = (kwAsked: number, ref: string, from: number, to: number) => db.query<{ device_id: string; requested_kw: string }>(
      `select * from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', $5)`, [limited, t(from), t(to), kwAsked, ref]);
    expect(await refusal(() => order(5, 'HH-X', 11, 12))).toBe('activation_power_invalid');
    const split = await order(4, 'HH-1', 11, 12);
    expect(Object.fromEntries(split.rows.map((r) => [r.device_id, Number(r.requested_kw)])))
      .toEqual({ [batteries[0]]: 1, [batteries[1]]: 3 });

    // Any activation of the device, under an offer or not, is held to it.
    expect(await refusal(() => db.query(
      `select flexibility.activate($1, 'down', $2, $3, 1.5, null, null, 'HH-X')`, [batteries[0], t(11), t(11.5)]))).toBe('household_limit_exceeded');
    expect(await refusal(() => db.query(
      `update flexibility.activations set requested_kw = 2 where external_ref = 'HH-1' and device_id = $1`, [batteries[0]])))
      .toBe('household_limit_exceeded');

    // House 2 withdraws its consent from 10:00 to 11:00: zero, and battery 1 alone gives then.
    expect(await allows(HOUSE_2, batteries[1], 0, 10, 11)).toHaveLength(1);
    expect(await refusal(() => order(4, 'HH-X', 10, 11))).toBe('activation_power_invalid');
    const alone = await order(3, 'HH-2', 10, 11);
    expect(alone.rows.map((r) => [r.device_id, Number(r.requested_kw)])).toEqual([[batteries[0], 3]]);
    expect((await db.query(`select 1 from flexibility.activations where external_ref = 'HH-X'`)).rows).toHaveLength(0);
  });
  it('never asks a device more at once than it can give, whatever the offers that ask it', async () => {
    // Two offers of the group on 7 June, 6 kW downwards each from 10:00 to 12:00,
    // pool the two batteries: House 2's gives the 3 kW it declares, House 1's
    // the 1 kW its household still allows (from 6 June, 11:00, with no end).
    const t = (h: number) => new Date(Date.UTC(2026, 5, 7) + h * 3_600_000).toISOString();
    const offer = async () => {
      const id = (await one<{ id: string }>(db,
        `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh, status)
         values ($1, 'zz_reserve_down', 'down', $2, $3, 6, 120, 'accepted') returning id`, [group, t(10), t(12)])).id;
      await pool(id, batteries[0]);
      await pool(id, batteries[1]);
      return id;
    };
    const [a, b] = [await offer(), await offer()];
    const order = async (offerId: string, kw: number, ref: string, from: number, to: number) =>
      Object.fromEntries((await db.query<{ device_id: string; requested_kw: string }>(
        `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', $5)`,
        [offerId, t(from), t(to), kw, ref])).rows.map((r) => [r.device_id, Number(r.requested_kw)]));
    const alone = (battery: string, kw: number, ref: string) => db.query(
      `select flexibility.activate($1, 'down', $2, $3, $4, null, null, $5)`, [battery, t(10.75), t(11), kw, ref]);
    const asked = async (battery: string) => Number((await one<{ kw: string }>(db,
      `select flexibility.device_asked_kw($1, 'down', $2, $3) kw`, [battery, t(10), t(12)])).kw);

    // 2 kW on the first offer from 10:00 to 11:00: 1.5 of House 2, 0.5 of House 1.
    expect(await order(a, 2, 'DEV-1', 10, 11)).toEqual({ [batteries[1]]: 1.5, [batteries[0]]: 0.5 });
    // From 10:30 the second offer finds 1.5 and 0.5 kW left: 2.5 kW refused, 2 kW split over what is left.
    expect(await refusal(() => order(b, 2.5, 'DEV-X', 10.5, 11.5))).toBe('activation_power_invalid');
    expect(await order(b, 2, 'DEV-2', 10.5, 11.5)).toEqual({ [batteries[1]]: 1.5, [batteries[0]]: 0.5 });
    expect(await asked(batteries[1])).toBe(3);
    expect(await asked(batteries[0])).toBe(1);

    // Asked alone, with no offer, a battery has nothing left: what it declares, what its household allows.
    expect(await refusal(() => alone(batteries[1], 0.5, 'DEV-X'))).toBe('activation_power_invalid');
    expect(await refusal(() => alone(batteries[0], 0.5, 'DEV-X'))).toBe('household_limit_exceeded');
    expect((await db.query(`select 1 from flexibility.activations where external_ref = 'DEV-X'`)).rows).toHaveLength(0);

    // The first order dismissed frees what it held until 11:00.
    for (const r of (await db.query<{ command_id: string }>(
      `select command_id from flexibility.activations where external_ref = 'DEV-1'`)).rows) {
      await db.query(`update actions.actions set status = 'dismissed' where id = $1`, [r.command_id]);
    }
    expect(await refusal(() => alone(batteries[1], 1.5, 'DEV-3'))).toBe('accepted');
    expect(await asked(batteries[1])).toBe(3);
  });
});

describe('the activations of a device, month by month', () => {
  // A PV system of a participant in Brussels, two hours ahead of UTC in
  // summer, that can give up 4 kW, offered at 100 per MWh. Its production,
  // kW every 15 minutes from 20:45 UTC on 31 May.
  const T0 = Date.parse('2026-05-31T20:45:00Z');
  const utc = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
  let device: string;
  let site: string;

  const monthly = async (method?: string) =>
    (await db.query<Record<string, unknown>>(
      `select month::text, direction, currency, activations, settled, requested_kwh, adjusted_kwh, realisation,
              remuneration, capacity_kw, remuneration_per_mw
         from flexibility.monthly($1, '2026-05-01T00:00:00Z', '2026-07-01T00:00:00Z'${method ? ', $2' : ''})`,
      method ? [device, method] : [device])).rows
      .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? Number(v.toFixed(6)) : v])));

  beforeAll(async () => {
    const org = (await one<{ id: string }>(db, `select organisation_id id from devices where id = $1`, [pv])).id;
    site = await participant(db, { organisation_id: org, name: 'Brussels roof', country: 'ZZ', time_zone: 'Europe/Brussels' });
    device = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Brussels PV', null, 10, '2025-01-01') id`, [site])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, 4)`, [device]);
    const { seriesId } = await store(db, { object_kind: 'device', object_id: device, quantity_code: 'production_power', step: '15 minutes' },
      [6, 4, 4, 6, 6, 6, 6, 5, 5].map((value, i) => ({ at: utc(15 * i), value })));
    const offer = (await one<{ id: string }>(db,
      `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
       values ($1, 'zz_reserve_down', 'down', '2026-05-31T20:00:00Z', '2026-06-01T02:00:00Z', 4, 100) returning id`, [site])).id;
    await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [offer, device]);
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offer]);
    const activate = async (from: string, to: string, ref: string) =>
      (await one<{ id: string }>(db, `select flexibility.activate($1, 'down', $2, $3, 2, null, 'aggregator', $4, 'person', $5) id`,
        [device, from, to, ref, offer])).id;
    // 21:00 UTC is 23:00 on 31 May in Brussels: it gave up the 2 kW asked.
    await db.query(`select flexibility.settle($1, $2)`, [await activate(utc(15), utc(45), 'MAY-1'), seriesId]);
    // 22:30 UTC is 00:30 on 1 June in Brussels: it gave up 1 kW of the 2 asked.
    await db.query(`select flexibility.settle($1, $2)`, [await activate(utc(105), utc(135), 'JUN-1'), seriesId]);
    // Asked in June and not settled yet.
    await activate('2026-06-01T01:00:00Z', '2026-06-01T01:30:00Z', 'JUN-2');
  });

  it('counts each activation in the month it starts where its participant is, with what it adjusted and earned', async () => {
    // May: 2 kW x 0.5 h = 1 kWh of 1 asked, 0.001 MWh x 100 = 0.1, per MW of the 4 kW it can give up: 0.1 / 0.004 = 25.
    // June: 1 kW x 0.5 h = 0.5 kWh of 1 asked, 0.05, 12.5 per MW; one of its two activations is settled.
    expect(await monthly()).toEqual([
      { month: '2026-05-01', direction: 'down', currency: 'ZZZ', activations: 1, settled: 1, requested_kwh: 1, adjusted_kwh: 1,
        realisation: 1, remuneration: 0.1, capacity_kw: 4, remuneration_per_mw: 25 },
      { month: '2026-06-01', direction: 'down', currency: 'ZZZ', activations: 2, settled: 1, requested_kwh: 1, adjusted_kwh: 0.5,
        realisation: 0.5, remuneration: 0.05, capacity_kw: 4, remuneration_per_mw: 12.5 },
    ]);
  });

  it('is read by the organisation of the device and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => monthly())).map((r) => r.activations)).toEqual([1, 2]);
    expect(await refusal(() => asUser(db, USER_B, () => monthly()))).toBe('device_not_flexible');
  });

  it('is refused by name', async () => {
    expect(await refusal(() => monthly('day_matching'))).toBe('baseline_method_unknown');
    expect(await refusal(() => db.query(`select * from flexibility.monthly($1, '2026-07-01T00:00:00Z', '2026-05-01T00:00:00Z')`, [device])))
      .toBe('period_invalid');
    expect(await refusal(() => db.query(`select * from flexibility.monthly(gen_random_uuid(), '2026-05-01T00:00:00Z', '2026-07-01T00:00:00Z')`)))
      .toBe('device_not_flexible');
    await db.query(`update participants set time_zone = null where id = $1`, [site]);
    expect(await refusal(() => monthly())).toBe('time_zone_required');
    await db.query(`update participants set time_zone = 'Europe/Brussels' where id = $1`, [site]);
  });
});
