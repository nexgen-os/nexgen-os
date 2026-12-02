// The lines of a settlement written as Ekwo OS drafts, on a month written by
// hand: a community sells to a bakery at 95 per MWh and buys the injection of
// a school at 0.05 per kWh; the bakery also buys from the school directly,
// which is not the organisation's invoice. Every figure below is the lines'.
import { describe, expect, it } from 'vitest';
import { decimal, ekwoDocumentsOfSettlement, type EkwoDocumentsRequest, type SettlementLine } from '@nexgen-os/ekwo-document';

const community = { contact_id: null, name: 'Harbour community' };
const bakery = { contact_id: 'c-bakery', name: 'Bakery' };
const school = { contact_id: 'c-school', name: 'School' };

const line = (over: Partial<SettlementLine>): SettlementLine => ({
  contract_id: 'k-supply',
  seller: community,
  buyer: bakery,
  from: '2026-05-01T00:00:00Z',
  to: '2026-05-16T00:00:00Z',
  energy_kwh: 600,
  price: 95,
  per_unit: 'MegaW-HR',
  currency: 'EUR',
  amount: 57,
  ...over,
});

const request = (lines: SettlementLine[]): EkwoDocumentsRequest => ({
  settlement_id: 's-may',
  ekwo_company_id: 'e-company',
  document_date: '2026-06-01',
  due_date: '2026-06-30',
  lines,
  counterparties: {
    'c-bakery': { ekwo_contact_id: 'e-bakery', tax_code: 'BE-S-06' },
    'c-school': { ekwo_contact_id: 'e-school' },
  },
  contract_names: { 'k-supply': 'Shared energy', 'k-injection': 'Injection bought' },
});

describe('a settlement written as Ekwo drafts', () => {
  const month = [
    line({}),
    line({ from: '2026-05-16T00:00:00Z', to: '2026-06-01T00:00:00Z', energy_kwh: 400, amount: 38 }),
    line({ contract_id: 'k-injection', seller: school, buyer: community, from: '2026-05-01T00:00:00Z', to: '2026-06-01T00:00:00Z', energy_kwh: 300, price: 0.05, per_unit: 'KiloW-HR', amount: 15 }),
    line({ contract_id: 'k-ppa', seller: school, buyer: bakery, energy_kwh: 100, amount: 9.5 }),
  ];

  it('writes a sale to the contact the organisation sells to and a purchase from the one it buys from', () => {
    const { documents, refused } = ekwoDocumentsOfSettlement(request(month));
    expect(documents.map((d) => d.document)).toEqual([
      {
        company_id: 'e-company',
        doc_type: 'sale_invoice',
        contact_id: 'e-bakery',
        document_date: '2026-06-01',
        due_date: '2026-06-30',
        currency_code: 'EUR',
        client_ref: 'settlement:s-may:sale_invoice:c-bakery:EUR',
        lines: [
          { name: 'Shared energy', description: '2026-05-01T00:00:00Z/2026-05-16T00:00:00Z', quantity: '0.6', unit_code: 'MWH', unit_price: '95', tax_code: 'BE-S-06' },
          { name: 'Shared energy', description: '2026-05-16T00:00:00Z/2026-06-01T00:00:00Z', quantity: '0.4', unit_code: 'MWH', unit_price: '95', tax_code: 'BE-S-06' },
        ],
      },
      {
        company_id: 'e-company',
        doc_type: 'purchase_invoice',
        contact_id: 'e-school',
        document_date: '2026-06-01',
        due_date: '2026-06-30',
        currency_code: 'EUR',
        client_ref: 'settlement:s-may:purchase_invoice:c-school:EUR',
        lines: [{ name: 'Injection bought', description: '2026-05-01T00:00:00Z/2026-06-01T00:00:00Z', quantity: '300', unit_code: 'KWH', unit_price: '0.05' }],
      },
    ]);
    // Quantity × price gives back each amount the engine computed: 0.6 × 95 + 0.4 × 95 = 95, 300 × 0.05 = 15.
    expect(documents.map(({ amount, from, to, contract_ids, settlement_lines, counterparty_contact_id }) => ({ amount, from, to, contract_ids, settlement_lines, counterparty_contact_id }))).toEqual([
      { amount: 95, from: '2026-05-01T00:00:00Z', to: '2026-06-01T00:00:00Z', contract_ids: ['k-supply'], settlement_lines: [0, 1], counterparty_contact_id: 'c-bakery' },
      { amount: 15, from: '2026-05-01T00:00:00Z', to: '2026-06-01T00:00:00Z', contract_ids: ['k-injection'], settlement_lines: [2], counterparty_contact_id: 'c-school' },
    ]);
    expect(refused).toEqual([
      { code: 'line_without_the_organisation', lines: [3], detail: 'contract k-ppa: School sells to Bakery, neither is the organisation' },
    ]);
  });

  it('writes the same references for the same settlement, and others for another', () => {
    const once = ekwoDocumentsOfSettlement(request(month)).documents.map((d) => d.document.client_ref);
    const again = ekwoDocumentsOfSettlement(request([...month].reverse())).documents.map((d) => d.document.client_ref).reverse();
    expect(again).toEqual(once);
    const other = ekwoDocumentsOfSettlement({ ...request(month), settlement_id: 's-june' }).documents.map((d) => d.document.client_ref);
    expect(other.some((ref) => once.includes(ref))).toBe(false);
  });

  it('keeps a document per currency, and takes the contract id when no name is given', () => {
    const { documents } = ekwoDocumentsOfSettlement({ ...request([line({}), line({ currency: 'CHF', contract_id: 'k-other' })]), contract_names: undefined });
    expect(documents.map((d) => [d.document.currency_code, d.document.lines.map((l) => l.name)])).toEqual([
      ['EUR', ['k-supply']],
      ['CHF', ['k-other']],
    ]);
  });

  it('names what it cannot place and never corrects it', () => {
    const { documents, refused } = ekwoDocumentsOfSettlement(
      request([
        line({ seller: community, buyer: community }),
        line({ buyer: { contact_id: 'c-farm', name: 'Farm' } }),
        line({ per_unit: 'BTU' }),
        line({ buyer: school, price: -10, energy_kwh: 1000, amount: -10 }),
        line({ buyer: school, contract_id: 'k-later', price: 2, energy_kwh: 1000, amount: 2 }),
      ]),
    );
    expect(documents).toEqual([]);
    expect(refused).toEqual([
      { code: 'line_within_the_organisation', lines: [0], detail: 'contract k-supply: the organisation is both seller and buyer' },
      { code: 'ekwo_counterparty_missing', lines: [1], detail: 'contact c-farm (Farm) is not linked to an Ekwo contact' },
      { code: 'unit_not_known', lines: [2], detail: 'contract k-supply: a price per BTU' },
      { code: 'total_negative', lines: [3, 4], detail: 'sale_invoice with contact c-school in EUR: -8' },
    ]);
  });

  it('writes decimals as Ekwo reads them: no exponent, no floating-point tail', () => {
    expect(decimal(0.1 + 0.2)).toBe('0.3');
    expect(decimal(1e-7)).toBe('0.0000001');
    expect(decimal(1234567.5)).toBe('1234567.5');
    expect(decimal(-0)).toBe('0');
    expect(decimal(-2.5)).toBe('-2.5');
    expect(() => decimal(Number.NaN)).toThrow(/^ekwo_document_not_a_number/);
  });
});
