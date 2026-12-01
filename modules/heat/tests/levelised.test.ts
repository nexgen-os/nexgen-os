// The `heat` module: the levelised cost of the heat a network delivers, by
// the annuity method, worked by hand and against the discounted sums it
// stands for.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, one } from '../../../tests/helpers/db.js';

let db: PGlite;

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

interface Cost {
  cost_per_mwh: number;
  capital_recovery_factor: number;
  investment_per_year: number;
  cost_per_year: number;
  shares: { investment: number; fixed: number; energy: number } | null;
}

const lcoh = async (investment: number, fixed: number, energy: number, deliveredKwh: number, rate: number, years: number) =>
  (await one<{ r: Cost }>(db, `select heat.levelised_cost($1, $2, $3, $4, $5, $6) r`,
    [investment, fixed, energy, deliveredKwh, rate, years])).r;

beforeAll(async () => {
  db = await freshDatabase(['heat']);
});

afterAll(async () => {
  await db.close();
});

describe('the levelised cost of the heat delivered', () => {
  it('spreads the investment by the capital recovery factor and adds the yearly costs, per MWh', async () => {
    // Worked by hand: a 20 km network at 1 500 a metre, 30 000 000 invested,
    // 40 years at 4 %: CRF = 0.04 × 1.04^40 / (1.04^40 − 1) = 0.050523,
    // 1 515 704.68 a year; with 300 000 of upkeep and 2 400 000 of heat
    // bought, 4 215 704.68 a year over 60 000 MWh delivered, 70.26 per MWh.
    const r = await lcoh(30_000_000, 300_000, 2_400_000, 60_000_000, 0.04, 40);
    expect(r).toMatchObject({ cost_per_mwh: 70.26, capital_recovery_factor: 0.050523,
      investment_per_year: 1515704.68, cost_per_year: 4215704.68 });
    expect(r.shares).toEqual({ investment: 0.3595, fixed: 0.0712, energy: 0.5693 });
  });

  it('is the discounted costs over the discounted heat, with constant yearly figures', async () => {
    const [investment, fixed, energy, mwh, rate, years] = [8_000_000, 120_000, 650_000, 25_000, 0.06, 25];
    let costs = investment;
    let heat = 0;
    for (let t = 1; t <= years; t++) {
      costs += (fixed + energy) / (1 + rate) ** t;
      heat += mwh / (1 + rate) ** t;
    }
    expect((await lcoh(investment, fixed, energy, mwh * 1000, rate, years)).cost_per_mwh).toBeCloseTo(costs / heat, 2);
  });

  it('spreads the investment evenly at a rate of zero', async () => {
    // 1 000 000 over 25 years is 40 000 a year; with 50 000 of upkeep, 90 000 over 1 000 MWh, 90 per MWh.
    expect(await lcoh(1_000_000, 50_000, 0, 1_000_000, 0, 25)).toMatchObject({ cost_per_mwh: 90, capital_recovery_factor: 0.04 });
    expect(await lcoh(0, 0, 0, 1_000_000, 0, 25)).toMatchObject({ cost_per_mwh: 0, shares: null });
  });

  it('is refused by name', async () => {
    expect(await refusal(() => lcoh(-1, 0, 0, 1000, 0.04, 20))).toBe('cost_invalid');
    expect(await refusal(() => lcoh(1000, 0, 0, 0, 0.04, 20))).toBe('delivered_invalid');
    expect(await refusal(() => lcoh(1000, 0, 0, 1000, 1, 20))).toBe('discount_rate_invalid');
    expect(await refusal(() => lcoh(1000, 0, 0, 1000, 0.04, 0))).toBe('lifetime_invalid');
  });
});
