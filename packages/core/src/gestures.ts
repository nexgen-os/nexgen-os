/**
 * The gestures a surface offers — one code path for the MCP server and the
 * command line (decision 0046).
 *
 * Each function takes a `Db` that acts as a person (`personSession()`), and
 * either calls the schema's own function for its gesture (`create_project()`,
 * `join_project()`, `declare_meter()`, `install_device()`,
 * `kpis.compute()`, `actions.propose()`…) or reads what row level security
 * lets through. Nothing here computes a figure: sizing, a yield and a
 * settlement are the code of their module, handed in as `Computations` by
 * whoever starts the surface, and they write their own estimate.
 */
import type { Db } from './db.js';
import type { Geocoder, Place } from './address.js';
import { placeFields } from './address.js';
import { GestureError } from './refusal.js';
import { readHomeAssistant, type HaSnapshot } from '@nexgen-os/homeassistant';
import { storeSeries, type SeriesTarget } from './connectors/interfaces.js';
import { rowLimit } from './limits.js';
import { resample } from './series.js';

/** The six objects of the core (decision 0006), by the name of their table. */
export const OBJECT_TABLES = {
  organisation: 'organisations',
  project: 'projects',
  participant: 'participants',
  meter: 'meters',
  device: 'devices',
  series: 'series',
} as const;
export type ObjectKind = keyof typeof OBJECT_TABLES;
export const OBJECT_KINDS = Object.keys(OBJECT_TABLES) as ObjectKind[];

/** What a list shows of each object: what a person reads first, never a geometry. */
const LIST_COLUMNS: Record<ObjectKind, string> = {
  organisation: 'id, name',
  project: 'id, organisation_id, name, kind, country, status, start_date',
  participant: 'id, organisation_id, project_id, name, category, segment, country, municipality, time_zone, location_precision',
  meter: 'id, organisation_id, participant_id, name, identifier, scheme, resource, direction, valid_from, valid_to',
  device: 'id, organisation_id, participant_id, name, device_type, product_id, rated_power_kw, unit_count, status, installation_date',
  series: 'id, organisation_id, object_kind, object_id, quantity_code, kind, value_kind, step::text as step, source_code, name',
};

/** The filters each list takes, by column. */
const LIST_FILTERS: Record<ObjectKind, string[]> = {
  organisation: [],
  project: ['organisation_id'],
  participant: ['organisation_id', 'project_id'],
  meter: ['organisation_id', 'participant_id'],
  device: ['organisation_id', 'participant_id'],
  series: ['organisation_id', 'object_id', 'quantity_code'],
};

function kindOf(kind: string): ObjectKind {
  if (!(kind in OBJECT_TABLES)) {
    throw new GestureError(`unknown_object_kind: ${kind} is not one of ${OBJECT_KINDS.join(', ')}`);
  }
  return kind as ObjectKind;
}

async function rows<T>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

async function first<T>(db: Db, sql: string, params: unknown[] = []): Promise<T> {
  const [row] = await rows<T>(db, sql, params);
  if (row === undefined) throw new GestureError(`nothing_returned: ${sql.split('(')[0]}`);
  return row;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface Status {
  schema_version: string;
  acting_as: string | null;
  modules: { code: string; version: string }[];
  organisations: { id: string; name: string; role: string | null }[];
}

/** The schema version, who this acts as, the modules installed and the organisations visible. */
export async function status(db: Db): Promise<Status> {
  const { schema_version, acting_as } = await first<{ schema_version: string; acting_as: string | null }>(db,
    'select nexgen_schema_version() schema_version, auth.uid()::text acting_as');
  const modules = await rows<{ code: string; version: string }>(db, 'select code, version from modules order by code');
  const organisations = await rows<{ id: string; name: string; role: string | null }>(db,
    'select id, name, organisation_role(id)::text as role from organisations order by name');
  return { schema_version, acting_as, modules, organisations };
}

/** The codes of the modules installed, for a surface that offers their tools. */
export async function installedModules(db: Db): Promise<string[]> {
  return (await rows<{ code: string }>(db, 'select code from modules order by code')).map((m) => m.code);
}

/** Objects of one kind, filtered by the columns its list takes, at most `limit`. */
export async function listObjects(db: Db, kind: string, filters: Record<string, string | undefined> = {}, limit = 100): Promise<Record<string, unknown>[]> {
  const k = kindOf(kind);
  const where: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    if (!LIST_FILTERS[k].includes(column)) {
      throw new GestureError(`unknown_filter: ${kind} is filtered by ${LIST_FILTERS[k].join(', ') || 'nothing'}, not ${column}`);
    }
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  params.push(rowLimit(limit));
  return rows(db, `select ${LIST_COLUMNS[k]} from ${OBJECT_TABLES[k]}${where.length ? ` where ${where.join(' and ')}` : ''}
    order by ${k === 'series' ? 'created_at' : 'name'} limit $${params.length}`, params);
}

/** One object with its attributes in force (`attributes_of()`), or `object_not_found`. */
export async function getObject(db: Db, kind: string, id: string): Promise<Record<string, unknown>> {
  const k = kindOf(kind);
  const [row] = await rows<Record<string, unknown>>(db, `select ${LIST_COLUMNS[k]} from ${OBJECT_TABLES[k]} where id = $1`, [id]);
  if (row === undefined) throw new GestureError(`object_not_found: no ${kind} ${id} visible to you`);
  const { attributes } = await first<{ attributes: unknown }>(db, 'select attributes_of($1) attributes', [id]);
  return { kind, ...row, attributes };
}

/** The values of a series per bucket (`resample()`), in the unit of its quantity. */
export async function readSeries(db: Db, seriesId: string, from: string, to: string, step: string) {
  return resample(db, seriesId, from, to, step);
}

/** The value of a parameter for an object, through the cascade of defaults (`parameter_of()`). */
export async function parameterOf(db: Db, kind: string, id: string, attributeType: string, at?: string): Promise<unknown> {
  const { value } = await first<{ value: unknown }>(db, 'select parameter_of($1, $2, $3, coalesce($4::timestamptz, now())) as value',
    [kindOf(kind), id, attributeType, at ?? null]);
  return value;
}

/** Refuses `module_not_installed` when the module of that code is not installed. */
export async function requireModule(db: Db, code: string): Promise<void> {
  const [found] = await rows(db, 'select 1 from modules where code = $1', [code]);
  if (found === undefined) throw new GestureError(`module_not_installed: the ${code} module is not installed on this database`);
}

/** The indicators of an object over a period (`kpis.of()`). */
export async function kpisOf(db: Db, kind: string, id: string, from: string, to: string) {
  await requireModule(db, 'kpis');
  return rows(db, 'select * from kpis.of($1, $2, $3, $4)', [kind, id, from, to]);
}

/** The estimates of a module (`solar.estimates`, `battery.estimates`) about a device, or about a participant and its devices: a yield and a dispatch are kept on the device. */
export async function estimatesOf(db: Db, module: 'solar' | 'battery', filters: { participant_id?: string; device_id?: string; kind?: string }, limit = 20) {
  await requireModule(db, module);
  const params: unknown[] = [filters.participant_id ?? null, filters.device_id ?? null, filters.kind ?? null, limit];
  return rows(db, `select id, participant_id, device_id, ${module === 'solar' ? 'kind' : 'criterion as kind'}, provenance, inputs, results, created_at
    from ${module}.estimates
    where ($1::uuid is null or participant_id = $1 or device_id in (select d.id from devices d where d.participant_id = $1)) and ($2::uuid is null or device_id = $2) and ($3::text is null or ${module === 'solar' ? 'kind' : 'criterion'} = $3)
    order by created_at desc limit $4`, params);
}

/** The settlements of a project (`community.settlements`), latest first. */
export async function settlementsOf(db: Db, projectId: string, limit = 20) {
  await requireModule(db, 'community');
  return rows(db, `select id, project_id, provenance, inputs, results, created_at from community.settlements
    where project_id = $1 order by created_at desc limit $2`, [projectId, limit]);
}

/** The heat networks of a project (`heat.networks`), each with the participants it joins, by name. */
export async function heatNetworksOf(db: Db, projectId: string) {
  await requireModule(db, 'heat');
  return rows(db, `select n.id, n.project_id, n.name, n.carrier, n.supply_temperature_c, n.return_temperature_c, n.length_m,
      coalesce((select array_agg(np.participant_id order by np.participant_id) from heat.network_participants np where np.network_id = n.id), '{}') participant_ids
    from heat.networks n where n.project_id = $1 order by n.name, n.id`, [projectId]);
}

/** The settlements of the heat shared on a network (`heat.settlements`), latest first. */
export async function heatSettlementsOf(db: Db, networkId: string, limit = 20) {
  await requireModule(db, 'heat');
  return rows(db, `select id, network_id, period_from, period_to, provenance, inputs, results, created_at from heat.settlements
    where network_id = $1 order by created_at desc limit $2`, [networkId, limit]);
}

/** What a heat network supplied, delivered, stored and lost over a period, computed and kept by `heat.balance()` in `heat.balances`, and read back. */
export async function balanceHeat(db: Db, networkId: string, from: string, to: string, method = 'supply_minus_delivery') {
  await requireModule(db, 'heat');
  const { id } = await first<{ id: string }>(db, 'select heat.balance($1, $2, $3, $4) id', [networkId, from, to, method]);
  return first(db, `select id, network_id, period_from, period_to, method, provenance, inputs, results, created_at from heat.balances where id = $1`, [id]);
}

/** The balances of a heat network (`heat.balances`), latest period first. */
export async function heatBalancesOf(db: Db, networkId: string, limit = 20) {
  await requireModule(db, 'heat');
  return rows(db, `select id, network_id, period_from, period_to, method, provenance, inputs, results, created_at from heat.balances
    where network_id = $1 order by period_from desc, created_at desc limit $2`, [networkId, limit]);
}

/** The seasonal performance factor of a heat device over a period, measured (`heat.seasonal_performance()`); stored nowhere. */
export async function heatSeasonalPerformance(db: Db, deviceId: string, from: string, to: string): Promise<unknown> {
  await requireModule(db, 'heat');
  return (await first<{ figure: unknown }>(db, 'select heat.seasonal_performance($1, $2, $3) figure', [deviceId, from, to])).figure;
}

/** The energy reuse factor of a participant over a period, measured (`heat.energy_reuse_factor()`, EN 50600-4-6); stored nowhere. */
export async function heatEnergyReuseFactor(db: Db, participantId: string, from: string, to: string): Promise<unknown> {
  await requireModule(db, 'heat');
  return (await first<{ figure: unknown }>(db, 'select heat.energy_reuse_factor($1, $2, $3) figure', [participantId, from, to])).figure;
}

/** The heat a participant recovered over a period against what its waste heat recoveries could give at their design thermal power (`heat.recovered_heat()`), measured; stored nowhere. */
export async function heatRecovered(db: Db, participantId: string, from: string, to: string): Promise<unknown> {
  await requireModule(db, 'heat');
  return (await first<{ figure: unknown }>(db, 'select heat.recovered_heat($1, $2, $3) figure', [participantId, from, to])).figure;
}

/** What a levelised cost of heat reads: yearly costs and heat, the caller's, in the currency of the place. */
export interface LevelisedCostOfHeat {
  investment: number;
  fixed_cost: number;
  energy_cost: number;
  delivered_kwh: number;
  discount_rate: number;
  lifetime_years: number;
}

/** The cost of a MWh of heat delivered, by the annuity method (`heat.levelised_cost()`); stored nowhere. */
export async function heatLevelisedCost(db: Db, c: LevelisedCostOfHeat): Promise<unknown> {
  await requireModule(db, 'heat');
  return (await first<{ figure: unknown }>(db, 'select heat.levelised_cost($1, $2, $3, $4, $5, $6) figure',
    [c.investment, c.fixed_cost, c.energy_cost, c.delivered_kwh, c.discount_rate, c.lifetime_years])).figure;
}

/** The charging sessions of a charger, or of every charger of a participant (`charging.sessions`), latest first. */
export async function chargingSessionsOf(db: Db, filters: { device_id?: string; participant_id?: string; from?: string; to?: string }, limit = 50) {
  await requireModule(db, 'charging');
  return rows(db, `select s.id, s.device_id, s.evse_id, s.connector_id, s.transaction_id, s.started_at, s.ended_at, s.energy_kwh, s.peak_power_kw,
      s.vehicle, s.stop_reason, s.source, s.source_ref
    from charging.sessions s join devices d on d.id = s.device_id
    where ($1::uuid is null or s.device_id = $1) and ($2::uuid is null or d.participant_id = $2)
      and ($3::timestamptz is null or s.started_at >= $3) and ($4::timestamptz is null or s.started_at < $4)
    order by s.started_at desc limit $5`,
    [filters.device_id ?? null, filters.participant_id ?? null, filters.from ?? null, filters.to ?? null, rowLimit(limit)]);
}

/**
 * The actions of a project (`actions.actions`): on the project itself, its
 * participants, their meters, devices and series. A command, which is always
 * asked of a device, says the value asked and when it is due.
 */
export async function actionsOf(db: Db, projectId: string) {
  await requireModule(db, 'actions');
  return rows(db, `select id, object_kind, object_id, kind, phase, name, status, source, planned_start, planned_end,
      estimate_kind, estimate_id, expected_gain_per_year, gain_horizon_years, series_id, value, due_at
    from actions.actions
    where project_of(object_kind, object_id) = $1
    order by created_at, id`, [projectId]);
}

// ---------------------------------------------------------------------------
// Writing — each through the schema's function for the gesture
// ---------------------------------------------------------------------------

export interface ProjectInput {
  organisation_id: string;
  name: string;
  country: string;
  kind?: string;
  start_date?: string;
}

export async function createProject(db: Db, p: ProjectInput): Promise<{ id: string }> {
  return first(db, 'select create_project($1, $2, $3, $4, $5) id',
    [p.organisation_id, p.name, p.country, p.kind ?? null, p.start_date ?? null]);
}

export interface ParticipantInput {
  project_id: string;
  name: string;
  /** producer, consumer or prosumer; consumer when not given. */
  category?: string;
  time_zone?: string;
  /** A place in the standard shape (`placeFields()`), when the caller has one. */
  place?: Record<string, unknown>;
  /** An address to find through the geocoder chain the person configured. */
  address?: string;
  country?: string;
}

/**
 * A participant joins a project with its place (`join_project()`). An
 * address is found through the geocoder chain the person configured
 * (`geocoderFor()`); the best place is kept, with its source.
 */
export async function addParticipant(db: Db, p: ParticipantInput, geocoder?: Geocoder): Promise<{ id: string; place: Record<string, unknown> | null }> {
  let place = p.place ?? null;
  if (place === null && p.address !== undefined) {
    if (geocoder === undefined) throw new GestureError('geocoder_not_configured: an address is found through a geocoder the person configures');
    const [found]: Place[] = await geocoder.search(p.address, { country: p.country, limit: 1 });
    if (found === undefined) throw new GestureError(`address_not_found: no geocoder of the chain found ${JSON.stringify(p.address)}`);
    place = placeFields(found) as unknown as Record<string, unknown>;
  }
  const { id } = await first<{ id: string }>(db,
    `select join_project($1, $2, $3::jsonb, coalesce($4, 'consumer'), p_time_zone => $5) id`,
    [p.project_id, p.name, place === null ? null : JSON.stringify(place), p.category ?? null, p.time_zone ?? null]);
  return { id, place };
}

export interface MeterInput {
  participant_id: string;
  identifier: string;
  scheme: string;
  resource?: string;
  direction?: string;
  valid_from?: string;
  name?: string;
}

export async function declareMeter(db: Db, m: MeterInput): Promise<{ id: string }> {
  return first(db, `select declare_meter($1, $2, $3, coalesce($4, 'electricity'), coalesce($5, 'both'), $6, $7) id`,
    [m.participant_id, m.identifier, m.scheme, m.resource ?? null, m.direction ?? null, m.valid_from ?? null, m.name ?? null]);
}

export interface DeviceInput {
  participant_id: string;
  device_type: string;
  name: string;
  product_id?: string;
  rated_power_kw?: number;
  installed_on?: string;
  source_code?: string;
  unit_count?: number;
}

export async function installDevice(db: Db, d: DeviceInput): Promise<{ id: string }> {
  return first(db, `select install_device($1, $2, $3, $4, $5, $6, $7, coalesce($8, 1)) id`,
    [d.participant_id, d.device_type, d.name, d.product_id ?? null, d.rated_power_kw ?? null, d.installed_on ?? null,
     d.source_code ?? null, d.unit_count ?? null]);
}

/** The statuses a device moves to through the works and its life; `removed` is `retire_device()`'s. */
export type DeviceStatus = 'installed' | 'in_service' | 'out_of_service';

/**
 * Moves a device on a day by a named transition (`set_device_status()`):
 * planned to installed or in service, the day becoming its installation
 * date; installed to in service, or out of service when it failed its
 * commissioning; in service to out of service and back. Refuses
 * `device_status_invalid`, `device_day_invalid`, `device_retired`,
 * `device_not_found`, `not_allowed`. Without a day, the database takes
 * today where the device is. Returns where the device stands.
 */
export async function setDeviceStatus(
  db: Db,
  d: { device_id: string; status: DeviceStatus; on?: string },
): Promise<{ id: string; status: string; installation_date: string | null }> {
  await db.query(`select set_device_status($1, $2${d.on ? ', $3::date' : ''})`, [d.device_id, d.status, ...(d.on ? [d.on] : [])]);
  return first(db, 'select id::text, status, installation_date::text from devices where id = $1', [d.device_id]);
}

export interface PvArrayInput {
  name: string;
  /** Degrees clockwise from true north: 180 faces south. */
  azimuth_deg: number;
  /** Degrees from horizontal. */
  tilt_deg: number;
  /** The array's DC power; the system's when it has one array. */
  kwp?: number;
  mounting?: string;
}

export interface PvSystemInput {
  participant_id: string;
  name: string;
  /** The DC power of the system, kWp. */
  kwp: number;
  arrays: PvArrayInput[];
  installed_on?: string;
}

/**
 * A PV system of a participant, described as the `solar` module reads it: a
 * device of the core (`install_device()`, type `solar`), its row of
 * `solar.devices` with its DC power, and one row of `solar.pv_arrays` per
 * array with its own orientation. Its yield is then a computation of the
 * module (`solar.yield`).
 */
export async function describePvSystem(db: Db, p: PvSystemInput): Promise<{ device_id: string; arrays: string[] }> {
  await requireModule(db, 'solar');
  if (p.arrays.length === 0) throw new GestureError('pv_array_required: a PV system has at least one array, with its azimuth and tilt');
  const { id } = await installDevice(db, { participant_id: p.participant_id, device_type: 'solar', name: p.name, rated_power_kw: p.kwp, ...(p.installed_on ? { installed_on: p.installed_on } : {}) });
  await db.query('insert into solar.devices (id, kwp_dc) values ($1, $2)', [id, p.kwp]);
  const arrays: string[] = [];
  for (const a of p.arrays) {
    const row = await first<{ id: string }>(db,
      `insert into solar.pv_arrays (organisation_id, device_id, name, azimuth_deg, tilt_deg, mounting, kwp_dc)
       select d.organisation_id, d.id, $2, $3, $4, $5, $6 from devices d where d.id = $1 returning id`,
      [id, a.name, a.azimuth_deg, a.tilt_deg, a.mounting ?? null, a.kwp ?? (p.arrays.length === 1 ? p.kwp : null)]);
    arrays.push(row.id);
  }
  return { device_id: id, arrays };
}

/**
 * The readings of one entity of a Home Assistant export, read by its format
 * library (`@nexgen-os/homeassistant`) and written through `store()` as a
 * series of the object named, in the unit the entity states. Unavailable
 * states are left out, never filled.
 */
export async function importHomeAssistantSeries(
  db: Db,
  target: SeriesTarget,
  snapshot: HaSnapshot,
  entityId: string,
  quantityCode: string,
): Promise<{ seriesId: string; inserted: number }> {
  const point = readHomeAssistant(snapshot).points.find((p) => p.key === entityId);
  if (point === undefined) throw new GestureError(`entity_not_found: ${entityId} is not an entity of this export`);
  const values = point.readings.filter((r): r is { at: string; value: number } => r.value !== null);
  if (values.length === 0) throw new GestureError(`series_values_required: ${entityId} has no reading with a number`);
  return storeSeries(db, target, {
    quantity_code: quantityCode, value_kind: point.valueKind, step: null,
    ...(point.unit === null ? {} : { unit: point.unit }), values,
  });
}

/** An indicator computed and kept as a figure (`kpis.compute()`). */
export async function computeKpi(db: Db, kind: string, id: string, indicator: string, from: string, to: string): Promise<{ figure_id: string }> {
  await requireModule(db, 'kpis');
  return first(db, 'select kpis.compute($1, $2, $3, $4, $5) figure_id', [kind, id, indicator, from, to]);
}

export interface ProposalInput {
  object_kind: string;
  object_id: string;
  phase: string;
  name: string;
  estimate_kind?: string;
  estimate_id?: string;
  gain_per_year?: number;
  horizon_years?: number;
}

/** What an agent recommends: an action proposed, `source = 'agent'`, resting on the estimate that gives its gain. */
export async function proposeAction(db: Db, a: ProposalInput): Promise<{ id: string }> {
  await requireModule(db, 'actions');
  return first(db, `select actions.propose($1, $2, $3, $4, 'agent', null, $5, $6, $7, $8) id`,
    [a.object_kind, a.object_id, a.phase, a.name, a.estimate_kind ?? null, a.estimate_id ?? null, a.gain_per_year ?? null, a.horizon_years ?? null]);
}

/** A charging profile asked of a charger by an agent (`charging.limit()`): a command action, proposed; the person validates it. */
export async function limitCharging(db: Db, deviceId: string, schedule: Record<string, unknown>): Promise<{ id: string }> {
  await requireModule(db, 'charging');
  return first(db, `select charging.limit($1, $2::jsonb, 'agent') id`, [deviceId, JSON.stringify(schedule)]);
}

/**
 * The figures of a flexibility offer the party it is made to reads, never a
 * household: what its devices can give (`flexibility.offer_capacity()`),
 * quarter hour by quarter hour what they can still give
 * (`flexibility.offer_forecast()`), what it delivered
 * (`flexibility.offer_delivery()`), as a whole and interval by interval
 * (`flexibility.offer_delivery_intervals()`), and month by month over the
 * offers of a participant (`flexibility.offers_monthly()`); and, for whoever offers, the share of
 * each participant in it (`flexibility.offer_shares()`). Read each time,
 * stored nowhere.
 */
/**
 * The flexibility offers the person reads, newest window first, with the
 * country of their product and its currency, which the price is in; of one
 * status when it is named. The party an offer is made to, with a key that
 * holds `flexibility.read`, finds its offers here, never a household.
 */
export async function listOffers(db: Db, status?: string) {
  await requireModule(db, 'flexibility');
  return rows(db, `select o.id, o.participant_id, o.product_code, f.country, o.direction, o.window_start, o.window_end,
                          o.volume_kw, o.price_per_mwh, c.currency, o.contact_id, o.status
                     from flexibility.offers o
                     join flexibility.products f on f.code = o.product_code
                     join countries c on c.code = f.country
                    where $1::text is null or o.status = $1
                    order by o.window_start desc, o.id`, [status ?? null]);
}

/**
 * The power an offer can give now (`flexibility.offer_capacity()`), with the
 * same figure device type by device type (`flexibility.offer_capacity_by_type()`),
 * whose rows sum to it: a figure of the pool, never a household.
 */
export async function offerCapacity(db: Db, offerId: string) {
  await requireModule(db, 'flexibility');
  const capacity = await first<Record<string, unknown>>(db,
    'select offer_id, direction, devices, capacity_kw, volume_kw from flexibility.offer_capacity($1)', [offerId]);
  const byType = await rows(db, 'select device_type, devices, capacity_kw from flexibility.offer_capacity_by_type($1)', [offerId]);
  return { ...capacity, by_type: byType };
}

/**
 * The quarter hours each device type of an offer was a member and available
 * over its window (`flexibility.offer_intervals_by_type()`): per type, the
 * devices the offer pools, the buckets of the window, the device-buckets in
 * which a device takes part and those in which the offer may ask it
 * something. A figure of the pool, never a household.
 */
export async function offerIntervals(db: Db, offerId: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select device_type, devices, intervals, member_intervals, available_intervals
    from flexibility.offer_intervals_by_type($1, $2::interval)`, [offerId, step]);
}

export async function offerForecast(db: Db, offerId: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select bucket, devices, capacity_kw, asked_kw, available_kw, available_kwh, cumulative_kwh
    from flexibility.offer_forecast($1, $2::interval)`, [offerId, step]);
}

/**
 * The cost of flexibility of an offer over its window (`flexibility.offer_cost()`):
 * per bucket, the devices that take part and the lowest and highest cost
 * among them, per MWh, in the currency of the country of its product — what
 * the households give up when their devices are asked, at the price the
 * indicators read. Read by the organisation that offers.
 */
export async function offerCost(db: Db, offerId: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select bucket, devices, min_cost_per_mwh, max_cost_per_mwh, currency
    from flexibility.offer_cost($1, $2::interval)`, [offerId, step]);
}

/**
 * The cost of flexibility of one device, bucket by bucket over a period
 * (`flexibility.device_cost()`): what its household gives up, per MWh in the
 * currency of its place, when the device is asked in a direction — the figure
 * `offerCost()` takes the lowest and highest of. Read by whoever reads the
 * device, under row level security.
 */
export async function deviceCost(db: Db, deviceId: string, direction: string, from: string, to: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select bucket, cost_per_mwh
    from flexibility.device_cost($1, $2, $3::timestamptz, $4::timestamptz, $5::interval)`, [deviceId, direction, from, to, step]);
}

/**
 * The energy already asked of one device in a direction, kWh
 * (`flexibility.device_asked_kwh()`): the power of each of its activations
 * whose command still holds times its length, under any offer or none — the
 * order an order split `least_asked` takes the devices in. Read by whoever
 * reads the device, under row level security.
 */
export async function deviceAsked(db: Db, deviceId: string, direction: string) {
  await requireModule(db, 'flexibility');
  return rows(db, 'select flexibility.device_asked_kwh($1, $2) asked_kwh', [deviceId, direction]);
}

export async function offerDelivery(db: Db, offerId: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return first(db, 'select * from flexibility.offer_delivery($1, $2)', [offerId, method]);
}

/**
 * What an offer delivered, interval by interval (`flexibility.offer_delivery_intervals()`):
 * the power asked of the pool against the power delivered, the deviation and
 * the realisation, the report a balance responsible party reconciles its
 * position with. A figure of the pool, never a household.
 */
export async function offerDeliveryIntervals(db: Db, offerId: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.offer_delivery_intervals($1, $2)', [offerId, method]);
}

/**
 * What the offers of a participant delivered, month by month
 * (`flexibility.offers_monthly()`): per month, direction and currency, the
 * offers asked, the activations and their devices, the energy asked and
 * adjusted, the realisation and the remuneration — the period a pool is
 * settled on. A figure of the pool, never a household.
 */
export async function offersMonthly(db: Db, participantId: string, from: string, to: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.offers_monthly($1, $2, $3, $4)', [participantId, from, to, method]);
}

/**
 * The quarter hours each device type was a member and available, month by
 * month over the offers of a participant (`flexibility.offers_monthly_intervals()`):
 * per month and device type, the offers and the devices with a member
 * bucket, the device-buckets members and those available — the period a
 * pool is settled on. A figure of the pool, never a household.
 */
export async function offersMonthlyIntervals(db: Db, participantId: string, from: string, to: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select month, device_type, offers, devices, member_intervals, available_intervals
    from flexibility.offers_monthly_intervals($1, $2, $3, $4::interval)`, [participantId, from, to, step]);
}

/**
 * The capacity a participant is prequalified for, for a product and a
 * direction, over a period (`flexibility.prequalified_kw()`), kW: the
 * capacity that holds at every instant of it, two prequalifications that
 * follow each other joined; null when an instant has none, or when the
 * person reads no prequalification of the participant.
 */
export async function prequalifiedKw(db: Db, participantId: string, productCode: string, direction: string, from: string, to: string) {
  await requireModule(db, 'flexibility');
  const r = await rows<{ capacity_kw: string | number | null }>(db, `select flexibility.prequalified_kw($1, $2, $3, $4, $5) capacity_kw`,
    [participantId, productCode, direction, from, to]);
  return { participant_id: participantId, product_code: productCode, direction, from, to, capacity_kw: r[0]?.capacity_kw ?? null };
}

/**
 * What the activations of one flexible device gave, month by month
 * (`flexibility.monthly()`): per month, direction and currency, the
 * activations asked and settled, the energy asked and adjusted, the
 * realisation, the remuneration, the power the device can be asked and the
 * remuneration per MW of it. Read by whoever reads the device.
 */
export async function deviceMonthly(db: Db, deviceId: string, from: string, to: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.monthly($1, $2, $3, $4)', [deviceId, from, to, method]);
}

/**
 * The power a generator can give up, bucket by bucket
 * (`flexibility.power_down_available()`): its operating point read from a
 * production series of the device, capped by the power it declares, never
 * below zero (kW, the mean of the bucket, dated at its start). Read by
 * whoever reads the series.
 */
export async function powerDownAvailable(db: Db, seriesId: string, from: string, to: string, step = '15 minutes') {
  await requireModule(db, 'flexibility');
  return rows(db, `select bucket, operating_kw, available_kw, quality
    from flexibility.power_down_available($1, $2, $3, $4::interval)`, [seriesId, from, to, step]);
}

/** The orders asked on an offer and where their commands stand (`flexibility.offer_orders()`): a figure of the pool, never a household. */
export async function offerOrders(db: Db, offerId: string) {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.offer_orders($1)', [offerId]);
}

export async function offerShares(db: Db, offerId: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.offer_shares($1, $2)', [offerId, method]);
}

/**
 * The share of each participant in what the offers of a participant
 * delivered, month by month (`flexibility.offers_monthly_shares()`): per
 * month, participant, direction and currency, the figures a supplier
 * rewards each household of its pool for, which sum to `offersMonthly()`.
 * Read by the organisation that offers, never the party its offers are made to.
 */
export async function offersMonthlyShares(db: Db, participantId: string, from: string, to: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  return rows(db, 'select * from flexibility.offers_monthly_shares($1, $2, $3, $4)', [participantId, from, to, method]);
}

/** What an order on an offer reads: the power asked of the pool in the direction of the offer, and when. */
export interface OfferOrder {
  offer_id: string;
  start_at: string;
  end_at: string;
  requested_kw: number;
  requested_role?: string | undefined;
  external_ref?: string | undefined;
  /**
   * `pro_rata` (by default), `merit_order`, the devices whose households give up least first,
   * or `least_asked`, the devices asked the least energy so far first.
   */
  split?: 'pro_rata' | 'merit_order' | 'least_asked' | undefined;
}

/**
 * One order on an offer, split over the devices it pools (`flexibility.activate_offer()`),
 * pro rata to what each can still give, by merit order or the least asked so far first:
 * one activation per device, each a command proposed by the agent, which the person validates.
 */
export async function activateOffer(db: Db, o: OfferOrder) {
  await requireModule(db, 'flexibility');
  return rows(db, `select activation_id, device_id, requested_kw
    from flexibility.activate_offer($1, $2, $3, $4, null, $5, $6, 'agent', $7)`,
    [o.offer_id, o.start_at, o.end_at, o.requested_kw, o.requested_role ?? null, o.external_ref ?? null, o.split ?? 'pro_rata']);
}

/**
 * The activations asked under an offer, one per device and order, with the
 * settlement of a baseline method when one is kept (`settlement_id`, null
 * until `settleActivation()`): what is left to settle. Devices are those of
 * the households, read by whoever reads the offer and their data
 * (`data.read`); a key holding `flexibility.read` alone is refused
 * `not_allowed`, as for the cost of the offer.
 */
export async function offerActivations(db: Db, offerId: string, method = 'meter_before_meter_after') {
  await requireModule(db, 'flexibility');
  const access = await first<{ allowed: boolean }>(db,
    `select caller_bypasses_rls() or row_has_capability(o.organisation_id, null, o.participant_id, 'data.read') allowed
       from flexibility.offer_read($1) o`, [offerId]);
  if (!access.allowed) {
    throw new Error(`not_allowed: the activations of offer ${offerId} name the devices of its households, with data.read`);
  }
  return rows(db, `select a.id activation_id, a.device_id, a.direction, a.start_at, a.end_at, a.requested_kw,
                          a.requested_role, a.external_ref, a.command_id, s.id settlement_id
                     from flexibility.activations a
                     left join flexibility.settlements s on s.activation_id = a.id and s.method = $2
                    where a.offer_id = $1
                    order by a.start_at, a.device_id`, [offerId, method]);
}

/**
 * What an activation delivered, computed by the module (`flexibility.settle()`)
 * from a measured series of its device or of a meter of its participant,
 * against the baseline of the method, and kept in `flexibility.settlements`
 * with its provenance; a new computation of the same method replaces it.
 * Returns the settlement as it is kept.
 */
export async function settleActivation(db: Db, activationId: string, seriesId: string,
  method = 'meter_before_meter_after', step = '15 minutes') {
  await requireModule(db, 'flexibility');
  const { id } = await first<{ id: string }>(db,
    'select flexibility.settle($1, $2, $3, $4::interval) id', [activationId, seriesId, method, step]);
  return first(db, `select id, activation_id, device_id, method, provenance, inputs, results
                      from flexibility.settlements where id = $1`, [id]);
}

/** An action moved along its lifecycle (`actions.move()`): validated by the person, launched, done. */
export async function moveAction(db: Db, actionId: string, toStatus: string, on?: string): Promise<{ id: string; status: string }> {
  await requireModule(db, 'actions');
  await db.query('select actions.move($1, $2, $3)', [actionId, toStatus, on ?? null]);
  return { id: actionId, status: toStatus };
}

// ---------------------------------------------------------------------------
// Organisations and their members — what follows an installation
// ---------------------------------------------------------------------------

/** An organisation; the person this acts as becomes its owner (`create_organisation()`). */
export async function createOrganisation(db: Db, name: string): Promise<{ id: string }> {
  return first(db, 'select create_organisation($1) id', [name]);
}

/** Who is a member of an organisation, with their role: a person's id, never more of their account. */
export async function listMembers(db: Db, organisationId: string) {
  return rows<{ user_id: string; role: string; created_at: string }>(db,
    'select user_id, role::text as role, created_at from organisation_members where organisation_id = $1 order by created_at, user_id',
    [organisationId]);
}

/** Gives a person a role in an organisation (`add_member()`); viewer when no role is given. */
export async function addMember(db: Db, m: { organisation_id: string; user_id: string; role?: string }): Promise<{ organisation_id: string; user_id: string; role: string }> {
  const role = m.role ?? 'viewer';
  await db.query('select add_member($1, $2, $3::member_role)', [m.organisation_id, m.user_id, role]);
  return { organisation_id: m.organisation_id, user_id: m.user_id, role };
}

/** Changes a member's role (`set_member_role()`); an organisation keeps an owner. */
export async function setMemberRole(db: Db, m: { organisation_id: string; user_id: string; role: string }): Promise<{ organisation_id: string; user_id: string; role: string }> {
  await db.query('select set_member_role($1, $2, $3::member_role)', [m.organisation_id, m.user_id, m.role]);
  return { organisation_id: m.organisation_id, user_id: m.user_id, role: m.role };
}

/** Removes a member (`remove_member()`); an organisation keeps an owner. */
export async function removeMember(db: Db, organisationId: string, userId: string): Promise<{ organisation_id: string; user_id: string; removed: true }> {
  await db.query('select remove_member($1, $2)', [organisationId, userId]);
  return { organisation_id: organisationId, user_id: userId, removed: true };
}

// ---------------------------------------------------------------------------
// Invitations — a membership, a share or an account offered by email
// ---------------------------------------------------------------------------

/** An invitation as it was just written: the token is in the answer once, and nowhere else. */
export interface Invited {
  invitation_id: string;
  token: string;
  expires_at: string;
}

/**
 * Offers a role in an organisation, or in one of its projects, to an address (`invite_member()`).
 * Whoever holds `shares.manage`; only an owner offers ownership. Inviting the same address to the
 * same place again withdraws the invitation still open.
 */
export async function inviteMember(db: Db, i: { organisation_id: string; email: string; role: string; project_id?: string | undefined }): Promise<Invited> {
  return first(db, 'select invitation_id, token, expires_at from invite_member($1, $2, $3, $4)', [i.organisation_id, i.email, i.role, i.project_id ?? null]);
}

/** Offers the account of a participant to the end customer it is (`invite_participant()`). */
export async function inviteParticipant(db: Db, i: { participant_id: string; email: string }): Promise<Invited> {
  return first(db, 'select invitation_id, token, expires_at from invite_participant($1, $2)', [i.participant_id, i.email]);
}

/** The invitations of an organisation still open: who was invited, to what, until when. Never a token. */
export async function listInvitations(db: Db, organisationId: string) {
  return rows<{ id: string; email: string; role: string; project_id: string | null; participant_id: string | null; created_at: string; expires_at: string }>(db,
    `select id, email, role, project_id, participant_id, created_at, expires_at from invitations
      where organisation_id = $1 and accepted_at is null and revoked_at is null and expires_at > now()
      order by created_at, id`,
    [organisationId]);
}

/** Withdraws an invitation not yet accepted (`revoke_invitation()`); a second call changes nothing. */
export async function revokeInvitation(db: Db, invitationId: string): Promise<{ id: string; email: string; revoked_at: string }> {
  return first(db, 'select id, email, revoked_at from revoke_invitation($1)', [invitationId]);
}

/**
 * Takes every invitation still open to the address of the person signed in (`accept_invitations()`),
 * as an application does when a person signs in; says how many. A session that names a person by
 * their id alone carries no address, and is refused as `sign_in_required`.
 */
export async function acceptInvitations(db: Db): Promise<{ accepted: number }> {
  return first(db, 'select accept_invitations() as accepted', []);
}

// ---------------------------------------------------------------------------
// Keys — an owner's gestures (decision 0046)
// ---------------------------------------------------------------------------

/** Issues a key on an organisation; the secret is in the answer once, and nowhere else. */
export async function createApiKey(db: Db, k: { organisation_id: string; name: string; capabilities?: string[]; expires_at?: string }) {
  return first<{ api_key_id: string; secret: string; prefix: string; capabilities: string[]; expires_at: string | null }>(db,
    'select * from nexgen.create_api_key($1, $2, $3::text[], $4)',
    [k.organisation_id, k.name, `{${(k.capabilities ?? ['data.read']).join(',')}}`, k.expires_at ?? null]);
}

/** The keys of an organisation, never their secret. */
export async function listApiKeys(db: Db, organisationId: string) {
  return rows(db, 'select * from nexgen.list_api_keys($1)', [organisationId]);
}

/**
 * Replaces a key without a gap (`rotate_api_key()`): a new key with its name, capabilities and lifetime, its
 * secret in the answer once, and the old key still valid for the overlap (`'1 hour'`, `'7 days'`; one day when
 * none is given), then refused as expired.
 */
export async function rotateApiKey(db: Db, apiKeyId: string, overlap?: string) {
  type Rotated = { api_key_id: string; secret: string; prefix: string; capabilities: string[]; expires_at: string | null; replaces: string; replaced_until: string };
  return overlap === undefined
    ? first<Rotated>(db, 'select * from nexgen.rotate_api_key($1)', [apiKeyId])
    : first<Rotated>(db, 'select * from nexgen.rotate_api_key($1, $2::interval)', [apiKeyId, overlap]);
}

/** Delegates a key to one participant of its organisation (`delegate_api_key()`), for the app of a final customer; `null` lifts the delegation. */
export async function delegateApiKey(db: Db, apiKeyId: string, participantId: string | null) {
  return first<{ id: string; prefix: string; participant_id: string | null }>(db,
    'select * from nexgen.delegate_api_key($1, $2)', [apiKeyId, participantId]);
}

/** Names the networks a key is used from (`restrict_api_key()`, `203.0.113.0/24`…); an empty list lifts the restriction. */
export async function restrictApiKey(db: Db, apiKeyId: string, networks: string[]) {
  return first<{ id: string; prefix: string; allowed_networks: string[] | null }>(db,
    'select * from nexgen.restrict_api_key($1, $2::cidr[])', [apiKeyId, `{${networks.join(',')}}`]);
}

/** Withdraws a key, at once. */
export async function revokeApiKey(db: Db, apiKeyId: string): Promise<{ id: string; revoked: true }> {
  await db.query('select nexgen.revoke_api_key($1)', [apiKeyId]);
  return { id: apiKeyId, revoked: true };
}

// ---------------------------------------------------------------------------
// Computing — the code of a module, handed in
// ---------------------------------------------------------------------------

/**
 * The computations of the modules that are code rather than functions of
 * the schema. Each takes the request of its module and writes its own
 * estimate or settlement, with its provenance. A surface started without
 * one answers `computation_not_loaded`.
 */
export interface Computations {
  'solar.size'?: (db: Db, request: never) => Promise<unknown>;
  'battery.size'?: (db: Db, request: never) => Promise<unknown>;
  'solar.yield'?: (db: Db, request: never) => Promise<unknown>;
  'community.settle'?: (db: Db, request: never) => Promise<unknown>;
  'charging.size'?: (db: Db, request: never) => Promise<unknown>;
  'heat.settle'?: (db: Db, request: never) => Promise<unknown>;
}
export type ComputationName = keyof Computations;
export const COMPUTATIONS: ComputationName[] = ['solar.size', 'battery.size', 'solar.yield', 'community.settle', 'charging.size', 'heat.settle'];

/** Runs a module's computation with the request it takes, after checking the module is installed. */
export async function compute(db: Db, computations: Computations, name: ComputationName, request: Record<string, unknown>): Promise<unknown> {
  await requireModule(db, name.split('.')[0]!);
  const fn = computations[name];
  if (fn === undefined) throw new GestureError(`computation_not_loaded: ${name} is the code of its module, and this surface was started without it`);
  return fn(db, request as never);
}

export interface PvYieldAtInput {
  project_id: string;
  /** The participant's name: the place, the roof, the client. */
  name: string;
  /** ISO 3166-1 alpha-2: the country is data of the place, never assumed. */
  country: string;
  lon: number;
  lat: number;
  time_zone?: string;
  kwp: number;
  /** Degrees clockwise from true north: 180 faces south. */
  azimuth_deg: number;
  tilt_deg: number;
  /** A whole calendar year PVGIS covers; without it, the mean of every year it covers. */
  year?: number;
  /**
   * The system loss the person says for this place, a fraction (0.025 for
   * 2.5 %): set on the participant as `system_loss`, where any other
   * surface reads it too; without it, the cascade answers (decision 0055).
   */
  system_loss?: number;
  profileCode?: string;
}

/**
 * The yield of a PV system at a point, in one gesture: the participant
 * joins the project at that point, its PV system is described with one
 * array (`describePvSystem()`), the `solar` module estimates its yield for
 * the year asked, or as the mean of every year PVGIS covers (`solar.yield`),
 * and it is read back by calendar month through `resample()`, in UTC, the
 * mean of the years. The system loss is the place's: the one given is set
 * on the participant, and the estimate says the level it was read at.
 */
export async function estimatePvYieldAt(db: Db, computations: Computations, p: PvYieldAtInput) {
  const place = { country: p.country, geometry: { type: 'Point', coordinates: [p.lon, p.lat, 0] }, location_precision: 'rooftop' };
  const participant = await addParticipant(db, { project_id: p.project_id, name: p.name, place, category: 'prosumer', ...(p.time_zone ? { time_zone: p.time_zone } : {}) });
  if (p.system_loss !== undefined) {
    await db.query(`select set_attribute('participant', $1, 'system_loss', $2::jsonb, null, null, 'said by the person', 'estimated')`, [participant.id, JSON.stringify(p.system_loss)]);
  }
  const system = await describePvSystem(db, {
    participant_id: participant.id, name: 'PV system', kwp: p.kwp,
    arrays: [{ name: 'Array 1', azimuth_deg: p.azimuth_deg, tilt_deg: p.tilt_deg }],
  });
  const estimate = await compute(db, computations, 'solar.yield', {
    deviceId: system.device_id, ...(p.year !== undefined ? { years: { from: p.year, to: p.year } } : {}), ...(p.profileCode ? { profileCode: p.profileCode } : {}),
  }) as { estimateId: string; seriesId: string; annualKwh: number; kwhPerKwp: number; kwp: number };
  const { provenance, years, system_loss } = await first<{ provenance: string; years: { from: number; to: number }; system_loss: Record<string, unknown> | null }>(db,
    `select provenance, inputs -> 'weather' -> 'years' years, inputs -> 'system_loss' system_loss from solar.estimates where id = $1`, [estimate.estimateId]);
  const n = years.to - years.from + 1;
  const byMonth = new Map<number, number>();
  for (const b of await resample(db, estimate.seriesId, `${years.from}-01-01T00:00:00Z`, `${years.to + 1}-01-01T00:00:00Z`, '1 month', { timeZone: 'UTC' })) {
    if (b.value === null) continue;
    const month = Number(b.bucket.slice(5, 7));
    byMonth.set(month, (byMonth.get(month) ?? 0) + Number(b.value));
  }
  const months = [...byMonth.entries()].sort(([a], [b]) => a - b).map(([month, kwh]) => ({ month, kwh: Math.round((kwh / n) * 10) / 10 }));
  return {
    participant_id: participant.id, device_id: system.device_id, estimate_id: estimate.estimateId,
    annual_kwh: estimate.annualKwh, kwh_per_kwp: estimate.kwhPerKwp, years, system_loss, provenance, months,
  };
}
