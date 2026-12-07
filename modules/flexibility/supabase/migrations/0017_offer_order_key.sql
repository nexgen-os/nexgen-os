-- Nexgen OS — module `flexibility` 0.17.0: the party an offer is made to
-- asks its orders on it, never a household (decision 0058).
--
-- 0.16.0 gave the party an offer is made to — a balance responsible party,
-- a trading desk — a key that reads the offer and the figures of its pool.
-- It plans on the forecast, then asks an order: until now only whoever
-- writes the devices of the pool could, through `activate_offer()`, under
-- row level security.
--
-- A second capability of the module says the narrower thing:
-- `flexibility.order`, ask an order on an offer. A key that holds it with
-- `flexibility.read` (`create_api_key(organisation, name,
-- '{flexibility.read,flexibility.order}')`, delegated to the group that
-- offers):
--
--   * asks an order through `activate_offer()`, which checks the offer once
--     (`offer_read()`), then that the person may order on it — `data.write`
--     as before, or `flexibility.order`, else `not_allowed` — and splits it
--     over the devices of the pool as their owner, as before: one activation
--     per device, each carried out as a command that is only proposed;
--   * validates nothing: a command is validated by whoever holds
--     `account.decide`, the person or an agent the person allowed;
--   * writes nothing else: no table of the organisation, no activation one
--     by one (`activate()` stays a write under row level security), and
--     still reads no household.
--
-- No table, no column: one capability and the check of `activate_offer()`.
-- Its body is that of 0014, its check of the offer replaced.

set search_path = nexgen, extensions;

insert into capabilities (code, area, description) values
  ('flexibility.order', 'flexibility', 'Ask an order on an offer of a participant, split over the devices it pools, each share a command the organisation validates; never a household read: the order of the party an offer is made to.');

insert into role_capabilities (role, capability) values
  ('owner', 'flexibility.order'),
  ('editor', 'flexibility.order');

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
  'One order on an offer, split over the devices it pools, asked by whoever writes them (data.write) or by the party the offer is made to (flexibility.order): the power asked (kW, in the direction of the offer) from a start to an end, by whom, in which role, with which reference, shared pro rata to what each device that takes part on those days can give (the lesser of offer_devices.max_kw and what it declares), each share rounded down to the watt and to the minimum step of its device, the devices with a step first. One activation per device through flexibility.activate(), each carried out as a command that is only proposed, all or none. Returns the activations, their devices and the power asked of each. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (an offer the person reads and may not order on), offer_not_accepted, activation_period_invalid, offer_capacity_undecided (a device saying neither what it can give nor what the offer allows of it), activation_power_invalid (more than the devices that take part can give), activation_step_invalid (a remainder the steps cannot hold), and what flexibility.activate() refuses.';

grant execute on function flexibility.activate_offer(uuid, timestamptz, timestamptz, numeric, uuid, text, text, text) to authenticated, service_role;

update modules
   set version = '0.17.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
