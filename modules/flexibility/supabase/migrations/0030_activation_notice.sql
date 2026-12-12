-- Nexgen OS — module `flexibility` 0.30.0: an activation is asked with the
-- notice its device needs (decision 0058).
--
-- A device says the notice it needs (`flexibility.devices.notice`): a heat
-- pump that must be told half an hour ahead, a charger that needs a minute.
-- It was held and not applied: an activation could be asked of a device to
-- start at once, whatever notice it declared.
--
-- Now `flexibility.activate()` refuses an activation whose start is sooner
-- than the notice of its device from the moment it is asked
-- (`activation_notice_short`, with the device, the moment asked, the start
-- and the notice). An order on an offer (`activate_offer()`) leaves out the
-- devices whose notice it does not give, as it leaves out the ones that do
-- not take part, and shares the order over the others: what they cannot
-- give is refused as before (`activation_power_invalid`). A device that
-- declares no notice is asked as before.
--
-- The bodies are those of 0005 (`activate()`) and 0023 (`activate_offer()`),
-- one check and one condition added. The notice stays written once, on the
-- device (decision 0065). No table, no column.

set search_path = nexgen, extensions;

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
  -- The notice the device needs, from the moment it is asked to its start.
  if d.notice is not null and p_start_at < now() + d.notice then
    raise exception 'activation_notice_short: % asked at % to start at %, it needs % notice', p_device_id, now(), p_start_at, d.notice
      using errcode = 'check_violation';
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
  'An activation of a flexible device: its direction (up or down), its start and end, the power asked (kW), who asked, in which role, with which reference, and the offer it is asked under, if any. Checked against what the device declares (power up or down, minimum step, shortest and longest activation, the notice it needs from the moment it is asked to its start) and against its offer (accepted, one of its devices, its direction, inside its window), kept in flexibility.activations, and carried out as a command of the actions module on the setpoint series of power of the device at its start (actions.command(), source ref flexibility.activations:<id>). Refuses device_not_flexible, module_required, direction_invalid, activation_period_invalid, activation_duration_invalid, activation_notice_short, activation_power_invalid, activation_step_invalid, offer_not_accepted, activation_outside_offer, and what actions.command() refuses. Returns its id.';

grant execute on function flexibility.activate(uuid, text, timestamptz, timestamptz, numeric, uuid, text, text, text, uuid) to authenticated, service_role;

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

  -- What each device that takes part can still give over the period: the
  -- lesser of what the offer allows of it, what it declares in the direction
  -- of the offer and what its household allows (flexibility.offer_device_kw()),
  -- less what is already asked of it at once, under any offer or none
  -- (flexibility.device_asked_kw()); the devices with a step first, so that
  -- the ones without absorb the rounding.
  select coalesce(sum(t.cap), 0), bool_or(t.cap is null),
         array_agg(t.id order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.cap order by t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.step order by t.step desc nulls last, t.cap desc, t.id)
    into v_total, v_undecided, v_ids, v_caps, v_steps
    from (select od.device_id id,
                 case when t0.kw is not null
                      then greatest(t0.kw - flexibility.device_asked_kw(od.device_id, o.direction, p_start_at, p_end_at), 0) end cap,
                 fd.min_step_kw step
            from flexibility.offer_devices od
            join flexibility.devices fd on fd.id = od.device_id
            -- Null stays undecided: greatest() would read it as zero.
            cross join lateral (select flexibility.offer_device_kw(o.id, od.device_id, p_start_at, p_end_at) kw) t0
           where od.offer_id = o.id
             and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, p_start_at, p_end_at))
             -- A device that needs more notice than the order gives is left out.
             and (fd.notice is null or p_start_at >= now() + fd.notice)) t;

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
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days, and whose notice the order gives (flexibility.devices.notice, from the moment it is asked to its start), can still give over the period (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what it declares and what its household allows, less what is already asked of it at once, flexibility.device_asked_kw()), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give, nor what the offer allows of it, nor what its household allows), activation_power_invalid (more than the devices that take part can still give), offer_volume_exceeded (more, with what is already asked under the offer at the same instant, than the volume it offers; flexibility.offer_asked_kw()), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;

update modules
   set version = '0.30.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
