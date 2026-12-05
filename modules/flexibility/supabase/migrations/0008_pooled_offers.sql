-- Nexgen OS — module `flexibility` 0.8.0: an offer of a group pools the
-- devices of the participants it groups (decision 0058).
--
-- A single household is far below the smallest volume a market buys. An
-- aggregator pools the flexibility of many: the households of a supplier, the
-- buildings of a campus. The core already says what pools participants: a
-- participant without a place groups others of the same project
-- (`participants.parent_id`), and carries no meter and no device. The pool is
-- that group, nothing else: an offer made by a group lists devices of the
-- participants it groups, at any depth, and an activation asked under that
-- offer is asked of one of them, as for any offer. No table is added; who is
-- in the pool is written once, on the participant.
--
-- A group has no place, hence no country of its own: the country of an offer
-- is the country of its participant, or, for a group, the country of its
-- project, whose rules apply to every participant it holds. Each device an
-- offer pools is in the country of the product.

set search_path = nexgen, extensions;

-- The country whose products a participant may offer: its own, or for a
-- group the country of its project.
create or replace function flexibility.offer_country(p_participant_id uuid)
returns char(2)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select coalesce(p.country, j.country)
    from participants p join projects j on j.id = p.project_id
   where p.id = p_participant_id;
$$;

comment on function flexibility.offer_country(uuid) is
  'The country whose products a participant may offer: the country of its place, or for a group, which has no place, the country of its project.';

grant execute on function flexibility.offer_country(uuid) to authenticated, service_role;

create or replace function flexibility.offers_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  p          flexibility.products%rowtype;
  v_country  char(2);
begin
  new.organisation_id := (select organisation_id from participants where id = new.participant_id);
  select * into p from flexibility.products where code = new.product_code;
  if not found then
    -- The foreign key refuses an unknown product.
    return new;
  end if;
  v_country := flexibility.offer_country(new.participant_id);
  if p.country is distinct from v_country then
    raise exception 'offer_product_country: % is a product of %, the participant is in %',
      new.product_code, p.country, v_country using errcode = 'check_violation';
  end if;
  if p.direction is not null and p.direction <> new.direction then
    raise exception 'offer_direction_invalid: % buys %, the offer is %', new.product_code, p.direction, new.direction using errcode = 'check_violation';
  end if;
  if p.min_volume_kw is not null and new.volume_kw < p.min_volume_kw then
    raise exception 'offer_volume_invalid: % kW offered, % asks % kW at least', new.volume_kw, new.product_code, p.min_volume_kw using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.offers_check() is
  'BEFORE INSERT / UPDATE on offers: copies the organisation of the participant, and refuses offer_product_country (a product of another country than the participant''s, or for a group its project''s: flexibility.offer_country()), offer_direction_invalid (a direction the product does not buy), offer_volume_invalid (less than the minimum volume of the product).';

create or replace function flexibility.offer_devices_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o          flexibility.offers%rowtype;
  v_owner    uuid := participant_of('device', new.device_id);
  v_country  char(2);
begin
  select * into o from flexibility.offers where id = new.offer_id;
  -- The participant that offers, or one it groups, at any depth.
  if not exists (
    with recursive down as (
      select id from participants where id = o.participant_id
      union all
      select p.id from participants p join down on p.parent_id = down.id
    )
    select 1 from down where id = v_owner
  ) then
    raise exception 'offer_device_foreign: % is not a device of the participant of offer % nor of a participant it groups', new.device_id, new.offer_id
      using errcode = 'check_violation';
  end if;
  v_country := (select country from flexibility.products where code = o.product_code);
  if country_of('device', new.device_id) is distinct from v_country then
    raise exception 'offer_product_country: % is a product of %, the device % is in %',
      o.product_code, v_country, new.device_id, country_of('device', new.device_id) using errcode = 'check_violation';
  end if;
  new.organisation_id := o.organisation_id;
  return new;
end;
$$;

comment on function flexibility.offer_devices_check() is
  'BEFORE INSERT / UPDATE on offer_devices: copies the organisation of the offer and refuses offer_device_foreign, a device neither of the participant that offers nor of a participant it groups, and offer_product_country, a device outside the country of the product.';

update modules
   set version = '0.8.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, for a product of its pack in a window, the activations asked of them, each carried out as a command, what each delivered against a named baseline and was paid, and what they gave month by month.'
 where code = 'flexibility';
