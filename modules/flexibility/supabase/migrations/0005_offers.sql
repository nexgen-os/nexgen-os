-- Nexgen OS — module `flexibility` 0.5.0: an offer pools devices for a
-- product in a window (decision 0058).
--
-- A product is what a market buys of a flexible device — a balancing
-- reserve, a congestion service — and what a country decides of it is data
-- of its pack: `flexibility.products`, a vocabulary the packs write, with
-- its country, its direction when it has only one, its minimum volume and
-- its source. No product is written in code.
--
-- An offer belongs to a participant (the place that offers) and lists its
-- devices; it names its product, its direction, its window, its volume and
-- its price per MWh. The currency of the price is the currency of the
-- country of its product, read from `countries`: it is written once, there.
-- An activation may name the offer it is asked under; it is then checked
-- against it — accepted, the same direction, inside the window, on one of
-- its devices.

set search_path = nexgen, extensions;

create table flexibility.products (
  code           text primary key,
  country        char(2) not null references countries(code),
  name           text not null,
  -- up or down when the product buys only one; null when it buys both.
  direction      text,
  -- The smallest volume an offer may carry, kW.
  min_volume_kw  numeric(12, 3),
  source_code    text not null references sources(code),
  reference      text not null,
  published_by   text not null,
  constraint products_code_format check (code ~ '^[a-z][a-z0-9_]*$'),
  constraint products_direction check (direction is null or direction in ('up', 'down')),
  constraint products_min_volume check (min_volume_kw is null or min_volume_kw > 0)
);

comment on table flexibility.products is
  'The products a market buys of a flexible device, as the pack of their country publishes them, each with its source: its direction when it buys only one, the smallest volume an offer may carry (kW). A vocabulary, read by everyone signed in.';

alter table flexibility.products enable row level security;
create policy flexibility_products_read on flexibility.products for select to authenticated using (true);
grant select on flexibility.products to authenticated;
grant select, insert, update, delete on flexibility.products to service_role;

create table flexibility.offers (
  id               uuid primary key default gen_random_uuid(),
  -- Copied from the participant by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  participant_id   uuid not null references participants(id) on delete cascade,
  product_code     text not null references flexibility.products(code),
  direction        text not null,
  -- The start of the first interval and the end of the last, UTC.
  window_start     timestamptz not null,
  window_end       timestamptz not null,
  volume_kw        numeric(12, 3) not null,
  -- In the currency of the country of the product.
  price_per_mwh    numeric(14, 4),
  -- The party it is offered to, as a contact of the core; its market role
  -- is `grid`'s to say (`grid.market_parties`).
  contact_id       uuid references contacts(id) on delete set null,
  status           text not null default 'draft',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint offers_direction check (direction in ('up', 'down')),
  constraint offers_window check (window_end > window_start),
  constraint offers_volume_positive check (volume_kw > 0),
  constraint offers_price check (price_per_mwh is null or price_per_mwh >= 0),
  constraint offers_status check (status in ('draft', 'submitted', 'accepted', 'rejected', 'withdrawn', 'expired'))
);

comment on table flexibility.offers is
  'An offer of a participant for a product of its pack (flexibility.products): its direction, its window (UTC), its volume (kW), its price per MWh in the currency of the country of the product, the party it is offered to as a contact, and its status (draft, submitted, accepted, rejected, withdrawn, expired). Its devices are in flexibility.offer_devices.';

create index offers_participant_idx on flexibility.offers (participant_id, window_start);
create index offers_organisation_idx on flexibility.offers (organisation_id);

create or replace function flexibility.offers_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  p flexibility.products%rowtype;
begin
  new.organisation_id := (select organisation_id from participants where id = new.participant_id);
  select * into p from flexibility.products where code = new.product_code;
  if not found then
    -- The foreign key refuses an unknown product.
    return new;
  end if;
  if p.country is distinct from country_of('participant', new.participant_id) then
    raise exception 'offer_product_country: % is a product of %, the participant is in %',
      new.product_code, p.country, country_of('participant', new.participant_id) using errcode = 'check_violation';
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
  'BEFORE INSERT / UPDATE on offers: copies the organisation of the participant, and refuses offer_product_country (a product of another country than the participant''s), offer_direction_invalid (a direction the product does not buy), offer_volume_invalid (less than the minimum volume of the product).';

create trigger offers_check before insert or update of participant_id, product_code, direction, volume_kw on flexibility.offers
  for each row execute function flexibility.offers_check();
create trigger offers_set_updated_at before update on flexibility.offers
  for each row execute function set_updated_at();
call secure_table('flexibility.offers', null, 'participant_id');

create table flexibility.offer_devices (
  offer_id         uuid not null references flexibility.offers(id) on delete cascade,
  device_id        uuid not null references flexibility.devices(id) on delete cascade,
  -- Copied from the offer by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  primary key (offer_id, device_id)
);

comment on table flexibility.offer_devices is
  'The flexible devices an offer pools, each a device of the participant that offers.';

create index offer_devices_device_idx on flexibility.offer_devices (device_id);

create or replace function flexibility.offer_devices_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o flexibility.offers%rowtype;
begin
  select * into o from flexibility.offers where id = new.offer_id;
  if participant_of('device', new.device_id) is distinct from o.participant_id then
    raise exception 'offer_device_foreign: % is not a device of the participant of offer %', new.device_id, new.offer_id using errcode = 'check_violation';
  end if;
  new.organisation_id := o.organisation_id;
  return new;
end;
$$;

comment on function flexibility.offer_devices_check() is
  'BEFORE INSERT / UPDATE on offer_devices: copies the organisation of the offer and refuses offer_device_foreign, a device of another participant than the one that offers.';

create trigger offer_devices_check before insert or update on flexibility.offer_devices
  for each row execute function flexibility.offer_devices_check();
call secure_table('flexibility.offer_devices', null, 'participant_of(''device'', device_id)');

-- ---------------------------------------------------------------------------
-- An activation under an offer.
-- ---------------------------------------------------------------------------

alter table flexibility.activations
  add column offer_id uuid references flexibility.offers(id) on delete set null;

comment on column flexibility.activations.offer_id is
  'The offer the activation is asked under, or null for an activation outside an offer.';

create index activations_offer_idx on flexibility.activations (offer_id);

create or replace function flexibility.activations_offer()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o flexibility.offers%rowtype;
begin
  if new.offer_id is null then
    return new;
  end if;
  select * into o from flexibility.offers where id = new.offer_id;
  if not found or o.status <> 'accepted' then
    raise exception 'offer_not_accepted: % is %', new.offer_id, coalesce(o.status, 'not found') using errcode = 'check_violation';
  end if;
  if not exists (select 1 from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id)
     or new.direction <> o.direction
     or new.start_at < o.window_start or new.end_at > o.window_end then
    raise exception 'activation_outside_offer: % % from % to % on %, the offer is % from % to %',
      new.requested_kw, new.direction, new.start_at, new.end_at, new.device_id, o.direction, o.window_start, o.window_end
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_offer() is
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, and activation_outside_offer unless it asks one of its devices, in its direction, inside its window.';

create trigger activations_offer before insert or update of offer_id, device_id, direction, start_at, end_at on flexibility.activations
  for each row execute function flexibility.activations_offer();

-- activate() takes the offer, last and optional.
drop function flexibility.activate(uuid, text, timestamptz, timestamptz, numeric, uuid, text, text, text);

create or replace function flexibility.activate(
  p_device_id       uuid,
  p_direction       text,
  p_start_at        timestamptz,
  p_end_at          timestamptz,
  p_requested_kw    numeric,
  p_requested_by    uuid default null,
  p_requested_role  text default null,
  p_external_ref    text default null,
  p_source          text default 'person',
  p_offer_id        uuid default null
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d         flexibility.devices%rowtype;
  v_cap     numeric;
  v_length  interval := p_end_at - p_start_at;
  v_id      uuid := gen_random_uuid();
  v_series  uuid;
  v_action  uuid;
begin
  select * into d from flexibility.devices where id = p_device_id;
  if not found then
    raise exception 'device_not_flexible: % has no row in flexibility.devices', p_device_id using errcode = 'no_data_found';
  end if;
  if to_regprocedure('actions.command(uuid, double precision, timestamptz, text, text, text, uuid)') is null then
    raise exception 'module_required: an activation is a command of the actions module, which is not installed' using errcode = 'undefined_function';
  end if;
  if p_direction is null or p_direction not in ('up', 'down') then
    raise exception 'direction_invalid: %', p_direction using errcode = 'invalid_parameter_value';
  end if;
  if p_start_at is null or p_end_at is null or p_end_at <= p_start_at then
    raise exception 'activation_period_invalid: from % to %', p_start_at, p_end_at using errcode = 'invalid_parameter_value';
  end if;
  if (d.min_duration is not null and v_length < d.min_duration) or (d.max_duration is not null and v_length > d.max_duration) then
    raise exception 'activation_duration_invalid: % outside % to %', v_length, d.min_duration, d.max_duration using errcode = 'check_violation';
  end if;
  v_cap := case p_direction when 'up' then d.power_up_kw else d.power_down_kw end;
  if p_requested_kw is null or p_requested_kw <= 0 or (v_cap is not null and p_requested_kw > v_cap) then
    raise exception 'activation_power_invalid: % kW asked, % kW % at most', p_requested_kw, v_cap, p_direction using errcode = 'check_violation';
  end if;
  if d.min_step_kw is not null and mod(p_requested_kw, d.min_step_kw) <> 0 then
    raise exception 'activation_step_invalid: % kW is not a multiple of % kW', p_requested_kw, d.min_step_kw using errcode = 'check_violation';
  end if;

  insert into flexibility.activations (id, device_id, direction, start_at, end_at, requested_kw, requested_by, requested_role, external_ref, offer_id)
  values (v_id, p_device_id, p_direction, p_start_at, p_end_at, p_requested_kw, p_requested_by, p_requested_role, p_external_ref, p_offer_id);

  v_series := series_ensure('device', p_device_id, 'power', 'setpoint', 'instant',
                            null, p_device_id, null, null, 'flexibility setpoint');
  v_action := actions.command(v_series, p_requested_kw::double precision, p_start_at,
                              format('Flexibility activation: %s kW %s from %s to %s', p_requested_kw, p_direction, p_start_at, p_end_at),
                              p_source, 'flexibility.activations:' || v_id);
  update flexibility.activations set command_id = v_action where id = v_id;
  return v_id;
end;
$$;

comment on function flexibility.activate(uuid, text, timestamptz, timestamptz, numeric, uuid, text, text, text, uuid) is
  'An activation of a flexible device: its direction (up or down), its start and end, the power asked (kW), who asked, in which role, with which reference, and the offer it is asked under, if any. Checked against what the device declares (power up or down, minimum step, shortest and longest activation) and against its offer (accepted, one of its devices, its direction, inside its window), kept in flexibility.activations, and carried out as a command of the actions module on the setpoint series of power of the device at its start (actions.command(), source ref flexibility.activations:<id>). Refuses device_not_flexible, module_required, direction_invalid, activation_period_invalid, activation_duration_invalid, activation_power_invalid, activation_step_invalid, offer_not_accepted, activation_outside_offer, and what actions.command() refuses. Returns its id.';

grant execute on function flexibility.activate(uuid, text, timestamptz, timestamptz, numeric, uuid, text, text, text, uuid) to authenticated, service_role;

update modules
   set version = '0.5.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant for a product of its pack in a window, the activations asked of them, each carried out as a command, and what each delivered against a named baseline.'
 where code = 'flexibility';
