-- Nexgen OS — core: a key delegated to one participant, for the app of a final customer.
--
-- A supplier, a community or an integrator gives each of its customers an app
-- that reads their own meters and series. The app runs on a phone or behind
-- the integrator's server; a key of the whole organisation in it would reach
-- every participant. Developer platforms give a token delegated to one end
-- user for that.
--
-- So a key may be delegated to one participant of its organisation:
--
--   * `delegate_api_key(key, participant)` sets it, as an owner of the
--     organisation (members.manage), signed in; a null participant lifts the
--     delegation. A key is never wider than its issuer, and a delegated key
--     is narrower still;
--   * `use_api_key()` puts the participant in the claims of the transaction,
--     and `row_has_capability()` answers only for a row of that participant
--     or of a participant it groups: the organisation's other participants,
--     its projects and its keys stay out of reach;
--   * a rotation carries the delegation to the new key, and
--     `list_api_keys()` returns it.
--
-- The participant is one column of the key, read by `use_api_key()`,
-- `rotate_api_key()` and `list_api_keys()`: no table of tokens beside the
-- table of keys.

set search_path = nexgen, extensions;

alter table api_keys
  add column participant_id uuid references participants(id) on delete cascade;

comment on column api_keys.participant_id is
  'The participant the key is delegated to, null for the whole organisation. Set by delegate_api_key(); the key then reaches the rows of that participant and of the participants it groups only.';

create index api_keys_participant_idx on api_keys (participant_id) where participant_id is not null;

grant select (participant_id) on api_keys to authenticated;

-- The list shows the delegation; its answer gains a column, so it is recreated.
drop function list_api_keys(uuid);

create function list_api_keys(p_organisation_id uuid)
returns table (id uuid, name text, prefix text, capabilities text[], created_by uuid, created_at timestamptz,
               expires_at timestamptz, last_used_at timestamptz, revoked_at timestamptz, replaces uuid,
               allowed_networks cidr[], participant_id uuid)
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select k.id, k.name, k.prefix, k.capabilities, k.created_by, k.created_at, k.expires_at, k.last_used_at, k.revoked_at,
         k.replaces, k.allowed_networks, k.participant_id
    from api_keys k
   where k.organisation_id = p_organisation_id
   order by k.created_at desc;
$$;

comment on function list_api_keys(uuid) is
  'The keys of an organisation, as whoever holds members.manage sees them: never the secret, never its hash. replaces names the key a rotation replaced, allowed_networks where the key is used from (null for anywhere), participant_id the participant it is delegated to (null for the whole organisation).';

create or replace function delegate_api_key(p_api_key_id uuid, p_participant_id uuid)
returns table (id uuid, prefix text, participant_id uuid)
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
  if p_participant_id is not null
     and not exists (select 1 from participants p where p.id = p_participant_id and p.organisation_id = v_org) then
    raise exception 'api_key_participant_outside: the participant % is not one of the organisation the key was issued on', p_participant_id
      using errcode = '42501';
  end if;
  return query
    update api_keys k
       set participant_id = p_participant_id
     where k.id = p_api_key_id
    returning k.id, k.prefix, k.participant_id;
end;
$$;

comment on function delegate_api_key(uuid, uuid) is
  'Delegates a key to one participant of its organisation, as whoever holds members.manage on it, so that it reaches the rows of that participant and of the participants it groups only; a null participant lifts the delegation. Refusals: api_key_unknown, not_allowed, api_key_participant_outside.';

-- The rotation carries the delegation to the new key.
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

  update api_keys set replaces = k.id, allowed_networks = k.allowed_networks, participant_id = k.participant_id where id = v_new.api_key_id;

  v_until := least(coalesce(k.expires_at, 'infinity'::timestamptz), greatest(now() + p_overlap, k.created_at + interval '1 microsecond'));
  update api_keys set expires_at = v_until where id = k.id;

  return query select v_new.api_key_id, v_new.secret, v_new.prefix, v_new.capabilities, v_new.expires_at, k.id, v_until;
end;
$$;


-- The participant of a delegated key joins the claims of the transaction.
create or replace function use_api_key(p_secret text, p_address inet default null)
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
  perform set_config('request.jwt.claims', (jsonb_build_object(
    'sub', k.created_by, 'role', 'authenticated',
    'api_key_id', k.id, 'api_key_organisation', k.organisation_id, 'api_key_capabilities', to_jsonb(k.capabilities)
  ) || case when k.participant_id is null then '{}'::jsonb
            else jsonb_build_object('api_key_participant', k.participant_id) end)::text, true);
  if not exists (select 1 from unnest(k.capabilities) c where c not like '%.read') then
    perform set_config('transaction_read_only', 'on', true);
  end if;
  return query select k.id, k.organisation_id, k.created_by, k.capabilities;
end;
$$;

comment on function use_api_key(text, inet) is
  'Presents a key for the rest of the transaction, from the address of the client the surface gives: refuses an unknown, revoked or expired key, a key restricted to networks the address is not in or used where no address is known, and one whose issuer left (api_key_unknown, api_key_revoked, api_key_expired, api_key_address_refused, api_key_address_unknown, api_key_issuer_left), records the use, puts the issuer in the claims (auth.uid() is that person, within the key''s organisation, and within its participant when it is delegated to one), and makes the transaction read only for a key that holds only .read capabilities.';

-- A delegated key answers only for the rows of its participant.
create or replace function row_has_capability(
  p_organisation_id uuid,
  p_project_id      uuid,
  p_participant_id  uuid,
  p_capability      text
)
returns boolean
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_user   uuid := auth.uid();
  v_claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if v_user is null or p_capability is null then
    return false;
  end if;
  if v_claims ? 'api_key_organisation' then
    if (v_claims ->> 'api_key_organisation')::uuid is distinct from p_organisation_id
       or not coalesce(v_claims -> 'api_key_capabilities' ? p_capability, false) then
      return false;
    end if;
    -- A key delegated to a participant reaches the rows of that participant
    -- and of the participants it groups, nothing of the organisation around.
    if v_claims ? 'api_key_participant' and (p_participant_id is null or not exists (
         with recursive up as (
           select p.id, p.parent_id from participants p where p.id = p_participant_id
           union all
           select p.id, p.parent_id from participants p join up on p.id = up.parent_id
         )
         select 1 from up where up.id = (v_claims ->> 'api_key_participant')::uuid)) then
      return false;
    end if;
  end if;
  if exists (select 1 from organisation_members m
               join role_capabilities rc on rc.role = m.role::text and rc.capability = p_capability
              where m.organisation_id = p_organisation_id and m.user_id = v_user) then
    return true;
  end if;
  if p_project_id is not null and exists (
       select 1 from project_shares s
         join role_capabilities rc on rc.role = s.role and rc.capability = p_capability
        where s.project_id = p_project_id and s.user_id = v_user) then
    return true;
  end if;
  if p_participant_id is not null
     and exists (select 1 from role_capabilities rc where rc.role = 'participant' and rc.capability = p_capability) then
    return exists (
      with recursive up as (
        select p.id, p.parent_id, p.user_id from participants p where p.id = p_participant_id
        union all
        select p.id, p.parent_id, p.user_id from participants p join up on p.id = up.parent_id
      )
      select 1 from up where up.user_id = v_user);
  end if;
  return false;
end;
$$;

comment on function row_has_capability(uuid, uuid, uuid, text) is
  'Whether the signed-in user holds a capability on a row of an organisation, of a project (null when none) and of a participant (null when none): as a member of the organisation, as a person the project is shared with, or as the account of the participant or of a group it is part of. A key presented in the transaction narrows it to its organisation and its list, and a key delegated to a participant to the rows of that participant and of the participants it groups. False, never null.';

revoke all on function delegate_api_key(uuid, uuid), list_api_keys(uuid) from public;
grant execute on function delegate_api_key(uuid, uuid), list_api_keys(uuid) to authenticated, service_role;
