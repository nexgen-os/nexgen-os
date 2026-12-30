// A PV yield as an estimate that says what it was computed from (decision 0012).
//
// Two profiles run here. `pvgis_like` is the cheapest one to verify: PVGIS
// itself does the computation (its irradiance, its DEM horizon, its one
// aggregate loss). `pvwatts` computes here (`pvwatts.ts`): the hourly
// plane-of-array irradiance, temperature and wind of a reanalysis read
// through a weather connector (Open-Meteo's ERA5 archive), a Faiman cell
// temperature, the PVWatts DC model, the profile's losses, a typical year
// chosen month by month in the participant's local calendar, and optionally an
// annual anchored on PVGIS.
//
// Either way the estimate records the system, the arrays, the weather and its
// period, the models and losses, and the conventions the series are written
// in. The hourly energy lands as a `simulated` series on the PV system, the
// air temperature on its participant; the estimate keeps the summary. Engines run
// outside Postgres; the database holds the parameters, the series and the
// estimate.
//
// With an external engine (decision 0013), the profile and the engine are
// two axes: the profile chooses the weather, the models and the losses, the
// engine computes. The estimate builds the engine's `pv_yield` request from the
// same system, arrays and profile, reads the weather through the same
// connector, and stores what the engine answers as it comes.

import type { Db } from '@nexgen-os/core';
import type { CollectedSeries, SeriesPoint, WeatherProvider } from '@nexgen-os/core';
import { openMeteo } from '@nexgen-os/open-meteo';
import { pvgis, type PvgisSystem } from '@nexgen-os/pvgis';
import { ENGINE_CONTRACT, describeEngine, runEngine, type EngineSpec } from '@nexgen-os/core';
import { PVLIB_ENGINE, engineUnit, type EngineSeries, type PvYieldArray, type PvYieldRequest, type PvYieldResult } from '@nexgen-os/core';
import {
  POA_MAX_W_M2,
  alignWeather,
  anchoringFactor,
  arrayEnergy,
  checkedGamma,
  cleanWeather,
  meanAnnualOverCoveredYears,
  multiYearMeanAnnual,
  remainingAfterLosses,
  rescaleFactor,
  scaled,
  selectTypicalMonths,
  toYearGrid,
  total,
  typicalYear,
  withSoiling,
  withinLocalYears,
} from '@nexgen-os/solar';
import { sandiaFromOnd, sandiaTimes } from './inverter.js';
import { lossChain, writeEstimate, type OwnedSeries } from './estimates.js';

export const ENGINE_VERSION = 'pvgis-5.3+solar-0.3.0';
export const PVWATTS_ENGINE_VERSION = 'solar-pvwatts-0.3.0';

/** The Open-Meteo dataset the `pvwatts` profile reads: ERA5 alone, not Open-Meteo's blend of reanalyses. */
const WEATHER_MODEL = 'era5';

export interface YieldRequest {
  deviceId: string;
  /**
   * The calendar years computed. `pvgis_like` may leave them out: every year
   * PVGIS's radiation database covers, averaged as its PV calculator does.
   */
  years?: { from: number; to: number };
  /** Default `pvgis_like`. `pvgis_like` runs through PVGIS, `pvwatts` here. */
  profileCode?: string;
  /** PVGIS radiation database to force (`PVGIS-SARAH3`, `PVGIS-ERA5`); default: PVGIS's choice for the place. */
  raddatabase?: string;
  /** `pvwatts`: temperature coefficient of power, 1/°C, for the arrays whose module product is not a `pvwatts` one with its `gamma_pdc`. */
  gammaPdc?: number;
  /** `pvwatts`: one typical year (default), or with `false` the real years as they are. */
  typicalYear?: boolean;
  /** `pvwatts`: anchor each array's annual on PVGIS's yearly yield for the same array. Default: no anchoring. */
  anchor?: 'pvgis' | 'none';
  /**
   * An external engine that computes the profile (`pvlib`): its name, and
   * the command that starts it unless `NEXGEN_ENGINE_<NAME>` gives it. The
   * profile is then required; any profile whose models the engine has is computed.
   */
  engine?: Pick<EngineSpec, 'name' | 'command' | 'timeoutMs'>;
  /** An estimate this computation replaces: it keeps its id and takes the new inputs, provenance, results and series. */
  replaces?: string;
}

export interface YieldResult {
  estimateId: string;
  seriesId: string;
  annualKwh: number;
  kwhPerKwp: number;
  kwp: number;
  /** The irradiance dataset: PVGIS's radiation database, or the input reanalysis. */
  radiationDb: string;
}

type PvgisClient = ReturnType<typeof pvgis>;

/** The connectors an estimate reads; each defaults to the open one. */
export interface YieldClients {
  pvgis?: PvgisClient;
  weather?: WeatherProvider;
}

interface SystemRow {
  organisation_id: string;
  participant_id: string;
  /** IANA time zone of the participant's place. */
  time_zone: string | null;
  kwp_dc: string | null;
  lon: number | null;
  lat: number | null;
}

interface ArrayRow {
  /** Null for the one array of a system described without arrays. */
  id: string | null;
  name: string;
  azimuth_deg: string | null;
  tilt_deg: string | null;
  mounting: string;
  kwp_dc: string | null;
  /** From the array's module product when it is a `pvwatts` one. */
  gamma_pdc: number | null;
  bifacial: boolean;
  albedo: string | null;
  module_model: string | null;
  module_parameters: Record<string, unknown> | null;
  module_count: number | null;
  modules_per_string: number | null;
  strings: number | null;
  inverter_product_id: string | null;
  inverter_model: string | null;
  inverter_parameters: Record<string, unknown> | null;
  inverter_count: number | null;
}

interface PvArray extends Omit<ArrayRow, 'azimuth_deg' | 'tilt_deg' | 'kwp_dc' | 'albedo'> {
  kwp: number;
  azimuth_deg: number;
  tilt_deg: number;
  albedo: number | null;
  /** The soiling the place says (`solar.soiling_of`), null when none does. */
  soiling: Resolved | null;
}

/** A parameter as `parameter_of()` resolves it (`soiling_loss`, `system_loss`): the value and where it was found. */
interface Resolved {
  value: number;
  level: string;
  object_id?: string;
  country?: string;
  region?: string;
  source_code: string | null;
  reference: string | null;
  valid_from: string | null;
}

interface ProfileRow {
  losses: { code: string; pct: number | null }[];
  decomposition_model: string | null;
  transposition_model: string | null;
  iam_model: string | null;
  spectral_model: string | null;
  temperature_model: string | null;
  temperature_params: Record<string, number>;
}

interface Context {
  device: SystemRow;
  where: { lon: number; lat: number };
  profile: ProfileRow;
  arrays: PvArray[];
  kwp: number;
  /** The `system_loss` the profile's aggregate loss was given, null when the profile names none. */
  systemLoss: Resolved | null;
}

const CONVENTIONS = { azimuth: 'degrees clockwise from true north', time: 'interval start, UTC', energy: 'kWh per hour' };

/** PVGIS knows two mountings: on a building, or free-standing. */
const PVGIS_MOUNTING: Record<string, PvgisSystem['mounting']> = {
  open_rack: 'free',
  tracker: 'free',
  floating: 'free',
  roof_parallel: 'building',
  semi_integrated: 'building',
  insulated: 'building',
};

export async function estimateYield(db: Db, request: YieldRequest, clients: YieldClients | PvgisClient = {}): Promise<YieldResult> {
  // A PVGIS client alone is what the `pvgis_like` profile needs.
  const given: YieldClients = 'hourly' in clients ? { pvgis: clients } : clients;
  if (request.engine && !request.profileCode) throw new Error('profile_required: an estimate with an engine names the yield profile the engine computes');
  const profileCode = request.profileCode ?? 'pvgis_like';
  if (!request.engine && profileCode !== 'pvgis_like' && profileCode !== 'pvwatts') {
    throw new Error(`profile_not_computable_here: ${profileCode} needs an engine; pvgis_like runs through PVGIS, pvwatts here`);
  }
  if (!request.years && (request.engine || profileCode !== 'pvgis_like')) throw new Error(`years_required: ${profileCode} computes the years it is given; only pvgis_like averages every year PVGIS covers`);
  if (request.years && !(request.years.from <= request.years.to)) throw new Error(`years_reversed: ${request.years.from} to ${request.years.to}`);
  // `pvwatts` and the engines cut days and months in the participant's local calendar.
  const context = await loadContext(db, request.deviceId, profileCode, profileCode === 'pvwatts' || request.engine !== undefined, request.years);
  if (request.engine) return estimateWithEngine(db, request, profileCode, context, given.weather ?? openMeteo());
  return profileCode === 'pvgis_like'
    ? estimatePvgisLike(db, request, context, given.pvgis ?? pvgis())
    : estimatePvwatts(db, request, context, given.weather ?? openMeteo(), given.pvgis ?? pvgis());
}

/** The system, its position, its arrays (or one for the whole system) and the profile, checked. */
async function loadContext(db: Db, deviceId: string, profileCode: string, needsTimeZone: boolean, years: { from: number } | undefined): Promise<Context> {
  const device = (
    await db.query<SystemRow>(
      `select d.organisation_id, d.participant_id, s.time_zone, coalesce(p.kwp_dc, d.rated_power_kw) kwp_dc,
              ST_X(ST_Centroid(s.geometry)) lon, ST_Y(ST_Centroid(s.geometry)) lat
         from solar.devices p
         join devices d on d.id = p.id
         join participants s on s.id = d.participant_id
        where p.id = $1`,
      [deviceId],
    )
  ).rows[0];
  if (!device) throw new Error(`device_not_found: ${deviceId}`);
  if (device.lon === null || device.lat === null) throw new Error('participant_without_position: the participant of the PV system has no geometry');
  if (needsTimeZone && !device.time_zone) throw new Error(`time_zone_required: the participant of the PV system has no time zone; ${profileCode} cuts days and months in it`);

  const stored = (
    await db.query<ProfileRow>(
      `select losses, decomposition_model, transposition_model, iam_model, spectral_model, temperature_model, temperature_params
         from solar.yield_profiles where code = $1`,
      [profileCode],
    )
  ).rows[0];
  if (!stored) throw new Error(`yield_profile_unknown: ${profileCode}`);
  // The aggregate loss a profile names without a value is the place's (decision 0055).
  const fromYear = years?.from ?? null;
  const systemLoss = stored.losses.some((l) => l.code === 'system' && l.pct === null) ? await systemLossOf(db, deviceId, fromYear) : null;
  const profile = systemLoss ? { ...stored, losses: withSystemLoss(stored.losses, systemLoss.value) } : stored;

  let rows = (
    await db.query<ArrayRow>(
      `select a.id, a.name, a.azimuth_deg, a.tilt_deg, a.mounting, a.kwp_dc, a.bifacial, a.albedo,
              case when m.model = 'pvwatts' then (m.parameters ->> 'gamma_pdc')::float8 end gamma_pdc,
              m.model module_model, m.parameters module_parameters, a.module_count, a.modules_per_string, a.strings,
              a.inverter_product_id, i.model inverter_model, i.parameters inverter_parameters, a.inverter_count
         from solar.pv_arrays a
         left join solar.module_products m on m.id = a.module_product_id
         left join solar.inverter_products i on i.id = a.inverter_product_id
        where a.device_id = $1 and a.variant_id is null
        order by a.name, a.id`,
      [deviceId],
    )
  ).rows;
  if (rows.length === 0) {
    // A system described without arrays has no orientation: an array carries it, with its own azimuth and tilt.
    rows = [{
      id: null, name: 'whole system', azimuth_deg: null, tilt_deg: null, mounting: 'roof_parallel', kwp_dc: device.kwp_dc, gamma_pdc: null, bifacial: false, albedo: null,
      module_model: null, module_parameters: null, module_count: null, modules_per_string: null, strings: null, inverter_product_id: null, inverter_model: null, inverter_parameters: null, inverter_count: null,
    }];
  }
  const arrays: PvArray[] = [];
  for (const a of rows) {
    if (a.azimuth_deg === null || a.tilt_deg === null) throw new Error(`array_without_orientation: ${a.name}`);
    if (a.kwp_dc === null || Number(a.kwp_dc) <= 0) throw new Error(`array_without_power: ${a.name}`);
    arrays.push({
      ...a, kwp: Number(a.kwp_dc), azimuth_deg: Number(a.azimuth_deg), tilt_deg: Number(a.tilt_deg),
      gamma_pdc: a.gamma_pdc === null ? null : Number(a.gamma_pdc), albedo: a.albedo === null ? null : Number(a.albedo),
      soiling: await soilingOf(db, deviceId, a.id ?? deviceId, fromYear),
    });
  }
  return { device, where: { lon: device.lon, lat: device.lat }, profile, arrays, kwp: arrays.reduce((s, a) => s + a.kwp, 0), systemLoss };
}

/** The start of the first year asked where the system ($1) is, or now when the years are PVGIS's whole coverage. */
const AT = `coalesce(day_start('device', $1, make_date($2, 1, 1)), now())`;

/**
 * The soiling an array (or the system, for the array of a system described
 * without arrays) is computed with, as it holds at the start of the first
 * year asked: its own, its system's, its participant's, its organisation's, its
 * pack's; null when none says it.
 */
async function soilingOf(db: Db, deviceId: string, objectId: string, fromYear: number | null): Promise<Resolved | null> {
  const row = (await db.query<{ soiling: Resolved | null }>(
    `select solar.soiling_of($3, ${AT}) soiling`, [deviceId, fromYear, objectId])).rows[0];
  return row.soiling ? { ...row.soiling, value: Number(row.soiling.value) } : null;
}

/**
 * The system loss of a PV system, as `parameter_of()` resolves it at the
 * start of the first year asked: the system's own, its participant's, its
 * project's, its organisation's, its country's, then the generic level this
 * module publishes. A place that says none of them raises `parameter_missing`.
 */
async function systemLossOf(db: Db, deviceId: string, fromYear: number | null): Promise<Resolved> {
  const { found } = (await db.query<{ found: Resolved }>(
    `select parameter_of('device', $1, 'system_loss', ${AT}) found`, [deviceId, fromYear])).rows[0];
  const value = Number(found.value);
  if (!(value >= 0 && value < 1)) throw new Error(`system_loss_out_of_range: ${found.value}; system_loss is a fraction, 0 to 1 (0.14 for 14 %)`);
  return { ...found, value };
}

/** The losses of a profile with the place's system loss given to its aggregate `system` loss, as a percentage. */
function withSystemLoss(losses: ProfileRow['losses'], fraction: number): ProfileRow['losses'] {
  return losses.map((l) => (l.code === 'system' && l.pct === null ? { code: 'system', pct: Math.round(fraction * 100 * 1e9) / 1e9 } : l));
}

/** What an estimate records of the system loss it read: the fraction and where it was found. */
function systemLossInput(systemLoss: Resolved | null): Record<string, unknown> {
  if (!systemLoss) return {};
  const { value, ...found } = systemLoss;
  return { system_loss: { fraction: value, ...found } };
}

/** The losses an array is computed with: the profile's, with the place's soiling in place of the profile's. */
function lossesOf(profile: ProfileRow, a: PvArray): { code: string; pct: number | null }[] {
  return withSoiling(profile.losses, a.soiling?.value ?? null).losses;
}

/** What an estimate records of an array's soiling: the place's, where it was found, and whether it was applied. */
function soilingInput(profile: ProfileRow, a: PvArray): Record<string, unknown> {
  if (!a.soiling) return {};
  const { applied } = withSoiling(profile.losses, a.soiling.value);
  const { value, ...found } = a.soiling;
  return {
    soiling: {
      fraction: value, ...found, applied,
      ...(applied ? {} : { why: 'the profile has no soiling loss of its own; its aggregate loss includes one' }),
    },
  };
}

/** The days of weather an estimate reads for whole local years: one day more on each side, the values outside cut later. */
function weatherPeriod(years: { from: number; to: number }): { from: string; to: string } {
  return { from: `${years.from - 1}-12-31`, to: `${years.to + 1}-01-01` };
}

/** γ of an array: its `pvwatts` module product's, else the request's, checked. */
function gammaOf(a: PvArray, request: YieldRequest): { gamma: number; source: 'module_product' | 'request' } {
  const gamma = a.gamma_pdc ?? request.gammaPdc;
  if (gamma === undefined || !Number.isFinite(gamma)) throw new Error(`gamma_unknown: array ${a.name} has no pvwatts module product with gamma_pdc, and the request gives no gammaPdc`);
  return { gamma: checkedGamma(gamma), source: a.gamma_pdc !== null ? 'module_product' : 'request' };
}

/** What PVGIS is told about an array. */
function pvgisSpec(a: PvArray, systemLossPct: number): PvgisSystem {
  return { kwp: a.kwp, azimuth_deg: a.azimuth_deg, tilt_deg: a.tilt_deg, mounting: PVGIS_MOUNTING[a.mounting] ?? 'building', system_loss_pct: systemLossPct };
}

async function estimatePvgisLike(db: Db, request: YieldRequest, { device, where, profile, arrays, kwp, systemLoss }: Context, client: PvgisClient): Promise<YieldResult> {
  // PVGIS takes one aggregate loss per array.
  const perArray = [];
  for (const a of arrays) {
    const spec = pvgisSpec(a, round(lossesOf(profile, a).reduce((sum, l) => sum + Number(l.pct), 0)));
    perArray.push({ array: a, spec, answer: await client.hourly(where, spec, request.years, { raddatabase: request.raddatabase }) });
  }

  // Energies add up across arrays, hour by hour; the temperature is the participant's, taken once.
  const energy = sumSeries(perArray.map((x) => x.answer.series.find((s) => s.quantity_code === 'production_energy')!));
  const temperature = perArray[0].answer.series.find((s) => s.quantity_code === 'temperature')!;
  const owned: OwnedSeries[] = [
    { key: 'production', objectKind: 'device', objectId: request.deviceId, sourceCode: client.source_code, series: energy },
    { key: 'temperature', objectKind: 'participant', objectId: device.participant_id, sourceCode: client.source_code, series: temperature },
  ];

  // Without years asked, the years PVGIS covered: its multi-year mean.
  const years = request.years ?? { from: perArray[0].answer.meta.year_min, to: perArray[0].answer.meta.year_max };
  const nYears = years.to - years.from + 1;
  const annualKwh = round(energy.values.reduce((s, v) => s + v.value, 0) / nYears);
  const radiationDb = perArray[0].answer.meta.radiation_db;
  const { estimateId, results } = await writeEstimate(db, {
    provenance: ENGINE_VERSION,
    deviceId: request.deviceId,
    inputs: {
      profile: 'pvgis_like',
      weather: { source: client.source_code, radiation_db: radiationDb, meteo_db: perArray[0].answer.meta.meteo_db, years, ...(request.years ? {} : { years_asked: 'every year the radiation database covers' }), horizon: perArray[0].answer.meta.horizon },
      arrays: perArray.map((x) => ({
        kwp: x.spec.kwp, azimuth_deg: x.spec.azimuth_deg, tilt_deg: x.spec.tilt_deg, mounting: x.spec.mounting,
        ...soilingInput(profile, x.array), ...(x.array.soiling ? { system_loss_pct: x.spec.system_loss_pct } : {}),
      })),
      losses: profile.losses,
      ...systemLossInput(systemLoss),
      conventions: CONVENTIONS,
    },
    owned,
    results: (ids) => ({ series_id: ids.production, annual_kwh: annualKwh, kwh_per_kwp: round(annualKwh / kwp), kwp }),
    replaces: request.replaces,
    losses: lossChain('pvgis_like', profile.losses, arrays, { system: systemLoss }),
  });
  return { estimateId, seriesId: results.series_id as string, annualKwh, kwhPerKwp: round(annualKwh / kwp), kwp, radiationDb };
}

async function estimatePvwatts(db: Db, request: YieldRequest, { device, where, profile, arrays, kwp, systemLoss }: Context, weather: WeatherProvider, reference: PvgisClient): Promise<YieldResult> {
  if (!weather.history) throw new Error(`weather_without_history: ${weather.source_code} gives no past weather`);
  if (profile.temperature_model !== 'faiman') throw new Error(`temperature_model_not_runnable_here: ${profile.temperature_model}; this engine has Faiman`);
  const u0 = Number(profile.temperature_params.u0);
  const u1 = Number(profile.temperature_params.u1);
  if (!Number.isFinite(u0) || !Number.isFinite(u1)) throw new Error('temperature_params_missing: the faiman model needs u0 and u1');
  const remainingFraction = remainingAfterLosses(profile.losses);
  const anchored = request.anchor === 'pvgis';
  const typical = request.typicalYear !== false;
  const timeZone = device.time_zone!;
  const years = request.years!;
  // The years are the participant's: one day more on each side is read, then
  // every value outside the local years is left out.
  const period = weatherPeriod(years);
  const local = (points: SeriesPoint[]) => withinLocalYears(points, timeZone, years);

  let placeTemperature: CollectedSeries | null = null;
  const perArray = [];
  for (const a of arrays) {
    const { gamma, source: gammaSource } = gammaOf(a, request);
    const remaining = a.soiling ? remainingAfterLosses(lossesOf(profile, a)) : remainingFraction;
    const answer = await weather.history(where, period.from, period.to, {
      quantities: ['poa_irradiance', 'temperature', 'wind_speed'], tilt_deg: a.tilt_deg, azimuth_deg: a.azimuth_deg, model: WEATHER_MODEL,
    });
    const read = (q: string) => answer.find((s) => s.quantity_code === q)?.values ?? [];
    if (!placeTemperature) {
      const t = answer.find((s) => s.quantity_code === 'temperature');
      if (t) placeTemperature = { ...t, values: local(t.values) };
    }
    const { hours, stats } = cleanWeather(alignWeather(local(read('poa_irradiance')), read('temperature'), read('wind_speed')));
    const energy = arrayEnergy(hours, { kwp: a.kwp, gammaPdc: gamma }, { u0, u1, remainingFraction: remaining });
    const modelled = multiYearMeanAnnual(toYearGrid(energy, timeZone));
    let anchoring: { annual_kwh: number; factor: number; radiation_db: string; meteo_db: string } | null = null;
    if (anchored) {
      const yearly = await reference.yearly(where, pvgisSpec(a, round((1 - remaining) * 100)), { raddatabase: request.raddatabase });
      anchoring = { annual_kwh: yearly.annual_kwh, factor: anchoringFactor(yearly.annual_kwh, modelled), radiation_db: yearly.meta.radiation_db, meteo_db: yearly.meta.meteo_db };
    }
    perArray.push({ array: a, remaining, gamma, gammaSource, hours: hours.length, stats, modelled, anchoring, energy: anchoring ? scaled(energy, anchoring.factor) : energy });
  }

  // Energies add up across arrays, hour by hour. The typical months are
  // chosen once, on the system's energy, so that every array reads the
  // weather of the same days.
  const realYears = sumPoints(perArray.map((x) => x.energy));
  const grid = toYearGrid(realYears, timeZone);
  const months = typical ? selectTypicalMonths(grid) : null;
  let energy = realYears;
  let temperature = placeTemperature?.values ?? [];
  let rescale = 1;
  let fromMean = 0;
  let annual: number;
  let yearsCovered: number[] | null = null;
  if (months) {
    const year = typicalYear(grid, months, years.to, timeZone);
    rescale = rescaleFactor(multiYearMeanAnnual(grid), total(year.points));
    energy = scaled(year.points, rescale);
    fromMean = year.fromMean;
    annual = total(energy);
    if (placeTemperature) temperature = typicalYear(toYearGrid(temperature, timeZone), months, years.to, timeZone).points;
  } else {
    const covered = meanAnnualOverCoveredYears(realYears, timeZone, years);
    annual = covered.annual;
    yearsCovered = covered.yearsCovered;
  }

  const name = months ? `typical year ${years.from}-${years.to}` : null;
  const owned: OwnedSeries[] = [
    { key: 'production', objectKind: 'device', objectId: request.deviceId, sourceCode: weather.source_code, name, series: { quantity_code: 'production_energy', value_kind: 'interval', step: '1 hour', values: rounded(energy) } },
    ...(placeTemperature ? [{ key: 'temperature', objectKind: 'participant', objectId: device.participant_id, sourceCode: weather.source_code, name, series: { ...placeTemperature, values: rounded(temperature) } }] : []),
  ];

  const annualKwh = round(annual);
  const modelledTotal = perArray.reduce((s, x) => s + x.modelled, 0);
  const anchoredTotal = perArray.reduce((s, x) => s + (x.anchoring?.annual_kwh ?? 0), 0);
  const { estimateId, results } = await writeEstimate(db, {
    provenance: PVWATTS_ENGINE_VERSION,
    deviceId: request.deviceId,
    inputs: {
      profile: 'pvwatts',
      weather: {
        source: weather.source_code,
        model: WEATHER_MODEL,
        years,
        period,
        time_zone: timeZone,
        quantities: { poa_irradiance: 'global_tilted_irradiance, transposed by the source', temperature: 'air at 2 m', wind_speed: 'at 10 m' },
        time: 'preceding-hour means dated at the start of their hour; instants averaged over each hour',
        horizon: 'none',
      },
      years_covered: yearsCovered,
      arrays: perArray.map((x) => ({
        name: x.array.name, kwp: x.array.kwp, azimuth_deg: x.array.azimuth_deg, tilt_deg: x.array.tilt_deg, mounting: x.array.mounting,
        ...(x.array.bifacial ? { bifacial: 'not modelled' } : {}),
        ...(x.array.albedo !== null ? { albedo: 'not applied: the ground reflection is the weather source\'s transposition' } : {}),
        ...soilingInput(profile, x.array), ...(x.array.soiling ? { remaining_fraction: round(x.remaining) } : {}),
        gamma_pdc: x.gamma, gamma_source: x.gammaSource, hours: x.hours, cleaning: x.stats,
        modelled_annual_kwh: round(x.modelled), anchoring_factor: x.anchoring ? round(x.anchoring.factor) : null,
      })),
      model: {
        transposition: 'by the weather source',
        temperature: { model: 'faiman', u0, u1 },
        dc: 'pvwatts, reference 25 °C',
        poa_max_w_m2: POA_MAX_W_M2,
        not_modelled: ['inverter efficiency', 'clipping', 'incidence angle', 'spectrum', 'horizon in the hourly shape', 'bifacial rear-side gain'],
      },
      losses: profile.losses,
      ...systemLossInput(systemLoss),
      remaining_fraction: round(remainingFraction),
      typical_year: months
        ? {
            method: 'month by month in the participant\'s local standard time, the real month whose daily energies are closest to all years (Finkelstein-Schafer on daily energy, at least 95 % of the hours, the most recent year on a tie), an hour the chosen month lacks taken from the multi-year mean of that hour, scaled to the mean annual total over the years used',
            months,
            hours_from_mean: fromMean,
            rescale_factor: round(rescale),
            calendar_year: years.to,
            leap_hours_left_out: grid.leapHoursLeftOut,
          }
        : null,
      anchoring: anchored
        ? { source: reference.source_code, radiation_db: perArray[0].anchoring!.radiation_db, meteo_db: perArray[0].anchoring!.meteo_db, annual_kwh: round(anchoredTotal), modelled_annual_kwh: round(modelledTotal), factor: round(anchoredTotal / modelledTotal) }
        : { source: 'none' },
      conventions: {
        ...CONVENTIONS,
        losses: 'each applies to what the previous ones left',
        days: 'local standard time of the participant\'s time zone',
        typical_year: 'simulated, 365-day grid, 29 February left out',
        real_years: 'the mean annual total over the years covered, a year counting with at least 95 % of its hours',
      },
    },
    owned,
    results: (ids) => ({ series_id: ids.production, annual_kwh: annualKwh, kwh_per_kwp: round(annualKwh / kwp), kwp, typical_months: months, years_covered: yearsCovered }),
    replaces: request.replaces,
    losses: lossChain('pvwatts', profile.losses, arrays, { system: systemLoss }),
  });
  return { estimateId, seriesId: results.series_id as string, annualKwh, kwhPerKwp: round(annualKwh / kwp), kwp, radiationDb: WEATHER_MODEL.toUpperCase() };
}

/**
 * The strings of an array. Two of its module count, its modules per string
 * and its strings give the third; its module count alone is one string.
 */
function layoutOf(a: PvArray): { modules_per_string: number; strings: number } {
  const { module_count: count, modules_per_string: perString, strings } = a;
  if (perString !== null && strings !== null) return { modules_per_string: perString, strings };
  if (count === null) throw new Error(`array_without_layout: ${a.name} has ${a.module_model} module parameters but neither its module count nor both its strings and the modules of each`);
  const given = perString ?? strings ?? 1;
  if (count % given !== 0) throw new Error(`array_without_layout: the ${count} modules of ${a.name} are not whole strings (${perString !== null ? 'modules_per_string' : 'strings'} ${given})`);
  return perString !== null ? { modules_per_string: perString, strings: count / perString } : { modules_per_string: count / given, strings: given };
}

/** The engine's module and layout for an array: its module product's physics, or the PVWatts DC model on its power and γ. */
function engineModule(a: PvArray, request: YieldRequest): Pick<PvYieldArray, 'module' | 'modules_per_string' | 'strings'> {
  if (a.module_model && a.module_model !== 'pvwatts') {
    return { module: { model: a.module_model as PvYieldArray['module']['model'], parameters: a.module_parameters ?? {} }, ...layoutOf(a) };
  }
  // PVWatts scales linearly with pdc0: the array as one module of its whole power.
  return { module: { model: 'pvwatts', parameters: { pdc0: a.kwp * 1000, gamma_pdc: gammaOf(a, request).gamma } }, modules_per_string: 1, strings: 1 };
}

/**
 * The one list of losses an engine request carries: every array's must be
 * the same (`losses_differ_between_arrays` otherwise), which a soiling said
 * by the system or its participant, rather than by one array, gives.
 */
function engineLosses(profile: ProfileRow, arrays: PvArray[]): { code: string; pct: number | null }[] {
  const lists = arrays.map((a) => lossesOf(profile, a));
  const first = JSON.stringify(lists[0]);
  const other = lists.findIndex((l) => JSON.stringify(l) !== first);
  if (other > 0) throw new Error(`losses_differ_between_arrays: ${arrays[0].name} and ${arrays[other].name} have different soiling; an engine request carries one list of losses`);
  return lists[0];
}

/**
 * How many inverters the arrays of a system name together: the sum of the
 * counts said. An array that says none adds none (the inverter of another
 * array carries it too); when none says one, there is one inverter.
 */
function inverterCount(arrays: PvArray[]): number {
  return arrays.reduce((n, a) => n + (a.inverter_count ?? 0), 0) || 1;
}

/** The one inverter of the system as the engine sees it, or none (`no_loss`) when no array names one. */
function engineInverter(arrays: PvArray[]): PvYieldRequest['inverter'] {
  const products = new Set(arrays.map((a) => a.inverter_product_id));
  if (products.size > 1) throw new Error('inverters_differ: the arrays name different inverters; one engine request per inverter is not built yet');
  const a = arrays[0];
  if (a.inverter_product_id === null) return { model: 'no_loss' };
  const count = inverterCount(arrays);
  const parameters = { ...(a.inverter_parameters ?? {}) };
  if (count > 1 && a.inverter_model === 'adr') {
    throw new Error(`inverter_count_not_runnable: ${count} adr inverters; a pvwatts, sandia or ond inverter scales by its count (an array fed to the inverter of another one says no count)`);
  }
  // An OND file's curves become the Sandia model, fitted as pvlib fits it.
  const model = a.inverter_model === 'ond' ? 'sandia' : (a.inverter_model as PvYieldRequest['inverter']['model']);
  // Sandia and ADR read the DC voltage, which only a one-diode or Sandia module model gives.
  const flat = arrays.find((x) => x.module_model === null || x.module_model === 'pvwatts');
  if ((model === 'sandia' || model === 'adr') && flat) {
    throw new Error(`inverter_needs_voltage: the ${a.inverter_model} inverter reads the DC voltage, which the pvwatts module model of ${flat.name} does not give; name a module product with cec, pvsyst or sapm parameters`);
  }
  if (model === 'sandia') return { model, parameters: sandiaTimes(a.inverter_model === 'ond' ? { ...sandiaFromOnd(parameters) } : parameters, count) };
  return { model, parameters: count > 1 ? { ...parameters, pdc0: Number(parameters.pdc0) * count } : parameters };
}

async function estimateWithEngine(db: Db, request: YieldRequest, profileCode: string, { device, where, profile, arrays, kwp, systemLoss }: Context, weather: WeatherProvider): Promise<YieldResult> {
  if (!weather.history) throw new Error(`weather_without_history: ${weather.source_code} gives no past weather`);
  const spec: EngineSpec = { ...(request.engine!.name === PVLIB_ENGINE.name ? PVLIB_ENGINE : {}), ...request.engine! };
  const described = await describeEngine(spec);
  if (!described.kinds.includes('pv_yield')) throw new Error(`engine_kind_unsupported: ${spec.name} accepts ${described.kinds.join(', ')}, not pv_yield`);
  const timeZone = device.time_zone!;
  const years = request.years!;
  const period = weatherPeriod(years);
  const local = (points: SeriesPoint[]) => withinLocalYears(points, timeZone, years);

  // A profile that names a transposition lets the engine transpose the
  // horizontal components; one that names none reads the plane-of-array
  // irradiance the weather source transposed, array by array, as `pvwatts`.
  // Intervals are cut to the local years; instants are sent whole, so that
  // the last interval has its two ends.
  const transposed = profile.transposition_model !== null;
  const sent: EngineSeries[] = [];
  if (transposed) {
    const components = profile.decomposition_model === null || profile.decomposition_model === 'none' ? ['ghi', 'dni', 'dhi'] : ['ghi'];
    for (const s of await weather.history(where, period.from, period.to, { quantities: [...components, 'temperature', 'wind_speed'], model: WEATHER_MODEL })) {
      sent.push(s.value_kind === 'interval' ? { ...s, values: local(s.values) } : s);
    }
  } else {
    for (const [i, a] of arrays.entries()) {
      const quantities = i === 0 ? ['poa_irradiance', 'temperature', 'wind_speed'] : ['poa_irradiance'];
      for (const s of await weather.history(where, period.from, period.to, { quantities, tilt_deg: a.tilt_deg, azimuth_deg: a.azimuth_deg, model: WEATHER_MODEL })) {
        sent.push(s.quantity_code === 'poa_irradiance' ? { ...s, values: local(s.values), array: a.name } : s);
      }
    }
  }

  const losses = engineLosses(profile, arrays);
  const engineRequest: PvYieldRequest = {
    kind: 'pv_yield',
    site: { lat: where.lat, lon: where.lon, time_zone: timeZone },
    arrays: arrays.map((a) => ({ name: a.name, azimuth_deg: a.azimuth_deg, tilt_deg: a.tilt_deg, mounting: a.mounting as PvYieldArray['mounting'], albedo: a.albedo, ...engineModule(a, request) })),
    inverter: engineInverter(arrays),
    losses: losses.map((l) => ({ code: l.code, fraction: l.pct === null ? null : Number(l.pct) / 100 })),
    models: {
      decomposition: profile.decomposition_model === 'none' ? null : profile.decomposition_model,
      transposition: profile.transposition_model,
      temperature: profile.temperature_model ?? '',
      ...(Object.keys(profile.temperature_params).length > 0 ? { temperature_parameters: profile.temperature_params } : {}),
      aoi: profile.iam_model ?? 'no_loss',
      spectral: profile.spectral_model ?? 'no_loss',
    },
    weather: sent,
  };
  const answer = await runEngine<PvYieldRequest, PvYieldResult>(spec, engineRequest);
  if (answer.version !== described.version) throw new Error(`engine_contract_mismatch: ${spec.name} described itself as ${described.version} and answered as ${answer.version}`);

  // The answer is stored as it comes: the engine's series are core series.
  const answered = answer.result.series;
  const energy = answered.find((s) => s.quantity_code === 'production_energy' && s.array === undefined);
  if (!energy) throw new Error(`engine_contract_mismatch: ${spec.name} answered no production_energy for the system`);
  const name = `${spec.name} ${years.from}-${years.to}`;
  const owned: OwnedSeries[] = [{ key: 'production', objectKind: 'device', objectId: request.deviceId, sourceCode: weather.source_code, name, series: energy, unit: engineUnit(energy.unit) }];
  const arrayKeys: { array: string; quantity: string; key: string }[] = [];
  for (const s of answered.filter((x) => x.array !== undefined)) {
    const a = arrays.find((x) => x.name === s.array);
    if (!a) throw new Error(`engine_contract_mismatch: ${spec.name} answered a series for an array the request does not have: ${s.array}`);
    // The series of an array hang on its system, a device of the core, told
    // apart by the array's name; the results say which array each is.
    const key = `array ${a.name}: ${s.quantity_code}`;
    arrayKeys.push({ array: a.name, quantity: s.quantity_code, key });
    owned.push({ key, objectKind: 'device', objectId: request.deviceId, sourceCode: weather.source_code, name: `${name} ${a.name}`, series: s, unit: engineUnit(s.unit) });
  }

  const covered = meanAnnualOverCoveredYears(energy.values, timeZone, years);
  const annualKwh = round(covered.annual);
  const { estimateId, results } = await writeEstimate(db, {
    provenance: described.version,
    deviceId: request.deviceId,
    inputs: {
      profile: profileCode,
      engine: { name: spec.name, version: described.version, contract: ENGINE_CONTRACT, dependencies: described.dependencies },
      weather: {
        source: weather.source_code,
        model: WEATHER_MODEL,
        years,
        period,
        time_zone: timeZone,
        quantities: transposed ? sent.map((s) => s.quantity_code) : 'poa_irradiance per array, temperature, wind_speed',
        horizon: 'none',
      },
      arrays: arrays.map((a, i) => ({
        name: a.name, kwp: a.kwp, azimuth_deg: a.azimuth_deg, tilt_deg: a.tilt_deg, mounting: a.mounting,
        module_model: engineRequest.arrays[i].module.model,
        ...(engineRequest.arrays[i].module.model === 'pvwatts' ? {} : { modules_per_string: engineRequest.arrays[i].modules_per_string, strings: engineRequest.arrays[i].strings }),
        ...(a.bifacial ? { bifacial: 'not modelled' } : {}),
        ...soilingInput(profile, a),
      })),
      inverter: { ...engineRequest.inverter, ...(arrays[0].inverter_model === 'ond' ? { fitted_from: 'ond' } : {}), ...(inverterCount(arrays) > 1 ? { count: inverterCount(arrays) } : {}) },
      model: answer.result.meta,
      losses,
      ...systemLossInput(systemLoss),
      conventions: { ...CONVENTIONS, losses: 'each applies to what the previous ones left', days: 'local standard time of the participant\'s time zone' },
    },
    owned,
    results: (ids) => {
      const perArray: Record<string, Record<string, string>> = {};
      for (const k of arrayKeys) (perArray[k.array] ??= {})[k.quantity] = ids[k.key];
      return { series_id: ids.production, annual_kwh: annualKwh, kwh_per_kwp: round(annualKwh / kwp), kwp, years_covered: covered.yearsCovered, array_series: perArray };
    },
    replaces: request.replaces,
    losses: lossChain(profileCode, profile.losses, arrays, { system: systemLoss }),
  });
  return { estimateId, seriesId: results.series_id as string, annualKwh, kwhPerKwp: round(annualKwh / kwp), kwp, radiationDb: WEATHER_MODEL.toUpperCase() };
}

/** Values of several series added up, instant by instant. */
function sumPoints(series: SeriesPoint[][]): SeriesPoint[] {
  const byAt = new Map<string, number>();
  for (const s of series) for (const v of s) byAt.set(v.at, (byAt.get(v.at) ?? 0) + v.value);
  return [...byAt.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([at, value]) => ({ at, value }));
}

function sumSeries(series: CollectedSeries[]): CollectedSeries {
  return { ...series[0], values: rounded(sumPoints(series.map((s) => s.values))) };
}

function rounded(points: SeriesPoint[]): SeriesPoint[] {
  return points.map((p) => ({ at: p.at, value: round(p.value) }));
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
