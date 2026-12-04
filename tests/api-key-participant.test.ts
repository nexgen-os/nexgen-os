// A key delegated to one participant, for the app of a final customer: it
// reaches the rows of that participant and of the participants it groups,
// nothing else of its organisation, and keeps its delegation when rotated.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, insert, organisation } from './helpers/db.js';

let db: PGlite;
let org: string;
let other: string;
let home: string;
let neighbour: string;
let group: string;
let member: string;
let elsewhere: string;

const as = <T>(user: string, sql: string, params: unknown[] = []) => asUser(db, user, async () => (await db.query<T>(sql, params)).rows);

/** One transaction that presents `secret`, then runs `sql` as the key. */
async function withKey<T>(secret: string, sql: string, params: unknown[] = []): Promise<T[]> {
  await db.exec('begin');
  try {
    await db.query('select use_api_key($1)', [secret]);
    await db.exec('set local role authenticated');
    const rows = (await db.query<T>(sql, params)).rows;
    await db.exec('commit');
    return rows;
  } catch (error) {
    await db.exec('rollback');
    throw error;
  }
}

async function delegated(participant: string, capabilities = ['data.read']): Promise<{ api_key_id: string; secret: string }> {
  const [key] = await as<{ api_key_id: string; secret: string }>(USER_A,
    'select * from create_api_key($1, $2, $3::text[])', [org, 'Customer app', `{${capabilities.join(',')}}`]);
  await as(USER_A, 'select * from delegate_api_key($1, $2)', [key!.api_key_id, participant]);
  return key!;
}

beforeAll(async () => {
  db = await freshDatabase();
  org = await organisation(db, 'A supplier', USER_A);
  other = await organisation(db, 'Another organisation', USER_A);
  const project = await insert(db, 'projects', { organisation_id: org, name: 'Customers', country: 'ZZ' });
  home = await insert(db, 'participants', { organisation_id: org, project_id: project, name: 'A home', country: 'ZZ' });
  neighbour = await insert(db, 'participants', { organisation_id: org, project_id: project, name: 'Next door', country: 'ZZ' });
  group = await insert(db, 'participants', { organisation_id: org, project_id: project, name: 'A business' });
  member = await insert(db, 'participants', { organisation_id: org, project_id: project, name: 'Its shop', country: 'ZZ', parent_id: group });
  await db.query(`insert into identifier_schemes (code, name, pattern) values ('test_meter', 'A test meter', '^M[0-9]+$')`);
  await insert(db, 'meters', { organisation_id: org, participant_id: home, identifier: 'M1', scheme: 'test_meter' });
  await insert(db, 'meters', { organisation_id: org, participant_id: neighbour, identifier: 'M2', scheme: 'test_meter' });
  const otherProject = await insert(db, 'projects', { organisation_id: other, name: 'Elsewhere', country: 'ZZ' });
  elsewhere = await insert(db, 'participants', { organisation_id: other, project_id: otherProject, name: 'Elsewhere', country: 'ZZ' });
  await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_B]);
  await db.query(`insert into organisation_members (organisation_id, user_id, role) values ($1, $2, 'editor')`, [org, USER_B]);
});

afterAll(async () => {
  await db.close();
});

describe('a key delegated to a participant', () => {
  it('reaches that participant and its meters, nothing else of the organisation', async () => {
    const key = await delegated(home);
    expect(await withKey(key.secret, 'select name from participants order by name')).toEqual([{ name: 'A home' }]);
    expect(await withKey(key.secret, 'select identifier from meters order by identifier')).toEqual([{ identifier: 'M1' }]);
    expect(await withKey(key.secret, 'select name from projects')).toEqual([]);
  });

  it('reaches the participants a group it is delegated to holds', async () => {
    const key = await delegated(group);
    expect(await withKey(key.secret, 'select name from participants order by name')).toEqual([{ name: 'A business' }, { name: 'Its shop' }]);
    expect(await withKey(key.secret, 'select id from participants where id = $1', [home])).toEqual([]);
    expect(member).toBeTruthy();
  });

  it('writes on its participant only, when it may write', async () => {
    const key = await delegated(home, ['data.read', 'data.write']);
    expect(await withKey(key.secret, `update participants set name = 'My home' where id in ($1, $2) returning name`, [home, neighbour]))
      .toEqual([{ name: 'My home' }]);
    expect(await withKey(key.secret, 'delete from meters where participant_id = $1 returning id', [neighbour])).toEqual([]);
  });

  it('keeps its delegation when rotated, and is listed with it', async () => {
    const key = await delegated(neighbour);
    const [rotated] = await as<{ api_key_id: string; secret: string }>(USER_A, 'select * from rotate_api_key($1)', [key.api_key_id]);
    expect(await withKey(rotated!.secret, 'select name from participants')).toEqual([{ name: 'Next door' }]);
    const listed = await as<{ id: string; participant_id: string | null }>(USER_A, 'select id, participant_id from list_api_keys($1)', [org]);
    expect(listed.find((k) => k.id === rotated!.api_key_id)?.participant_id).toBe(neighbour);
  });

  it('reaches the whole organisation again once the delegation is lifted', async () => {
    const key = await delegated(home);
    await as(USER_A, 'select * from delegate_api_key($1, null)', [key.api_key_id]);
    expect((await withKey(key.secret, 'select id from participants')).length).toBe(4);
  });

  it('is delegated by an owner, signed in, to a participant of its organisation', async () => {
    const key = await delegated(home);
    await expect(as(USER_A, 'select * from delegate_api_key($1, $2)', [key.api_key_id, elsewhere])).rejects.toThrow(/^api_key_participant_outside:/);
    await expect(as(USER_B, 'select * from delegate_api_key($1, $2)', [key.api_key_id, neighbour])).rejects.toThrow(/^api_key_unknown:/);
    await expect(withKey(key.secret, 'select * from delegate_api_key($1, null)', [key.api_key_id])).rejects.toThrow(/^api_key_unknown:/);
  });
});
