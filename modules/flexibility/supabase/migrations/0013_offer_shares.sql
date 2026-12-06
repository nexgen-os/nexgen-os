-- Nexgen OS — module `flexibility` 0.13.0: the share of each participant in
-- what an offer delivered (decision 0058).
--
-- Whoever offers a pool rewards each household of it for what its devices
-- gave. The party the offer is made to reads the pool as a whole
-- (`flexibility.offer_delivery()`); whoever offers reads the same figures
-- participant by participant, and they sum to it. Every figure is already
-- written once — the activation, its settlement of a named baseline, the
-- price of the offer, the currency of the country of its product — so this
-- is a read, computed each time it is asked for (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.offer_shares(
  p_offer_id  uuid,
  p_method    text default 'meter_before_meter_after'
)
returns table (
  participant_id       uuid,
  currency             text,
  activations          integer,
  devices              integer,
  settled              integer,
  requested_kwh        double precision,
  adjusted_kwh         double precision,
  realisation          double precision,
  realisation_at_ramp  double precision,
  remuneration         double precision
)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if not exists (select 1 from flexibility.offers o where o.id = p_offer_id) then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
  if p_method is null or p_method not in ('meter_before_meter_after') then
    raise exception 'baseline_method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;

  return query
  select participant_of('device', a.device_id),
         -- The currency of the country of the product, written once there.
         c.currency::text,
         count(a.id)::integer,
         count(distinct a.device_id)::integer,
         count(s.id)::integer,
         sum((s.results->>'requested_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0),
         sum((s.results->>'remuneration')::double precision)
    from flexibility.offers o
    join flexibility.activations a on a.offer_id = o.id
    left join flexibility.products f on f.code = o.product_code
    left join countries c on c.code = f.country
    left join flexibility.settlements s on s.activation_id = a.id and s.method = p_method
   where o.id = p_offer_id
   group by 1, 2
   order by 1;
end;
$$;

comment on function flexibility.offer_shares(uuid, text) is
  'The share of each participant in what an offer delivered, one row per participant whose devices were asked under it, read each time from the activations and their settlements of one baseline method (meter_before_meter_after by default): the currency of the country of the product of the offer, the activations asked and the devices they were asked of, the activations settled, the energy asked and adjusted of the settled ones (kWh), the realisation rate and against the ramp each device declares, and the remuneration at the price of the offer. The rows sum to flexibility.offer_delivery(). Nothing is stored. Refuses offer_not_found (also for an offer the person cannot read), baseline_method_unknown.';

grant execute on function flexibility.offer_shares(uuid, text) to authenticated, service_role;

update modules
   set version = '0.13.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, for a product of its pack in a window, the activations asked of them while they take part, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
