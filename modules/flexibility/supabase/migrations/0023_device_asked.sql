-- Nexgen OS — module `flexibility` 0.23.0: a device is never asked more
-- at once than it can give (decision 0058).
--
-- What a device can give was checked one activation at a time: an
-- activation asking more than the device declares, than its household
-- allows (0.22.0) or than its offer allows of it was refused, but two that
-- run at the same instant were each checked alone. Two orders on two offers,
-- or two on the same one, could ask a battery of 3 kW for 3 kW each. The
-- forecast of an offer already read the power left once what is asked is
-- taken away (0.15.0); the checks and the split of an order did not.
--
-- Now they read it the same way:
--
--   * `flexibility.device_asked_kw(device, direction, start, end)` gives the
--     most power asked of a device at once in a direction over a period,
--     from its activations whose command still holds (neither dismissed nor
--     failed, as the forecast reads them), under any offer or none; read
--     each time, stored nowhere;
--   * every activation of the device is checked with the others that run at
--     the same instant: past what its household allows,
--     `household_limit_exceeded`; past what the device declares, or what
--     its offer may ask of it (`flexibility.offer_device_kw()`),
--     `activation_power_invalid` — the names a single activation already
--     carried, the power already asked now said;
--   * `activate_offer()` splits an order over what each device can still
--     give, what the forecast shows.
--
-- One trigger, `activations_power`, run after the checks of the offer,
-- takes the place of `activations_household`; it holds an activation
-- written without `activate()` too. No table, no column: what is asked stays
-- written once, in the activations (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.device_asked_kw(
  p_device_id  uuid,
  p_direction  text,
  p_start_at   timestamptz,
  p_end_at     timestamptz,
  p_except     uuid default null
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  -- The sum of the power asked is highest at the start of the period or at
  -- the start of one of the activations it overlaps.
  with held as (
    select a.start_at, a.end_at, a.requested_kw
      from flexibility.activations a
      left join actions.actions c on c.id = a.command_id
     where a.device_id = p_device_id
       and a.direction = p_direction
       and a.start_at < p_end_at and a.end_at > p_start_at
       and a.id is distinct from p_except
       and coalesce(c.status, 'proposed') not in ('dismissed', 'failed')
  ),
  instants as (
    select p_start_at t
    union
    select h.start_at from held h where h.start_at > p_start_at
  )
  select coalesce(max((select sum(h.requested_kw) from held h where h.start_at <= i.t and h.end_at > i.t)), 0)
    from instants i;
$$;

comment on function flexibility.device_asked_kw(uuid, text, timestamptz, timestamptz, uuid) is
  'The most power asked of a device at once in a direction (up or down) from a start to an end, kW: the sum of the power of its activations that run at the same instant and whose command still holds (neither dismissed nor failed), under any offer or none, the activation named last left out. Read each time from the activations the person reads, stored nowhere; zero when nothing is asked. What the power a device declares, what its household allows and what an offer may ask of it are checked against.';

grant execute on function flexibility.device_asked_kw(uuid, text, timestamptz, timestamptz, uuid) to authenticated, service_role;

-- Every activation of a device, with the others that run at the same
-- instant. Run as the module: the party an offer is made to never reads a
-- household or the activations of another offer, and its orders are held to
-- them all the same. One check of the device at a time (two orders at once).
create or replace function flexibility.activations_power()
returns trigger
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_asked      numeric;
  v_household  numeric := flexibility.household_kw(new.device_id, new.direction, new.start_at, new.end_at);
  v_cap        numeric;
begin
  perform pg_advisory_xact_lock(hashtextextended('flexibility.devices:' || new.device_id::text, 0));
  v_asked := flexibility.device_asked_kw(new.device_id, new.direction, new.start_at, new.end_at, new.id);
  if v_household is not null and v_asked + new.requested_kw > v_household then
    raise exception 'household_limit_exceeded: % kW asked % of % from % to %, % kW already asked of the % kW its household allows',
      new.requested_kw, new.direction, new.device_id, new.start_at, new.end_at, v_asked, v_household
      using errcode = 'check_violation';
  end if;
  -- What the device declares, or, under an offer that pools it, what the
  -- offer may ask of it (the lesser of the three layers).
  v_cap := case when new.offer_id is null
                then (select case new.direction when 'up' then d.power_up_kw else d.power_down_kw end
                        from flexibility.devices d where d.id = new.device_id)
                else flexibility.offer_device_kw(new.offer_id, new.device_id, new.start_at, new.end_at) end;
  if v_cap is not null and v_asked + new.requested_kw > v_cap then
    raise exception 'activation_power_invalid: % kW asked % of % from % to %, % kW already asked of the % kW it can give',
      new.requested_kw, new.direction, new.device_id, new.start_at, new.end_at, v_asked, v_cap
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_power() is
  'BEFORE INSERT / UPDATE on activations: an activation, under an offer or not, that asks of its device, with its other activations in the same direction that run at the same instant and whose command still holds (flexibility.device_asked_kw()), more than its household allows over the period (flexibility.household_kw()) is refused household_limit_exceeded; more than the device declares in that direction, or, under an offer that pools it, more than the offer may ask of it (flexibility.offer_device_kw()), activation_power_invalid; each with the power asked, the power already asked and the limit.';

drop trigger activations_household on flexibility.activations;
drop function flexibility.activations_household();

create trigger activations_power before insert or update of device_id, direction, start_at, end_at, requested_kw, offer_id
  on flexibility.activations for each row execute function flexibility.activations_power();

-- An order split over what each device can still give.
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
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days can still give over the period (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what it declares and what its household allows, less what is already asked of it at once, flexibility.device_asked_kw()), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give, nor what the offer allows of it, nor what its household allows), activation_power_invalid (more than the devices that take part can still give), offer_volume_exceeded (more, with what is already asked under the offer at the same instant, than the volume it offers; flexibility.offer_asked_kw()), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;


update modules
   set version = '0.23.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
