-- Nexgen OS — core: a key used from the networks its owner names.
--
-- A key is a secret: whoever holds it acts as its issuer. A key given to a
-- partner's server or to a nightly job is used from a few known addresses,
-- and a leaked copy used from anywhere else should be refused. Developer
-- platforms give it as an optional allowlist of addresses per key.
--
-- So a key may carry the networks it is used from:
--
--   * `restrict_api_key(key, networks)` sets them, as an owner of its
--     organisation (members.manage); an empty or null list lifts the
--     restriction. A key without networks is used from anywhere, as before;
--   * `use_api_key(secret, address)` is told the address of the client by the
--     surface that received it — the MCP server over HTTP gives the address
--     of the connection, or the one its host reads behind its own proxy — and
--     refuses a restricted key from another address (`api_key_address_refused`)
--     or when the surface knows no address (`api_key_address_unknown`): a
--     restricted key is never used on a guess;
--   * a rotation carries the networks to the new key.
--
-- The networks are one column of the key, read by `use_api_key()`,
-- `rotate_api_key()` and `list_api_keys()`.

set search_path = nexgen, extensions;

alter table api_keys
  add column allowed_networks cidr[];

comment on column api_keys.allowed_networks is
  'The networks the key is used from (cidr: 203.0.113.0/24, 2001:db8::/32, one address as /32 or /128), null for anywhere. Set by restrict_api_key(), checked by use_api_key() against the address the surface gives.';

alter table api_keys add constraint api_keys_networks_not_empty
  check (allowed_networks is null or cardinality(allowed_networks) > 0);

grant select (allowed_networks) on api_keys to authenticated;

-- The list shows the networks; its answer gains a column, so it is recreated.
drop function list_api_keys(uuid);

create function list_api_keys(p_organisation_id uuid)
returns table (id uuid, name text, prefix text, capabilities text[], created_by uuid, created_at timestamptz,
               expires_at timestamptz, last_used_at timestamptz, revoked_at timestamptz, replaces uuid,
               allowed_networks cidr[])
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select k.id, k.name, k.prefix, k.capabilities, k.created_by, k.created_at, k.expires_at, k.last_used_at, k.revoked_at,
         k.replaces, k.allowed_networks
    from api_keys k
   where k.organisation_id = p_organisation_id
   order by k.created_at desc;
$$;

comment on function list_api_keys(uuid) is
  'The keys of an organisation, as whoever holds members.manage sees them: never the secret, never its hash. replaces names the key a rotation replaced, allowed_networks where the key is used from (null for anywhere).';

create or replace function restrict_api_key(p_api_key_id uuid, p_networks cidr[])
returns table (id uuid, prefix text, allowed_networks cidr[])
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_org uuid;
begin
  select k.organisation_id into v_org from api_keys k where k.id = p_api_key_id;
  if v_org is null or auth.uid() is null or not has_capability('organisation', v_org, 'members.manage') then
    raise exception 'api_key_unknown: no key % on an organisation you manage', p_api_key_id
      using errcode = 'P0002';
  end if;
  if current_api_key_organisation() is not null then
    raise exception 'not_allowed: a key does not change keys; its issuer does, signed in'
      using errcode = '42501';
  end if;
  return query
    update api_keys k
       set allowed_networks = case when cardinality(p_networks) > 0 then p_networks end
     where k.id = p_api_key_id
    returning k.id, k.prefix, k.allowed_networks;
end;
$$;

comment on function restrict_api_key(uuid, cidr[]) is
  'Sets the networks a key is used from, as whoever holds members.manage on its organisation; an empty or null list lifts the restriction. Refusals: api_key_unknown, not_allowed.';

-- The rotation carries the networks to the new key.
create or replace function rotate_api_key(
  p_api_key_id uuid,
  p_overlap    interval default interval '1 day'
)
returns table (api_key_id uuid, secret text, prefix text, capabilities text[], expires_at timestamptz,
               replaces uuid, replaced_until timestamptz)
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  k       api_keys%rowtype;
  v_new   record;
  v_until timestamptz;
begin
  select * into k from api_keys where id = p_api_key_id;
  if k.id is null or auth.uid() is null or not has_capability('organisation', k.organisation_id, 'members.manage') then
    raise exception 'api_key_unknown: no key % on an organisation you manage', p_api_key_id
      using errcode = 'P0002';
  end if;
  if k.revoked_at is not null then
    raise exception 'api_key_revoked: the key % was withdrawn on %', k.prefix, k.revoked_at
      using errcode = '28000';
  end if;
  if k.expires_at is not null and k.expires_at <= now() then
    raise exception 'api_key_expired: the key % expired on %', k.prefix, k.expires_at
      using errcode = '28000';
  end if;
  if exists (select 1 from api_keys r where r.replaces = k.id) then
    raise exception 'api_key_rotated: the key % was already replaced by %; rotate that one',
      k.prefix, (select r.prefix from api_keys r where r.replaces = k.id);
  end if;
  if p_overlap is null or p_overlap < interval '0' then
    raise exception 'api_key_overlap_invalid: the overlap is a duration of zero or more, during which the old key still works';
  end if;

  select * into v_new from create_api_key(
    k.organisation_id, k.name, k.capabilities,
    case when k.expires_at is null then null else now() + (k.expires_at - k.created_at) end);

  update api_keys set replaces = k.id, allowed_networks = k.allowed_networks where id = v_new.api_key_id;

  v_until := least(coalesce(k.expires_at, 'infinity'::timestamptz), greatest(now() + p_overlap, k.created_at + interval '1 microsecond'));
  update api_keys set expires_at = v_until where id = k.id;

  return query select v_new.api_key_id, v_new.secret, v_new.prefix, v_new.capabilities, v_new.expires_at, k.id, v_until;
end;
$$;

-- The address of the client joins the presentation of a key.
drop function use_api_key(text);

create function use_api_key(p_secret text, p_address inet default null)
returns table (api_key_id uuid, organisation_id uuid, acts_as uuid, capabilities text[])
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  k api_keys%rowtype;
begin
  select * into k from api_keys where key_hash = invitation_token_hash(coalesce(p_secret, ''));
  if k.id is null then
    raise exception 'api_key_unknown: this key was not issued by this installation' using errcode = '28000';
  end if;
  if k.revoked_at is not null then
    raise exception 'api_key_revoked: the key % was withdrawn on %', k.prefix, k.revoked_at using errcode = '28000';
  end if;
  if k.expires_at is not null and k.expires_at <= now() then
    raise exception 'api_key_expired: the key % expired on %', k.prefix, k.expires_at using errcode = '28000';
  end if;
  if k.allowed_networks is not null then
    if p_address is null then
      raise exception 'api_key_address_unknown: the key % is used from named networks only, and this surface does not know the address of its client; use it through the MCP server over HTTP', k.prefix
        using errcode = '28000';
    end if;
    if not (p_address <<= any (k.allowed_networks)) then
      raise exception 'api_key_address_refused: the key % is not used from %; its owner names its networks with restrict_api_key()', k.prefix, host(p_address)
        using errcode = '28000';
    end if;
  end if;
  if not exists (select 1 from organisation_members m where m.organisation_id = k.organisation_id and m.user_id = k.created_by) then
    raise exception 'api_key_issuer_left: the person who issued the key % is no longer a member of its organisation', k.prefix
      using errcode = '28000';
  end if;
  update api_keys set last_used_at = now() where id = k.id;
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', k.created_by, 'role', 'authenticated',
    'api_key_id', k.id, 'api_key_organisation', k.organisation_id, 'api_key_capabilities', to_jsonb(k.capabilities)
  )::text, true);
  if not exists (select 1 from unnest(k.capabilities) c where c not like '%.read') then
    perform set_config('transaction_read_only', 'on', true);
  end if;
  return query select k.id, k.organisation_id, k.created_by, k.capabilities;
end;
$$;

comment on function use_api_key(text, inet) is
  'Presents a key for the rest of the transaction, from the address of the client the surface gives: refuses an unknown, revoked or expired key, a key restricted to networks the address is not in or used where no address is known, and one whose issuer left (api_key_unknown, api_key_revoked, api_key_expired, api_key_address_refused, api_key_address_unknown, api_key_issuer_left), records the use, puts the issuer in the claims (auth.uid() is that person, within the key''s organisation), and makes the transaction read only for a key that holds only .read capabilities.';

revoke all on function restrict_api_key(uuid, cidr[]), list_api_keys(uuid), use_api_key(text, inet) from public;
grant execute on function restrict_api_key(uuid, cidr[]), list_api_keys(uuid) to authenticated, service_role;
grant execute on function use_api_key(text, inet) to anon, authenticated, service_role;
