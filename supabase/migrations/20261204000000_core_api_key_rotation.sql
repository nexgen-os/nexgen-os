-- Nexgen OS — core: a key replaced without a gap.
--
-- A key that expires, or that an organisation changes on a schedule, has to
-- be replaced on the machine that holds it. With `create_api_key()` and
-- `revoke_api_key()` alone that is two gestures and a moment when either no
-- key works (revoked first) or two keys of the same name work for ever
-- (revoked never). An external team that integrates with an installation
-- expects what developer platforms give: a new secret, the old one still
-- accepted for a while, then refused by itself.
--
-- `rotate_api_key()` is that one gesture:
--
--   * it issues a new key through `create_api_key()`, with the name, the
--     organisation and the capabilities of the one it replaces — every check
--     of an issue applies, a key does not rotate keys, and the new key acts as
--     the person who rotates it, who must hold what it carries;
--   * the new key keeps the lifetime of the old one: a key issued for 90 days
--     is replaced by a key for 90 days from now, a key without an expiry by a
--     key without one;
--   * the old key stays valid for the overlap the caller names, one day when
--     it names none, and never longer than it already was; `use_api_key()`
--     then refuses it as `api_key_expired`, nothing else runs;
--   * the new key names the key it replaces (`replaces`), the one fact the
--     list needs to show a rotation; a key is replaced once.
--
-- Nothing is written twice: the expiry of the old key is its own column, the
-- link is on the new key only, and `list_api_keys()` reads both.

set search_path = nexgen, extensions;

alter table api_keys
  add column replaces uuid references api_keys(id) on delete set null;

comment on column api_keys.replaces is
  'The key this one replaced by rotate_api_key(), null for a key issued on its own. A key is replaced once.';

create unique index api_keys_replaces_idx on api_keys (replaces) where replaces is not null;

grant select (replaces) on api_keys to authenticated;

-- The list shows the rotation; its answer gains a column, so it is recreated.
drop function list_api_keys(uuid);

create function list_api_keys(p_organisation_id uuid)
returns table (id uuid, name text, prefix text, capabilities text[], created_by uuid, created_at timestamptz,
               expires_at timestamptz, last_used_at timestamptz, revoked_at timestamptz, replaces uuid)
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select k.id, k.name, k.prefix, k.capabilities, k.created_by, k.created_at, k.expires_at, k.last_used_at, k.revoked_at, k.replaces
    from api_keys k
   where k.organisation_id = p_organisation_id
   order by k.created_at desc;
$$;

comment on function list_api_keys(uuid) is
  'The keys of an organisation, as whoever holds members.manage sees them: never the secret, never its hash. replaces names the key a rotation replaced.';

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
    raise exception 'api_key_revoked: the key % was withdrawn on %; issue a new one', k.prefix, k.revoked_at
      using errcode = '28000';
  end if;
  if k.expires_at is not null and k.expires_at <= now() then
    raise exception 'api_key_expired: the key % expired on %; issue a new one', k.prefix, k.expires_at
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

  update api_keys set replaces = k.id where id = v_new.api_key_id;

  v_until := least(coalesce(k.expires_at, 'infinity'::timestamptz), greatest(now() + p_overlap, k.created_at + interval '1 microsecond'));
  update api_keys set expires_at = v_until where id = k.id;

  return query select v_new.api_key_id, v_new.secret, v_new.prefix, v_new.capabilities, v_new.expires_at, k.id, v_until;
end;
$$;

comment on function rotate_api_key(uuid, interval) is
  'Replaces a key without a gap: issues a new key with its name, organisation and capabilities, for the same lifetime, acting as the person who rotates it (members.manage, holding what it carries), returns the new secret once, and keeps the old key valid for the overlap (one day by default, never longer than it was), after which it is refused as api_key_expired. Refusals: api_key_unknown, api_key_revoked, api_key_expired, api_key_rotated, api_key_overlap_invalid, and those of create_api_key().';

revoke all on function rotate_api_key(uuid, interval), list_api_keys(uuid) from public;
grant execute on function rotate_api_key(uuid, interval), list_api_keys(uuid) to authenticated, service_role;
