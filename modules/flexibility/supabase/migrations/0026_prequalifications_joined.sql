-- Nexgen OS — module `flexibility` 0.26.0: two prequalifications that follow
-- each other are joined to cover a window (decision 0058).
--
-- A system operator that changes the capacity it granted closes the earlier
-- prequalification and opens the next (0.24.0): 3 kW until the end of
-- October, 2 kW from then on. `prequalified_kw()` read only a
-- prequalification that held over the whole period by itself, so an offer
-- whose window crossed that change found none and was refused
-- `offer_not_prequalified`, although the pool was prequalified at every
-- instant of it.
--
-- Now `prequalified_kw(participant, product, direction, start, end)` cuts
-- the period at every start and end of a prequalification inside it, takes
-- in each piece the largest capacity that holds there, and gives the lowest
-- of the pieces: the capacity that holds at every instant of the period.
-- One piece without a prequalification, a gap, still gives null. A period
-- one prequalification covers gives what it gave.
--
-- Nothing is stored and nothing is copied: the capacity stays written once,
-- on each prequalification (decision 0065). No table, no column.

set search_path = nexgen, extensions;

create or replace function flexibility.prequalified_kw(
  p_participant_id  uuid,
  p_product_code    text,
  p_direction       text,
  p_start_at        timestamptz,
  p_end_at          timestamptz
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with granted as (
    select q.capacity_kw, q.valid_from, q.valid_to
      from flexibility.prequalifications q
     where q.participant_id = p_participant_id
       and q.product_code = p_product_code
       and q.direction = p_direction
       and q.valid_from <= p_end_at
       and (q.valid_to is null or q.valid_to >= p_start_at)
  ),
  -- The period cut at every start and end of a prequalification inside it.
  cuts as (
    select p_start_at as at
    union
    select g.valid_from from granted g where g.valid_from > p_start_at and g.valid_from < p_end_at
    union
    select g.valid_to from granted g where g.valid_to > p_start_at and g.valid_to < p_end_at
  ),
  pieces as (
    select c.at as piece_start, coalesce(lead(c.at) over (order by c.at), p_end_at) as piece_end
      from cuts c
  ),
  -- In each piece, the largest capacity that holds over it.
  held as (
    select (select max(g.capacity_kw)
              from granted g
             where g.valid_from <= p.piece_start
               and (g.valid_to is null or g.valid_to >= p.piece_end)) as capacity_kw
      from pieces p
  )
  select case when bool_and(h.capacity_kw is not null) then min(h.capacity_kw) end
    from held h;
$$;

comment on function flexibility.prequalified_kw(uuid, text, text, timestamptz, timestamptz) is
  'The capacity a participant is prequalified for, for a product and a direction, from a start to an end, kW: the capacity that holds at every instant of the period — in each piece of it, the largest of the prequalifications that hold there, and the lowest of the pieces, so that two that follow each other are joined; null when an instant of the period has none. Read each time from the prequalifications the person reads, stored nowhere.';

update modules
   set version = '0.26.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
