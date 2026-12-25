-- Nexgen OS — module `consumption` 0.8.0: a device the customer dismisses is
-- retired on the day it is where the device is (`day_at()` of the core), as
-- retire_device() dates it, not on the day of the session.

set search_path = nexgen, extensions;

create or replace function consumption.recognition_decided()
returns trigger
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if new.status = 'validated' then
    update devices set source_code = 'customer_declaration'
     where id = new.object_id and source_code = new.source_ref;
  elsif new.status = 'dismissed' then
    update devices set status = 'removed', removal_date = day_at('device', new.object_id, now())
     where id = new.object_id and source_code = new.source_ref and status <> 'removed';
  end if;
  return new;
end;
$$;

update nexgen.modules set version = '0.8.0' where code = 'consumption';
