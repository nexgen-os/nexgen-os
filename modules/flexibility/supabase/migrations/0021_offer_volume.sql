-- Nexgen OS — module `flexibility` 0.21.0: an offer is never asked more
-- at once than the volume it offers (decision 0058).
--
-- An offer carries its volume (`volume_kw`, kW, in its direction): what the
-- participant that offers — a household, a supplier for the households of a
-- group — gives the party it is made to, and what that party may ask of it.
-- Of the four layers of limits on the flexibility of a device (what the
-- device declares, what its household allows, what the offer allows of it,
-- what the market may ask), the volume is the one of the market. It was
-- checked against the smallest volume of its product (0.5.0) and read by
-- `offer_capacity()`, never against the orders: two orders at the same
-- quarter hour could together ask a pool more than it was offered.
--
-- Now the power asked under an offer at any instant — the activations under
-- it whose command still holds (neither dismissed nor failed, as the
-- forecast reads them) — is never more than its volume:
--
--   * `flexibility.offer_asked_kw(offer, start, end)` gives the most power
--     asked under the offer at once over a period, read each time from its
--     activations, stored nowhere;
--   * `activate_offer()` refuses an order that would ask more, for the whole
--     order and before splitting it, `offer_volume_exceeded`, with the power
--     already asked and the volume;
--   * the check of every activation under an offer (`activations_offer()`)
--     refuses the same, so an activation of one device under the offer is
--     held to it too, and so is a change of the power an activation asks.
--
-- A dismissed or failed command frees what it held: the party the offer is
-- made to reads it in `offer_orders()` and asks anew. Two orders on the same
-- offer at the same time are checked one after the other. No table, no
-- column: the volume stays written once, on the offer (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.offer_asked_kw(
  p_offer_id  uuid,
  p_start_at  timestamptz,
  p_end_at    timestamptz,
  p_except    uuid default null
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
     where a.offer_id = p_offer_id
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

comment on function flexibility.offer_asked_kw(uuid, timestamptz, timestamptz, uuid) is
  'The most power asked under an offer at once from a start to an end, kW, in its direction: the sum of the power of the activations under it that run at the same instant and whose command still holds (neither dismissed nor failed), the activation named last left out. Read each time from the activations the person reads, stored nowhere; zero when nothing is asked. What the volume of the offer (volume_kw) is checked against.';

grant execute on function flexibility.offer_asked_kw(uuid, timestamptz, timestamptz, uuid) to authenticated, service_role;

create or replace function flexibility.activations_offer()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
  x  record;
  v_asked  numeric;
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
  if found and not x.held then
    raise exception 'activation_outside_participation: % is no longer held by the participant that offers %, the activation runs from % to %',
      x.name, o.participant_id, new.start_at, new.end_at
      using errcode = 'check_violation';
  elsif found then
    raise exception 'activation_outside_participation: % takes part from % to %, the activation runs from % to %',
      x.name, coalesce(x.join_date::text, 'always'), coalesce(x.leave_date::text, 'now'), new.start_at, new.end_at
      using errcode = 'check_violation';
  end if;
  -- The volume of the offer: what is asked under it at once, this one with the
  -- others, never more. One check of the offer at a time (two orders at once).
  perform pg_advisory_xact_lock(hashtextextended('flexibility.offers:' || o.id::text, 0));
  v_asked := flexibility.offer_asked_kw(o.id, new.start_at, new.end_at, new.id);
  if v_asked + new.requested_kw > o.volume_kw then
    raise exception 'offer_volume_exceeded: % kW asked of offer % from % to %, % kW already asked of the % kW it offers',
      new.requested_kw, o.id, new.start_at, new.end_at, v_asked, o.volume_kw
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_offer() is
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, activation_outside_offer unless it asks one of its devices, in its direction, inside its window, activation_power_invalid when it asks more of the device than the offer allows (offer_devices.max_kw), activation_outside_participation unless the participant of the device, and each group up to the participant that offers, takes part and is still held by it (flexibility.participation_gaps()), and offer_volume_exceeded when it would ask, with the activations under the offer that still hold at the same instant, more than the volume of the offer (flexibility.offer_asked_kw()); time_zone_required for a period without a time zone.';

-- A change of the power an activation asks is checked as well.
drop trigger activations_offer on flexibility.activations;

create trigger activations_offer before insert or update of offer_id, device_id, direction, start_at, end_at, requested_kw
  on flexibility.activations for each row execute function flexibility.activations_offer();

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
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days can give (the lesser of offer_devices.max_kw and what it declares), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give nor what the offer allows of it), activation_power_invalid (more than the devices that take part can give), offer_volume_exceeded (more, with what is already asked under the offer at the same instant, than the volume it offers; flexibility.offer_asked_kw()), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;

update modules
   set version = '0.21.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
