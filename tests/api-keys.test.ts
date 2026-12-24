// A key for a machine: issued by an owner, shown once, kept as its hash; it
// acts as its issuer within its organisation, read only unless it writes,
// and stops at once when revoked, expired or when its issuer leaves.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, insert, one, organisation } from './helpers/db.js';

let db: PGlite;
let org: string;
let other: string;
let otherProject: string;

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

async function issue(capabilities: string[], expires: string | null = null): Promise<{ api_key_id: string; secret: string; prefix: string }> {
  const [row] = await as<{ api_key_id: string; secret: string; prefix: string }>(USER_A,
    'select * from create_api_key($1, $2, $3::text[], $4)', [org, 'Nightly import', `{${capabilities.join(',')}}`, expires]);
  return row!;
}

beforeAll(async () => {
  db = await freshDatabase();
  org = await organisation(db, 'A cooperative', USER_A);
  other = await organisation(db, 'Another organisation', USER_A);
  await insert(db, 'projects', { organisation_id: org, name: 'Rooftops', country: 'BE' });
  otherProject = await insert(db, 'projects', { organisation_id: other, name: 'Elsewhere', country: 'BE' });
  await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_B]);
  await db.query(`insert into organisation_members (organisation_id, user_id, role) values ($1, $2, 'editor')`, [org, USER_B]);
});

afterAll(async () => {
  await db.close();
});

describe('api keys', () => {
  it('is issued by an owner, shown once and kept as its hash', async () => {
    const key = await issue(['data.read']);
    expect(key.secret).toMatch(new RegExp(`^ngk_${key.prefix}_[0-9a-f]{64}$`));
    const stored = await one<{ key_hash: string }>(db, 'select key_hash from api_keys where id = $1', [key.api_key_id]);
    expect(stored.key_hash).not.toContain(key.secret);
    const listed = await as<{ prefix: string; capabilities: string[] }>(USER_A, 'select prefix, capabilities from list_api_keys($1)', [org]);
    expect(listed).toContainEqual({ prefix: key.prefix, capabilities: ['data.read'] });
    await expect(as(USER_A, 'select key_hash from api_keys')).rejects.toThrow(/permission denied/);
  });

  it('is refused to anybody but an owner, and without a known capability', async () => {
    await expect(as(USER_B, `select * from create_api_key($1, 'Mine', array['data.read'])`, [org])).rejects.toThrow(/^not_allowed:/);
    await expect(as(USER_A, `select * from create_api_key($1, 'Mine', array['admin'])`, [org])).rejects.toThrow(/^unknown_capability:/);
    await expect(as(USER_A, `select * from create_api_key($1, 'Mine', array[]::text[])`, [org])).rejects.toThrow(/^api_key_without_capability:/);
    expect(await as(USER_B, 'select id from list_api_keys($1)', [org])).toEqual([]);
  });

  it('is never wider than its issuer, and never issued already expired', async () => {
    // A capability a module adds, which no preset holds until it is given to one.
    await db.query(`insert into capabilities (code, area, description) values ('test.dispatch', 'test', 'A capability of a module')`);
    const wide = `select * from create_api_key($1, 'Wider', array['data.read', 'test.dispatch'])`;
    await expect(as(USER_A, wide, [org])).rejects.toThrow(/^capability_not_held: the issuer does not hold test\.dispatch$/);
    await db.query(`insert into role_capabilities (role, capability) values ('owner', 'test.dispatch')`);
    expect(await as(USER_A, wide, [org])).toMatchObject([{ capabilities: ['data.read', 'test.dispatch'] }]);
    await db.query(`delete from capabilities where code = 'test.dispatch'`);
    await expect(issue(['data.read'], new Date(Date.now() - 60_000).toISOString())).rejects.toThrow(/^api_key_expiry_past:/);
  });

  it('acts as its issuer, within its organisation only, read only without write', async () => {
    const key = await issue(['data.read']);
    expect(await withKey(key.secret, 'select name from projects order by name')).toEqual([{ name: 'Rooftops' }]);
    expect(await withKey(key.secret, 'select auth.uid() as uid')).toEqual([{ uid: USER_A }]);
    expect(await withKey(key.secret, 'select id from projects where id = $1', [otherProject])).toEqual([]);
    await expect(withKey(key.secret, `insert into projects (organisation_id, name, country) values ($1, 'New', 'BE')`, [org]))
      .rejects.toThrow(/read-only transaction/);
    const used = await one<{ last_used_at: string | null }>(db, 'select last_used_at from api_keys where id = $1', [key.api_key_id]);
    expect(used.last_used_at).not.toBeNull();
  });

  it('writes with write, as its issuer would', async () => {
    const key = await issue(['data.read', 'data.write']);
    const [row] = await withKey<{ name: string }>(key.secret,
      `insert into projects (organisation_id, name, country) values ($1, 'Written by a key', 'BE') returning name`, [org]);
    expect(row).toEqual({ name: 'Written by a key' });
    await expect(withKey(key.secret, `insert into projects (organisation_id, name, country) values ($1, 'Elsewhere too', 'BE')`, [other]))
      .rejects.toThrow(/row-level security/);
    await expect(withKey(key.secret, `select * from create_api_key($1, 'Child', array['data.read'])`, [org])).rejects.toThrow(/^not_allowed:/);
    // The key holds what is on its list, never all its issuer holds: its owner may rename the organisation, it may not.
    expect(await withKey(key.secret, `update organisations set name = 'Renamed by a key' where id = $1 returning id`, [org])).toEqual([]);
    expect(await withKey(key.secret, `select has_capability('organisation', $1, 'members.manage') held`, [org])).toEqual([{ held: false }]);
  });


  it('stops when revoked, expired, unknown, or when its issuer leaves', async () => {
    const key = await issue(['data.read']);
    await as(USER_A, 'select revoke_api_key($1)', [key.api_key_id]);
    await expect(withKey(key.secret, 'select 1')).rejects.toThrow(/^api_key_revoked:/);
    await expect(withKey('ngk_nothing_0000', 'select 1')).rejects.toThrow(/^api_key_unknown:/);
    const soon = await issue(['data.read'], new Date(Date.now() + 60_000).toISOString());
    await db.query(`update api_keys set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1`, [soon.api_key_id]);
    await expect(withKey(soon.secret, 'select 1')).rejects.toThrow(/^api_key_expired:/);
    await expect(as(USER_B, 'select revoke_api_key($1)', [key.api_key_id])).rejects.toThrow(/^api_key_unknown:/);

    const keyOfB = await one<{ secret: string }>(db,
      `insert into api_keys (organisation_id, name, prefix, key_hash, capabilities, created_by)
       values ($1, 'Of B', 'b', invitation_token_hash('ngk_b_secret'), array['data.read'], $2) returning 'ngk_b_secret' secret`, [org, USER_B]);
    expect(await withKey(keyOfB.secret, 'select count(*)::int n from projects')).not.toEqual([]);
    await db.query('delete from organisation_members where organisation_id = $1 and user_id = $2', [org, USER_B]);
    await expect(withKey(keyOfB.secret, 'select 1')).rejects.toThrow(/^api_key_issuer_left:/);
  });

  it('is replaced without a gap: a new secret, the old one until the overlap ends', async () => {
    const lifetime = 90 * 24 * 3600_000;
    const old = await issue(['data.read', 'data.write'], new Date(Date.now() + lifetime).toISOString());
    const [next] = await as<{ api_key_id: string; secret: string; prefix: string; capabilities: string[]; expires_at: Date; replaces: string; replaced_until: Date }>(USER_A,
      `select * from rotate_api_key($1, interval '1 hour')`, [old.api_key_id]);
    expect(next!.secret).toMatch(new RegExp(`^ngk_${next!.prefix}_[0-9a-f]{64}$`));
    expect(next!.secret).not.toBe(old.secret);
    expect(next!.capabilities).toEqual(['data.read', 'data.write']);
    expect(next!.replaces).toBe(old.api_key_id);
    // The same lifetime from now, and the old key one hour more.
    expect(Math.abs(new Date(next!.expires_at).getTime() - Date.now() - lifetime)).toBeLessThan(60_000);
    expect(Math.abs(new Date(next!.replaced_until).getTime() - Date.now() - 3600_000)).toBeLessThan(60_000);

    // Both work during the overlap, each as its issuer.
    expect(await withKey(old.secret, 'select auth.uid() as uid')).toEqual([{ uid: USER_A }]);
    expect(await withKey(next!.secret, 'select auth.uid() as uid')).toEqual([{ uid: USER_A }]);
    const listed = await as<{ id: string; name: string; replaces: string | null }>(USER_A,
      'select id, name, replaces from list_api_keys($1) where id in ($2, $3)', [org, old.api_key_id, next!.api_key_id]);
    expect(listed).toContainEqual({ id: next!.api_key_id, name: 'Nightly import', replaces: old.api_key_id });

    // A key is replaced once; then the old one ends on its own.
    await expect(as(USER_A, 'select * from rotate_api_key($1)', [old.api_key_id])).rejects.toThrow(/^api_key_rotated:/);
    await db.query(`update api_keys set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1`, [old.api_key_id]);
    await expect(withKey(old.secret, 'select 1')).rejects.toThrow(/^api_key_expired:/);
    expect(await withKey(next!.secret, 'select 1 as one')).toEqual([{ one: 1 }]);
  });

  it('keeps a key without an expiry without one, and never extends the old key', async () => {
    const forever = await issue(['data.read']);
    const [next] = await as<{ expires_at: Date | null; replaced_until: Date }>(USER_A,
      `select * from rotate_api_key($1)`, [forever.api_key_id]);
    expect(next!.expires_at).toBeNull();
    // One day by default.
    expect(Math.abs(new Date(next!.replaced_until).getTime() - Date.now() - 24 * 3600_000)).toBeLessThan(60_000);

    const soon = new Date(Date.now() + 10 * 60_000);
    const short = await issue(['data.read'], soon.toISOString());
    const [after] = await as<{ replaced_until: Date }>(USER_A, `select * from rotate_api_key($1, interval '7 days')`, [short.api_key_id]);
    expect(new Date(after!.replaced_until).getTime()).toBe(soon.getTime());
  });

  it('is refused to anybody but an owner, to a key, and for a key withdrawn or a negative overlap', async () => {
    const key = await issue(['data.read']);
    await expect(as(USER_B, 'select * from rotate_api_key($1)', [key.api_key_id])).rejects.toThrow(/^api_key_unknown:/);
    await expect(as(USER_A, `select * from rotate_api_key($1, interval '-1 hour')`, [key.api_key_id])).rejects.toThrow(/^api_key_overlap_invalid:/);
    const writer = await issue(['data.read', 'members.manage']);
    await expect(withKey(writer.secret, 'select * from rotate_api_key($1)', [key.api_key_id])).rejects.toThrow(/^not_allowed:/);
    await as(USER_A, 'select revoke_api_key($1)', [key.api_key_id]);
    await expect(as(USER_A, 'select * from rotate_api_key($1)', [key.api_key_id])).rejects.toThrow(/^api_key_revoked:/);
  });

  it('is used from the networks its owner names, and from anywhere once lifted', async () => {
    const key = await issue(['data.read']);
    const from = async (address: string | null) => {
      await db.exec('begin');
      try {
        await db.query('select use_api_key($1, $2::inet)', [key.secret, address]);
      } finally {
        await db.exec('rollback');
      }
    };
    const [restricted] = await as<{ allowed_networks: string[] }>(USER_A,
      `select * from restrict_api_key($1, array['203.0.113.0/24', '2001:db8::/32']::cidr[])`, [key.api_key_id]);
    expect(restricted!.allowed_networks).toEqual(['203.0.113.0/24', '2001:db8::/32']);
    await from('203.0.113.7');
    await from('2001:db8::1');
    await expect(from('198.51.100.1')).rejects.toThrow(/^api_key_address_refused: .* 198\.51\.100\.1;/);
    await expect(from(null)).rejects.toThrow(/^api_key_address_unknown:/);
    await expect(withKey(key.secret, 'select 1')).rejects.toThrow(/^api_key_address_unknown:/);

    // The rotation carries the networks; the list shows them.
    const [next] = await as<{ api_key_id: string; secret: string }>(USER_A, `select * from rotate_api_key($1, interval '1 hour')`, [key.api_key_id]);
    const listed = await as<{ id: string; allowed_networks: string[] | null }>(USER_A,
      'select id, allowed_networks from list_api_keys($1) where id = $2', [org, next!.api_key_id]);
    expect(listed).toEqual([{ id: next!.api_key_id, allowed_networks: ['203.0.113.0/24', '2001:db8::/32'] }]);

    const [lifted] = await as<{ allowed_networks: string[] | null }>(USER_A, `select * from restrict_api_key($1, '{}')`, [key.api_key_id]);
    expect(lifted!.allowed_networks).toBeNull();
    await from(null);
    await from('198.51.100.1');
  });

  it('is restricted by an owner only, signed in', async () => {
    const key = await issue(['data.read']);
    await expect(as(USER_B, `select * from restrict_api_key($1, array['203.0.113.0/24']::cidr[])`, [key.api_key_id])).rejects.toThrow(/^api_key_unknown:/);
    const manager = await issue(['data.read', 'members.manage']);
    await expect(withKey(manager.secret, `select * from restrict_api_key($1, array['203.0.113.0/24']::cidr[])`, [key.api_key_id])).rejects.toThrow(/^not_allowed:/);
  });
});
