-- Nexgen OS — module `building`: the outside of a facade is the one its polygon says.
--
-- building.surface_orientation() turned every face upwards. For a wall the
-- upper side is a matter of a hair: a facade looking south, its top 1 cm
-- outwards, was given the north. Within a degree of the vertical, the face
-- now looks where its polygon turns counter-clockwise, as an upright one
-- already did and as the city and building models draw it; its tilt is then
-- 90 degrees at most. Every other face is read as before. No stored row changes.

set search_path = nexgen, extensions;

create or replace function building.surface_orientation(p_geom geometry, out azimuth_deg numeric, out tilt_deg numeric)
language plpgsql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  srid  int;
  m     geometry;
  pts   geometry[];
  nx    float8 := 0;
  ny    float8 := 0;
  nz    float8 := 0;
  h     float8;
  c     geometry;
  i     int;
begin
  if p_geom is null or ST_NDims(p_geom) <> 3 or GeometryType(p_geom) not in ('POLYGON', 'MULTIPOLYGON') then
    return;
  end if;
  srid := metric_srid(p_geom);
  m := ST_Transform(ST_GeometryN(p_geom, 1), srid);
  select array_agg(d.geom order by d.path) into pts from ST_DumpPoints(ST_ExteriorRing(m)) d;
  for i in 1 .. array_length(pts, 1) - 1 loop
    nx := nx + (ST_Y(pts[i]) - ST_Y(pts[i + 1])) * (ST_Z(pts[i]) + ST_Z(pts[i + 1]));
    ny := ny + (ST_Z(pts[i]) - ST_Z(pts[i + 1])) * (ST_X(pts[i]) + ST_X(pts[i + 1]));
    nz := nz + (ST_X(pts[i]) - ST_X(pts[i + 1])) * (ST_Y(pts[i]) + ST_Y(pts[i + 1]));
  end loop;
  if nx = 0 and ny = 0 and nz = 0 then
    return;
  end if;
  h := sqrt(nx * nx + ny * ny);
  -- A face looks up, whichever way it was drawn. Within a degree of the
  -- vertical neither side is the upper one: its polygon turns
  -- counter-clockwise seen from outside.
  if nz < 0 and degrees(atan2(h, -nz)) < 89 then
    nx := -nx; ny := -ny; nz := -nz;
  end if;
  tilt_deg := least(round(degrees(atan2(h, nz))::numeric, 2), 90);
  if tilt_deg < 1 then
    return;
  end if;
  c := ST_Centroid(ST_Force2D(m));
  azimuth_deg := round(degrees(ST_Azimuth(
    ST_Transform(c, 4326)::geography,
    ST_Transform(ST_Translate(c, 10 * nx / h, 10 * ny / h), 4326)::geography))::numeric, 2);
  if azimuth_deg >= 360 then
    azimuth_deg := azimuth_deg - 360;
  end if;
end;
$$;

comment on function building.surface_orientation(geometry) is
  'Azimuth (degrees clockwise from true north) and tilt (degrees from horizontal) of a planar 3D polygon: a face looks up whichever way it is drawn, and one within a degree of the vertical looks where its polygon turns counter-clockwise. Null when the polygon has no height; the azimuth of a flat face is null.';

update nexgen.modules set version = '0.7.0' where code = 'building';
