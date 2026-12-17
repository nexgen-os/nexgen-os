-- Nexgen OS — module `flexibility` 0.36.0: an order on an offer split over
-- the devices asked least so far first (decision 0058).
--
-- An order on an offer (`activate_offer()`) was split pro rata to what each
-- device can still give, or by merit order, the devices whose households
-- give up least first (0.35.0). Neither looks at what each device was
-- already asked: by merit order the cheapest household is asked at every
-- order, and pro rata every household at every order, however often it was
-- asked before.
--
-- Now `activate_offer()` also splits `least_asked`: each device that takes
-- part, in the order of the energy already asked of it in the direction of
-- the offer (`flexibility.device_asked_kwh()`: its activations whose command
-- still holds, neither dismissed nor failed, under any offer or none, the
-- power asked times the length of each), is asked as much as it can still
-- give of what is left, rounded down to the watt and to its step. The order
-- rotates over the devices as they are asked. Every limit holds as before:
-- what the offer allows, what the device declares, what its household
-- allows, what is already asked of it at once, the notice, the volume of the
-- offer, all or none.
--
-- The split reads the activations of the module and no series of a
-- household: the party the offer is made to, whose key holds
-- `flexibility.order` alone, splits this way as it splits pro rata. What is
-- asked stays written once, in the activations; the energy is read each
-- time, stored nowhere (decision 0065). The body is the one of 0.35.0, one
-- value of `p_split` and one key of the order added. No table, no column.
set search_path = nexgen, extensions;

create or replace function flexibility.device_asked_kwh(
  p_device_id  uuid,
  p_direction  text
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select coalesce(sum(a.requested_kw * extract(epoch from (a.end_at - a.start_at)) / 3600), 0)
    from flexibility.activations a
    left join actions.actions c on c.id = a.command_id
   where a.device_id = p_device_id
     and a.direction = p_direction
     and coalesce(c.status, 'proposed') not in ('dismissed', 'failed');
$$;

comment on function flexibility.device_asked_kwh(uuid, text) is
  'The energy already asked of a device in a direction (up or down), kWh: the power of each of its activations whose command still holds (neither dismissed nor failed), under any offer or none, times its length, summed whatever their period. Read each time from the activations the person reads, stored nowhere; zero when nothing was asked. The order in which an order on an offer split least_asked takes its devices.';

grant execute on function flexibility.device_asked_kwh(uuid, text) to authenticated, service_role;

create or replace function flexibility.activate_offer(
  p_offer_id        uuid,
  p_start_at        timestamptz,
  p_end_at          timestamptz,
  p_requested_kw    numeric,
  p_requested_by    uuid default null,
  p_requested_role  text default null,
  p_external_ref    text default null,
  p_source          text default 'person',
  p_split           text default 'pro_rata'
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
  v_merit      boolean := p_split = 'merit_order';
  -- By merit order and least asked, each device in turn takes as much as it can.
  v_in_turn    boolean := p_split in ('merit_order', 'least_asked');
  -- The cost of a device is read on quarter hours, or on minutes when the
  -- period is not cut in quarter hours; otherwise it is undecided.
  v_cost_step  interval := case when extract(epoch from (p_end_at - p_start_at))::numeric % 900 = 0 then interval '15 minutes'
                                when extract(epoch from (p_end_at - p_start_at))::numeric % 60 = 0 then interval '1 minute' end;
begin
  o := flexibility.offer_read(p_offer_id);
  if not (caller_bypasses_rls()
          or row_has_capability(o.organisation_id, null, o.participant_id, 'data.write')
          or row_has_capability(o.organisation_id, null, o.participant_id, 'flexibility.order')) then
    raise exception 'not_allowed: an order on offer % is asked with data.write or flexibility.order', o.id
      using errcode = 'insufficient_privilege';
  end if;
  if p_split is null or p_split not in ('pro_rata', 'merit_order', 'least_asked') then
    raise exception 'split_method_unknown: %, an order is split pro_rata, by merit_order or least_asked', p_split
      using errcode = 'invalid_parameter_value';
  end if;
  -- By merit order the split reads the prices of the households, series read
  -- by whoever reads them: a key that holds flexibility.order alone reads none.
  if v_merit and not (caller_bypasses_rls() or row_has_capability(o.organisation_id, null, o.participant_id, 'data.read')) then
    raise exception 'not_allowed: an order on offer % split by merit order reads the prices of its households, with data.read', o.id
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
  -- (flexibility.device_asked_kw()). Pro rata, the devices with a step
  -- first, so that the ones without absorb the rounding. By merit order, the
  -- device whose household gives up least first: the mean over the period of
  -- its cost of flexibility (flexibility.device_cost(), at the price the
  -- indicators read), a device whose cost is undecided last. Least asked,
  -- the device asked the least energy so far in the direction of the offer
  -- first (flexibility.device_asked_kwh()).
  select coalesce(sum(t.cap), 0), bool_or(t.cap is null),
         array_agg(t.id order by t.rank nulls last, t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.cap order by t.rank nulls last, t.step desc nulls last, t.cap desc, t.id),
         array_agg(t.step order by t.rank nulls last, t.step desc nulls last, t.cap desc, t.id)
    into v_total, v_undecided, v_ids, v_caps, v_steps
    from (select od.device_id id,
                 case when t0.kw is not null
                      then greatest(t0.kw - flexibility.device_asked_kw(od.device_id, o.direction, p_start_at, p_end_at), 0) end cap,
                 fd.min_step_kw step,
                 case when v_merit and v_cost_step is not null then
                   (select case when count(*) > 0 and count(*) = count(c.cost_per_mwh) then avg(c.cost_per_mwh) end
                      from flexibility.device_cost(od.device_id, o.direction, p_start_at, p_end_at, v_cost_step) c)
                      when p_split = 'least_asked' then flexibility.device_asked_kwh(od.device_id, o.direction)
                 end rank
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
    if v_in_turn then
      -- As much as the device can give of what is left, rounded down to the watt and to its step.
      v_share := least(v_caps[i], floor(v_left_kw * 1000) / 1000);
    else
      -- Pro rata to what is left, rounded down to the watt and to the step of the device.
      v_share := least(v_caps[i], floor(v_left_kw * v_caps[i] / v_left_cap * 1000) / 1000);
    end if;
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

comment on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text, text) is
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared over the devices that take part on those days, and whose notice the order gives (flexibility.devices.notice, from the moment it is asked to its start), within what each can still give over the period (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what it declares and what its household allows, less what is already asked of it at once, flexibility.device_asked_kw()), each share rounded down to the watt and to the minimum step of its device. The split is pro_rata (by default: pro rata to what each device can still give, the devices with a step first) merit_order (the device whose household gives up least first, by the mean of its cost of flexibility over the period, flexibility.device_cost(), a device whose cost is undecided last) or least_asked (the device asked the least energy so far in the direction of the offer first, flexibility.device_asked_kwh(), read from the activations and no series of a household); by merit order and least asked each device in turn is asked as much as it can still give of what is left. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses split_method_unknown, offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on, or an order by merit order without data.read, which reads the prices of the households), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give, nor what the offer allows of it, nor what its household allows), activation_power_invalid (more than the devices that take part can still give), offer_volume_exceeded (more, with what is already asked under the offer at the same instant, than the volume it offers; flexibility.offer_asked_kw()), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() and flexibility.device_cost() refuse.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text, text) to authenticated, service_role;

update modules
   set version = '0.36.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now, as a whole and device type by device type, and quarter hour by quarter hour over the window, with the quarter hours each device type was a member and available, offer by offer and month by month over the offers of a participant, with what giving it costs the households at the price the indicators read, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices pro rata, by merit order, the cheapest for the households first, or the least asked so far first, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
