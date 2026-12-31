// The register of consents: what a participant agreed to, from when to when,
// under which signed text; what it refuses by name, and who a project still
// has to ask over a period.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';

let db: PGlite;
let org: string;
let project: string;
let bakery: string;
let school: string;

const join = async (name: string, from: string) =>
  (await one<{ id: string }>(db, `select join_project($1, $2, '{"country": "NL"}', p_join_date => $3) id`, [project, name, from])).id;
const give = async (participant: string, purpose: string, from: string, document: string | null = null) =>
  (await one<{ id: string }>(db, `select community.give_consent($1, $2, $3, 'The tenant', $4) id`, [participant, purpose, from, document])).id;
const revoke = (id: string, at: string) => db.query(`select community.revoke_consent($1, $2, 'Moved out', 'The tenant')`, [id, at]);
const missing = async (from: string, to: string) =>
  (await db.query<{ name: string }>(`select name from community.consents_missing($1, 'sharing', $2, $3)`, [project, from, to])).rows.map((r) => r.name);

beforeAll(async () => {
  db = await freshDatabase(['community']);
  org = await organisation(db, 'A cooperative', USER_A);
  await organisation(db, 'Another cooperative', USER_B);
  project = await insert(db, 'projects', { organisation_id: org, name: 'Harbour community', country: 'NL' });
  bakery = await join('Bakery', '2026-01-01');
  school = await join('School', '2026-06-10');
});

afterAll(async () => {
  await db?.close();
});

describe('the consent of a participant', () => {
  it('is given once over a period, revoked once, after it was given, and given again', async () => {
    const id = await give(bakery, 'sharing', '2026-01-01T00:00:00Z');
    await expect(give(bakery, 'sharing', '2026-03-01T00:00:00Z')).rejects.toThrow(/^consent_already_given: .* a sharing consent/);
    await expect(revoke(id, '2026-01-01T00:00:00Z')).rejects.toThrow(/^consent_revoked_before_given/);
    await revoke(id, '2026-04-01T00:00:00Z');
    await expect(revoke(id, '2026-05-01T00:00:00Z')).rejects.toThrow(/^consent_already_closed/);
    // The period it held stays as it was, and the next one starts where it ended at the earliest.
    await expect(give(bakery, 'sharing', '2026-03-31T00:00:00Z')).rejects.toThrow(/^consent_already_given/);
    await give(bakery, 'sharing', '2026-04-01T00:00:00Z');
    const kept = await db.query(
      `select valid_from = '2026-01-01T00:00:00Z' given, valid_to = '2026-04-01T00:00:00Z' revoked, revocation_reason, revoked_by from community.consents where id = $1`, [id]);
    expect(kept.rows).toEqual([{ given: true, revoked: true, revocation_reason: 'Moved out', revoked_by: 'The tenant' }]);
  });

  it('is to one purpose of the vocabulary: agreeing to one is agreeing to no other', async () => {
    await expect(give(bakery, 'everything', '2026-01-01T00:00:00Z')).rejects.toThrow(/^consent_purpose_unknown: everything/);
    const held = await db.query<{ purpose: string }>('select distinct purpose from community.consents where participant_id = $1', [bakery]);
    expect(held.rows).toEqual([{ purpose: 'sharing' }]);
  });

  it('names the text signed by that participant, never by another', async () => {
    const signed = await insert(db, 'documents', { organisation_id: org, object_kind: 'participant', object_id: bakery, name: 'Terms, signed', uri: 's3://signed/terms.pdf' });
    await expect(give(school, 'terms', '2026-06-01T00:00:00Z', signed)).rejects.toThrow(/^document_of_other_object/);
    await give(bakery, 'terms', '2026-01-01T00:00:00Z', signed);
  });

  it('is not found, and not revoked, by another organisation', async () => {
    const id = (await one<{ id: string }>(db, `select id from community.consents where participant_id = $1 and valid_to is null and purpose = 'sharing'`, [bakery])).id;
    await expect(asUser(db, USER_B, () => revoke(id, '2026-07-01T00:00:00Z'))).rejects.toThrow(/^consent_not_found/);
    await expect(revoke('00000000-0000-4000-8000-0000000000ff', '2026-07-01T00:00:00Z')).rejects.toThrow(/^consent_not_found/);
    expect(await one(db, 'select valid_to from community.consents where id = $1', [id])).toEqual({ valid_to: null });
  });
});

describe('who a project still has to ask', () => {
  it('is every participant taking part in the period without a consent over all its days in it', async () => {
    // The school joins in June and gave none; the bakery holds two, the second from the instant the first closed.
    expect(await missing('2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z')).toEqual([]);
    expect(await missing('2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z')).toEqual([]);
    expect(await missing('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z')).toEqual(['School']);
    expect(await missing('2026-03-01T00:00:00Z', '2026-05-01T00:00:00Z')).toEqual([]);
    // The bakery joined and consented on 1 January: December asks nothing of it.
    expect(await missing('2025-12-01T00:00:00Z', '2026-02-01T00:00:00Z')).toEqual([]);
    await give(school, 'sharing', '2026-06-15T00:00:00Z');
    expect(await missing('2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z')).toEqual(['School']);
    expect(await missing('2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z')).toEqual([]);
  });

  it('counts the days a participant takes part where it is, the leave day included, whatever the time zone of the session', async () => {
    // Midnight of its place is 07:00 UTC in summer.
    await db.query(`select join_project($1, 'Overseas', '{"country": "NL"}', p_join_date => '2026-09-10', p_time_zone => 'America/Los_Angeles')`, [project]);
    await db.query(`update participants set leave_date = '2026-09-20' where name = 'Overseas'`);
    for (const session of ['UTC', 'Asia/Tokyo']) {
      await db.exec(`set time zone '${session}'`);
      expect(await missing('2026-09-09T07:00:00Z', '2026-09-10T07:00:00Z'), session).toEqual([]);
      expect(await missing('2026-09-09T07:00:00Z', '2026-09-10T08:00:00Z'), session).toEqual(['Overseas']);
      expect(await missing('2026-09-21T06:00:00Z', '2026-09-22T07:00:00Z'), session).toEqual(['Overseas']);
      expect(await missing('2026-09-21T07:00:00Z', '2026-09-22T07:00:00Z'), session).toEqual([]);
    }
    await db.exec(`set time zone 'UTC'`);
    // A consent is asked over the days it takes part in, from its join day to the end of its leave day.
    const overseas = (await one<{ id: string }>(db, `select id from participants where name = 'Overseas'`)).id;
    await give(overseas, 'sharing', '2026-09-10T07:00:00Z');
    expect(await missing('2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z')).toEqual([]);
    const consent = (await one<{ id: string }>(db, 'select id from community.consents where participant_id = $1', [overseas])).id;
    await revoke(consent, '2026-09-20T07:00:00Z');
    expect(await missing('2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z')).toEqual(['Overseas']);
  });
  it('counts a consent renewed without a gap as held all along, and one renewed a day later as missing', async () => {
    const consented = (await one<{ id: string }>(db, `select join_project($1, 'Library', '{"country": "NL"}', p_join_date => '2026-10-01', p_time_zone => 'UTC') id`, [project])).id;
    const first = await give(consented, 'sharing', '2026-10-01T00:00:00Z');
    await revoke(first, '2026-11-01T00:00:00Z');
    expect(await missing('2026-10-15T00:00:00Z', '2026-11-15T00:00:00Z')).toEqual(['Library']);
    const second = await give(consented, 'sharing', '2026-11-01T00:00:00Z');
    expect(await missing('2026-10-15T00:00:00Z', '2026-11-15T00:00:00Z')).toEqual([]);
    await revoke(second, '2026-12-01T00:00:00Z');
    await give(consented, 'sharing', '2026-12-02T00:00:00Z');
    expect(await missing('2026-10-15T00:00:00Z', '2026-12-01T00:00:00Z')).toEqual([]);
    expect(await missing('2026-10-15T00:00:00Z', '2026-12-15T00:00:00Z')).toEqual(['Library']);
  });
});
