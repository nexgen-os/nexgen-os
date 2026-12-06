-- Nexgen OS — module `flexibility` 0.14.0: one order on an offer, split over
-- the devices it pools (decision 0058).
--
-- The party an offer is made to asks a pool for a power, never a household:
-- 4 kW less offtake from 18:00 to 18:30. Whoever operates the pool turns that
-- order into one activation per device, each within what the offer allows of
-- it and what it declares, and only of the households that take part on
-- those days. `flexibility.activate_offer()` does it in one transaction,
-- each activation through `flexibility.activate()` and so each carried out
-- as a command: the order is given in full or not at all.
--
-- The split is pro rata to what each device can give (the same lesser of
-- `offer_devices.max_kw` and what the device declares as
-- `flexibility.offer_capacity()`), each share rounded down to the minimum
-- step of its device, the devices with a step first so that the ones
-- without absorb what the rounding left. Nothing is added: the order is its
-- activations, and who took part is read from the participant, written once.
--
-- The check of who takes part moves into `flexibility.participation_gaps()`,
-- read by the trigger on activations and by the split alike.

set search_path = nexgen, extensions;

create or replace function flexibility.participation_gaps(
  p_device_id       uuid,
  p_participant_id  uuid,
  p_start_at        timestamptz,
  p_end_at          timestamptz
)
returns table (participant_id uuid, name text, join_date date, leave_date date)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  x     record;
  v_tz  text := (select p.time_zone from participants p where p.id = participant_of('device', p_device_id));
begin
  for x in
    with recursive up as (
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p where p.id = participant_of('device', p_device_id)
      union all
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p join up on p.id = up.parent_id
       where up.id <> p_participant_id
    )
    select * from up where up.join_date is not null or up.leave_date is not null
  loop
    -- A group has no place: its days are those of the device's participant.
    x.time_zone := coalesce(x.time_zone, v_tz);
    if x.time_zone is null then
      raise exception 'time_zone_required: % has a period and no time zone', x.id using errcode = 'check_violation';
    end if;
    if (x.join_date is not null and (p_start_at at time zone x.time_zone)::date < x.join_date)
       or (x.leave_date is not null and ((p_end_at - interval '1 microsecond') at time zone x.time_zone)::date > x.leave_date) then
      participant_id := x.id;
      name := x.name;
      join_date := x.join_date;
      leave_date := x.leave_date;
      return next;
    end if;
  end loop;
end;
$$;

comment on function flexibility.participation_gaps(uuid, uuid, timestamptz, timestamptz) is
  'The participants that do not take part when a device is asked from a start to an end under an offer of a participant: the participant of the device, and each group between it and the one that offers, whose join_date is after the day it starts or whose leave_date is before the day it ends, in its time zone (a group has no place: that of the participant of the device), the leave day included. Empty when all take part. Refuses time_zone_required for a period without a time zone.';

grant execute on function flexibility.participation_gaps(uuid, uuid, timestamptz, timestamptz) to authenticated, service_role;

create or replace function flexibility.activations_offer()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
  x  record;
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
  -- The power the offer may ask of this device, when it says one.
  if (select max_kw from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id) < new.requested_kw then
    raise exception 'activation_power_invalid: % kW asked, the offer % allows % kW of %', new.requested_kw, o.id,
      (select max_kw from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id), new.device_id
      using errcode = 'check_violation';
  end if;
  -- The participant of the device, and each group up to the one that offers.
  select * into x from flexibility.participation_gaps(new.device_id, o.participant_id, new.start_at, new.end_at) limit 1;
  if found then
    raise exception 'activation_outside_participation: % takes part from % to %, the activation runs from % to %',
      x.name, coalesce(x.join_date::text, 'always'), coalesce(x.leave_date::text, 'now'), new.start_at, new.end_at
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_offer() is
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, activation_outside_offer unless it asks one of its devices, in its direction, inside its window, activation_power_invalid when it asks more of the device than the offer allows (offer_devices.max_kw), and activation_outside_participation unless the participant of the device, and each group up to the participant that offers, takes part (flexibility.participation_gaps()); time_zone_required for a period without a time zone.';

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
security invoker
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
begin
  select * into o from flexibility.offers where id = p_offer_id;
  if not found then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
  if o.status <> 'accepted' then
    raise exception 'offer_not_accepted: % is %', o.id, o.status using errcode = 'check_violation';
  end if;
  if p_start_at is null or p_end_at is null or p_end_at <= p_start_at then
    raise exception 'activation_period_invalid: from % to %', p_start_at, p_end_at using errcode = 'invalid_parameter_value';
  end if;

  -- What each device that takes part can give: the lesser of what the offer
  -- allows of it and what it declares in the direction of the offer; the
  -- devices with a step first, so that the ones without absorb the rounding.
  select coalesce(sum(t.cap), 0), bool_or(t.cap is null),
         array_agg(t.id order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.cap order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.step order by t.step desc nulls last, t.cap desc, t.id)
    into v_total, v_undecided, v_ids, v_caps, v_steps
    from (select od.device_id id,
                 least(od.max_kw, case o.direction when 'up' then fd.power_up_kw else fd.power_down_kw end) cap,
                 fd.min_step_kw step
            from flexibility.offer_devices od
            join flexibility.devices fd on fd.id = od.device_id
           where od.offer_id = o.id
             and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, p_start_at, p_end_at))) t;

  if v_undecided then
    raise exception 'offer_capacity_undecided: a device of offer % says neither what it can give % nor what the offer allows of it', o.id, o.direction
      using errcode = 'check_violation';
  end if;
  if p_requested_kw is null or p_requested_kw <= 0 or p_requested_kw > v_total then
    raise exception 'activation_power_invalid: % kW asked, the devices of offer % that take part can give % kW %', p_requested_kw, o.id, v_total, o.direction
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
  'One order on an offer, split over the devices it pools: the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days can give (the lesser of offer_devices.max_kw and what it declares), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give nor what the offer allows of it), activation_power_invalid (more than the devices that take part can give), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;

update modules
   set version = '0.14.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, for a product of its pack in a window, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
