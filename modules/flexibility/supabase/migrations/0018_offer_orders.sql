-- Nexgen OS — module `flexibility` 0.18.0: the orders asked on an offer and
-- where their commands stand, never a household (decision 0058).
--
-- 0.17.0 let the party an offer is made to — a balance responsible party, a
-- trading desk — ask an order on it with a key: each share is a command the
-- organisation that offers validates. The key reads no activation and no
-- command, so it could not tell whether its order was validated, carried
-- out, dismissed or failed, and whoever offers had no one figure of it
-- either.
--
-- `flexibility.offer_orders(offer)` gives it: one row per order, the
-- activations asked under the offer with the same reference, role and
-- period, as `activate_offer()` keeps them — the power asked of the pool,
-- how many devices, and how many of their commands are proposed, validated,
-- launched, done, failed or dismissed. A read of what is written once (the
-- activation, the status of its command), computed each time, stored
-- nowhere (decision 0065). Checked once by `offer_read()`, then read as its
-- owner, as `offer_delivery()` is: no device, no participant, no command id.

set search_path = nexgen, extensions;

create or replace function flexibility.offer_orders(p_offer_id uuid)
returns table (
  offer_id        uuid,
  external_ref    text,
  requested_role  text,
  start_at        timestamptz,
  end_at          timestamptz,
  requested_kw    numeric,
  devices         integer,
  proposed        integer,
  validated       integer,
  launched        integer,
  done            integer,
  failed          integer,
  dismissed       integer
)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  perform flexibility.offer_read(p_offer_id);
  return query
  select a.offer_id,
         a.external_ref,
         a.requested_role,
         a.start_at,
         a.end_at,
         sum(a.requested_kw),
         count(distinct a.device_id)::integer,
         count(*) filter (where coalesce(c.status, 'proposed') = 'proposed')::integer,
         count(*) filter (where c.status = 'validated')::integer,
         count(*) filter (where c.status = 'launched')::integer,
         count(*) filter (where c.status = 'done')::integer,
         count(*) filter (where c.status = 'failed')::integer,
         count(*) filter (where c.status = 'dismissed')::integer
    from flexibility.activations a
    left join actions.actions c on c.id = a.command_id
   where a.offer_id = p_offer_id
   group by a.offer_id, a.external_ref, a.requested_role, a.start_at, a.end_at
   order by a.start_at, a.external_ref;
end;
$$;

comment on function flexibility.offer_orders(uuid) is
  'The orders asked on an offer, one row per reference, role and period of the activations asked under it, as activate_offer() keeps them: the power asked of the pool (kW, in the direction of the offer), the devices it was split over, and how many of their commands are proposed, validated, launched, done, failed or dismissed. Read each time, stored nowhere; one figure of a pool, never a household, read by whoever reads the offer (offer_read(): data.read or flexibility.read). Refuses offer_not_found (also for an offer the person cannot read).';

grant execute on function flexibility.offer_orders(uuid) to authenticated, service_role;

update modules
   set version = '0.18.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
