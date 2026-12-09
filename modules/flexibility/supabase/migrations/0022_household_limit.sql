-- Nexgen OS — module `flexibility` 0.22.0: a household sets what its
-- devices give, and every order respects it (decision 0058).
--
-- Of the four layers of limits on what a device gives — what it declares,
-- what its household allows, what the offer allows of it, what the market
-- may ask — the first was `flexibility.devices`, the third
-- `offer_devices.max_kw`, the fourth the volume of the offer (0.21.0). The
-- second was missing: a household could not say « my battery gives 2 kW at
-- most », nor « nothing from today », without asking whoever pools it.
--
-- Now a household says it on its device, with the consent it already gives
-- and withdraws: two attribute types of the core, published by the module,
-- `flexibility_household_up_kw` and `flexibility_household_down_kw`, kW,
-- zero or more, written with `account.consent` — the capability the account
-- of a participant holds — as well as `data.write`. A change is dated: the
-- attribute's period (`valid_from`, `valid_to`), history kept by closing a
-- period and opening the next. Zero gives nothing; no attribute leaves what
-- the device declares and the offer allows.
--
--   * `flexibility.household_kw(device, direction, start, end)`: the lowest
--     power the household allows over the period, kW, null when it says
--     nothing; at an instant when the end is left out;
--   * `flexibility.offer_device_kw(offer, device, start, end)`: what an
--     offer may ask of one of its devices, the lesser of the three layers it
--     reads — what the offer allows, what the device declares, what its
--     household allows. The one place this lesser is taken: the order split
--     (`activate_offer()`), the forecast (`offer_forecast()`) and the
--     capacity (`offer_capacity()`, now) read it, where each wrote its own;
--   * every activation of the device, under an offer or not, that asks more
--     than its household allows over its period is refused
--     `household_limit_exceeded` (`flexibility.activations_household()`).
--
-- No table, no column: the limit is written once, by the household, on its
-- device, as an attribute of the core (decision 0065).

set search_path = nexgen, extensions;

insert into attribute_types (code, name, description, datatype, quantity_code, minimum, maximum, applies_to, published_by, written_with) values
  ('flexibility_household_up_kw', 'Flexibility upwards the household allows',
   'The most power the household allows its device to be asked above its operating point, kW, zero for nothing, over the period of the attribute; written by the account of the participant (account.consent). Read by flexibility.household_kw().',
   'number', 'power', 0, null, '{device}', 'flexibility', 'account.consent'),
  ('flexibility_household_down_kw', 'Flexibility downwards the household allows',
   'The most power the household allows its device to be asked below its operating point, kW, zero for nothing, over the period of the attribute; written by the account of the participant (account.consent). Read by flexibility.household_kw().',
   'number', 'power', 0, null, '{device}', 'flexibility', 'account.consent');

create or replace function flexibility.household_kw(
  p_device_id  uuid,
  p_direction  text,
  p_start_at   timestamptz,
  p_end_at     timestamptz default null
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select min((a.value #>> '{}')::numeric)
    from attributes a
   where a.object_kind = 'device'
     and a.object_id = p_device_id
     and a.attribute_type = case p_direction when 'up' then 'flexibility_household_up_kw'
                                             when 'down' then 'flexibility_household_down_kw' end
     and (a.valid_from is null or a.valid_from < coalesce(p_end_at, p_start_at + interval '1 microsecond'))
     and (a.valid_to is null or a.valid_to > p_start_at);
$$;

comment on function flexibility.household_kw(uuid, text, timestamptz, timestamptz) is
  'The most power the household of a device allows it to be asked in a direction (up or down) from a start to an end, kW: the lowest of its attributes flexibility_household_up_kw or flexibility_household_down_kw that hold over the period, at the start alone when the end is left out; zero gives nothing; null when the household says nothing. Read each time from the attributes the person reads, stored nowhere.';

grant execute on function flexibility.household_kw(uuid, text, timestamptz, timestamptz) to authenticated, service_role;

create or replace function flexibility.offer_device_kw(
  p_offer_id   uuid,
  p_device_id  uuid,
  p_start_at   timestamptz,
  p_end_at     timestamptz default null
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select least(od.max_kw,
               case o.direction when 'up' then fd.power_up_kw else fd.power_down_kw end,
               flexibility.household_kw(od.device_id, o.direction, p_start_at, p_end_at))
    from flexibility.offers o
    join flexibility.offer_devices od on od.offer_id = o.id
    join flexibility.devices fd on fd.id = od.device_id
   where o.id = p_offer_id
     and od.device_id = p_device_id;
$$;

comment on function flexibility.offer_device_kw(uuid, uuid, timestamptz, timestamptz) is
  'What an offer may ask of one of the devices it pools from a start to an end, kW, in the direction of the offer: the lesser of what the offer allows of it (offer_devices.max_kw), what the device declares in that direction (power_up_kw or power_down_kw) and what its household allows over the period (flexibility.household_kw()), at the start alone when the end is left out; null when none of the three says, or when the offer does not pool the device. The one place this lesser is taken, read by activate_offer(), offer_forecast() and offer_capacity(). Read each time, stored nowhere.';

grant execute on function flexibility.offer_device_kw(uuid, uuid, timestamptz, timestamptz) to authenticated, service_role;

-- Every activation of a device, under an offer or not, within what its
-- household allows. Run as the module: the party an offer is made to never
-- reads a household, and its orders are held to the household all the same.
create or replace function flexibility.activations_household()
returns trigger
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_limit  numeric := flexibility.household_kw(new.device_id, new.direction, new.start_at, new.end_at);
begin
  if v_limit is not null and new.requested_kw > v_limit then
    raise exception 'household_limit_exceeded: % kW asked % of % from % to %, its household allows % kW',
      new.requested_kw, new.direction, new.device_id, new.start_at, new.end_at, v_limit
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_household() is
  'BEFORE INSERT / UPDATE on activations: an activation, under an offer or not, that asks of its device more than its household allows in its direction over its period (flexibility.household_kw()) is refused household_limit_exceeded, with the power asked and the limit. Zero refuses any activation; no attribute refuses none.';

create trigger activations_household before insert or update of device_id, direction, start_at, end_at, requested_kw
  on flexibility.activations for each row execute function flexibility.activations_household();

-- The lesser of the three layers, read in one place.
create or replace function flexibility.offer_capacity(p_offer_id uuid)
returns table (offer_id uuid, direction text, devices integer, capacity_kw numeric, volume_kw numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  perform flexibility.offer_read(p_offer_id);
  return query
  select o.id, o.direction, count(od.device_id)::integer,
         case when bool_and(od.device_id is null or flexibility.offer_device_kw(o.id, od.device_id, now()) is not null)
              then coalesce(sum(flexibility.offer_device_kw(o.id, od.device_id, now())), 0)
         end,
         o.volume_kw
    from flexibility.offers o
    left join flexibility.offer_devices od on od.offer_id = o.id
   where o.id = p_offer_id
   group by o.id, o.direction, o.volume_kw;
end;
$$;

comment on function flexibility.offer_capacity(uuid) is
  'The power an offer can give in its direction now, kW: the sum over the devices it pools of what the offer may ask of each (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what the device declares in that direction and what its household allows now); null when one device says none of the three; zero without a device. With the number of devices and the volume offered. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read).';

create or replace function flexibility.offer_forecast(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (bucket timestamptz, devices integer, capacity_kw numeric, asked_kw numeric,
               available_kw numeric, available_kwh numeric, cumulative_kwh numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  o := flexibility.offer_read(p_offer_id);
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (o.window_end - o.window_start))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the window of offer % from % to %', p_step, o.id, o.window_start, o.window_end
      using errcode = 'invalid_parameter_value';
  end if;

  return query
  with buckets as (
    select b from generate_series(o.window_start, o.window_end - p_step, p_step) b
  ),
  part as (
    -- What each device that takes part in the bucket can give, and what is already asked of it.
    select bk.b,
           flexibility.offer_device_kw(o.id, od.device_id, bk.b, bk.b + p_step) cap,
           coalesce((select sum(a.requested_kw
                                * extract(epoch from (least(a.end_at, bk.b + p_step) - greatest(a.start_at, bk.b)))::numeric
                                / extract(epoch from p_step)::numeric)
                       from flexibility.activations a
                       left join actions.actions c on c.id = a.command_id
                      where a.device_id = od.device_id
                        and a.direction = o.direction
                        and a.start_at < bk.b + p_step and a.end_at > bk.b
                        and coalesce(c.status, 'proposed') not in ('dismissed', 'failed')), 0) asked
      from buckets bk
      cross join flexibility.offer_devices od
     where od.offer_id = o.id
       and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, bk.b, bk.b + p_step))
  ),
  sums as (
    select bk.b,
           count(p.b)::integer n,
           case when bool_or(p.b is not null and p.cap is null) then null else coalesce(sum(p.cap), 0) end cap,
           coalesce(sum(p.asked), 0) asked,
           case when bool_or(p.b is not null and p.cap is null) then null else coalesce(sum(greatest(p.cap - p.asked, 0)), 0) end avail
      from buckets bk
      left join part p on p.b = bk.b
     group by bk.b
  )
  select s.b, s.n, s.cap, s.asked, s.avail,
         s.avail * extract(epoch from p_step)::numeric / 3600,
         case when bool_and(s.avail is not null) over w
              then sum(s.avail * extract(epoch from p_step)::numeric / 3600) over w end
    from sums s
  window w as (order by s.b)
   order by s.b;
end;
$$;

comment on function flexibility.offer_forecast(uuid, interval) is
  'The flexibility an offer can still give over its window, bucket by bucket of the step (15 minutes by default, dated at its start, UTC): the devices of the offer that take part in the bucket (their participant and each group up to the one that offers, flexibility.participation_gaps()), the power they can give in the direction of the offer (kW, flexibility.offer_device_kw() over the bucket: the lesser of offer_devices.max_kw, what each declares and what its household allows), the power already asked of them in that direction over the bucket (kW, its mean, under any offer or none; an activation whose command was dismissed or failed holds nothing), the power still available (kW, device by device, never below zero), its energy over the bucket (kWh) and the energy cumulated from the start of the window (kWh). Null where a device says neither what it can give, nor what the offer allows of it, nor what its household allows, and in the cumulated energy from there on. A forecast, not a limit: read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), step_unsupported (a step of a day or more, or one that does not divide the window), and time_zone_required (a period without a time zone).';

create or replace function flexibility.activate_offer(
  p_offer_id        uuid,
  p_start_at        timestamptz,
  p_end_at          timestamptz,
  p_requested_kw    numeric,
  p_requested_by    uuid default null,
  p_requested_role  text default null,
  p_external_ref    text default null,
  p_source          text default 'person'
)
returns table (activation_id uuid, device_id uuid, requested_kw numeric)
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o            flexibility.offers%rowtype;
  v_ids        uuid[];
  v_caps       numeric[];
  v_steps      numeric[];
  v_total      numeric;
  v_undecided  boolean;
  v_left_kw    numeric := p_requested_kw;
  v_left_cap   numeric;
  v_share      numeric;
  v_asked      numeric;
begin
  o := flexibility.offer_read(p_offer_id);
  if not (caller_bypasses_rls()
          or row_has_capability(o.organisation_id, null, o.participant_id, 'data.write')
          or row_has_capability(o.organisation_id, null, o.participant_id, 'flexibility.order')) then
    raise exception 'not_allowed: an order on offer % is asked with data.write or flexibility.order', o.id
      using errcode = 'insufficient_privilege';
  end if;
  if o.status <> 'accepted' then
    raise exception 'offer_not_accepted: % is %', o.id, o.status using errcode = 'check_violation';
  end if;
  if p_start_at is null or p_end_at is null or p_end_at <= p_start_at then
    raise exception 'activation_period_invalid: from % to %', p_start_at, p_end_at using errcode = 'invalid_parameter_value';
  end if;

  -- What each device that takes part can give over the period: the lesser
  -- of what the offer allows of it, what it declares in the direction of the
  -- offer and what its household allows (flexibility.offer_device_kw()); the
  -- devices with a step first, so that the ones without absorb the rounding.
  select coalesce(sum(t.cap), 0), bool_or(t.cap is null),
         array_agg(t.id order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.cap order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.step order by t.step desc nulls last, t.cap desc, t.id)
    into v_total, v_undecided, v_ids, v_caps, v_steps
    from (select od.device_id id,
                 flexibility.offer_device_kw(o.id, od.device_id, p_start_at, p_end_at) cap,
                 fd.min_step_kw step
            from flexibility.offer_devices od
            join flexibility.devices fd on fd.id = od.device_id
           where od.offer_id = o.id
             and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, p_start_at, p_end_at))) t;

  if v_undecided then
    raise exception 'offer_capacity_undecided: a device of offer % says neither what it can give %, nor what the offer allows of it, nor what its household allows', o.id, o.direction
      using errcode = 'check_violation';
  end if;
  if p_requested_kw is null or p_requested_kw <= 0 or p_requested_kw > v_total then
    raise exception 'activation_power_invalid: % kW asked, the devices of offer % that take part can give % kW %', p_requested_kw, o.id, v_total, o.direction
      using errcode = 'check_violation';
  end if;
  -- The volume of the offer, for the whole order at once: what is already
  -- asked under it over the period, and this order, never more.
  perform pg_advisory_xact_lock(hashtextextended('flexibility.offers:' || o.id::text, 0));
  v_asked := flexibility.offer_asked_kw(o.id, p_start_at, p_end_at);
  if v_asked + p_requested_kw > o.volume_kw then
    raise exception 'offer_volume_exceeded: % kW asked of offer % from % to %, % kW already asked of the % kW it offers',
      p_requested_kw, o.id, p_start_at, p_end_at, v_asked, o.volume_kw
      using errcode = 'check_violation';
  end if;

  v_left_cap := v_total;
  for i in 1 .. coalesce(array_length(v_ids, 1), 0) loop
    continue when v_caps[i] = 0;
    -- Pro rata to what is left, rounded down to the watt and to the step of the device.
    v_share := least(v_caps[i], floor(v_left_kw * v_caps[i] / v_left_cap * 1000) / 1000);
    if v_steps[i] > 0 then
      v_share := floor(v_share / v_steps[i]) * v_steps[i];
    end if;
    v_left_cap := v_left_cap - v_caps[i];
    if v_share > 0 then
      activation_id := flexibility.activate(v_ids[i], o.direction, p_start_at, p_end_at, v_share,
                                            p_requested_by, p_requested_role, p_external_ref, p_source, o.id);
      device_id := v_ids[i];
      requested_kw := v_share;
      v_left_kw := v_left_kw - v_share;
      return next;
    end if;
  end loop;

  if v_left_kw > 0 then
    raise exception 'activation_step_invalid: % kW of the % kW asked of offer % fall between the steps of its devices', v_left_kw, p_requested_kw, o.id
      using errcode = 'check_violation';
  end if;
end;
$$;

comment on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) is
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days can give over the period (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what it declares and what its household allows), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give, nor what the offer allows of it, nor what its household allows), activation_power_invalid (more than the devices that take part can give), offer_volume_exceeded (more, with what is already asked under the offer at the same instant, than the volume it offers; flexibility.offer_asked_kw()), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;


update modules
   set version = '0.22.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
