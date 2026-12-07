/**
 * The gestures of the model as commands — the same functions the MCP server
 * calls (`@nexgen-os/core`, `gestures.ts`), so a command and a tool cannot
 * disagree (decision 0046).
 *
 * `init`, `migrate` and `doctor` run as the owner of the database, because
 * they install it. These commands do not: each runs as a person — a key
 * (`NEXGEN_API_KEY`), a session (`NEXGEN_ACCESS_TOKEN`), or a user id
 * (`NEXGEN_ACT_AS_USER_ID`) — under row level security, and a key without
 * `write` only reads. `--json` prints what the gesture answered.
 */
import { readFile } from 'node:fs/promises';
import {
  addMember,
  addParticipant,
  balanceHeat,
  compute,
  computeKpi,
  createApiKey,
  createOrganisation,
  createProject,
  createWebhook,
  deleteWebhook,
  deliverWebhooks,
  listWebhooks,
  declareMeter,
  estimatePvYieldAt,
  geocoderChain,
  geocoderNames,
  heatBalancesOf,
  heatEnergyReuseFactor,
  heatLevelisedCost,
  heatRecovered,
  heatSeasonalPerformance,
  importHomeAssistantSeries,
  acceptInvitations,
  inviteMember,
  inviteParticipant,
  listInvitations,
  revokeInvitation,
  importProject,
  importJobFailures,
  importJobStatus,
  runImportJob,
  submitImportJob,
  importProjectSheet,
  importPvsolStudy,
  installDevice,
  setDeviceStatus,
  kpisOf,
  readSeries,
  storeSeries,
  listApiKeys,
  listMembers,
  loadGeocoders,
  personSession,
  readSurfaceConfig,
  removeMember,
  restrictApiKey,
  delegateApiKey,
  revokeApiKey,
  rotateApiKey,
  setMemberRole,
  takeInvitations,
  verifyAccessToken,
  type Computations,
  type Db,
  type SeriesTarget,
  type SqlClient,
} from '@nexgen-os/core';
import { NexgenError } from './errors.js';

type Flags = Map<string, string | true>;

/** The commands of this file and their subcommands; `size` and `kpis` take none or one. */
export const GESTURE_COMMANDS: Record<string, string[]> = {
  organisation: ['create'],
  member: ['add', 'list', 'role', 'remove', 'invite'],
  invitation: ['list', 'revoke', 'accept'],
  key: ['create', 'list', 'rotate', 'restrict', 'delegate', 'revoke'],
  project: ['create', 'import'],
  job: ['submit', 'run', 'show'],
  webhook: ['create', 'list', 'delete', 'deliver'],
  participant: ['add', 'invite'],
  meter: ['declare'],
  device: ['install', 'status'],
  series: ['import', 'store', 'read'],
  size: [],
  kpis: ['', 'compute'],
  solar: ['estimate'],
  heat: ['balance', 'balances', 'performance', 'reuse', 'recovered', 'cost'],
};

export const GESTURE_USAGE = `
Gestures, as a person (NEXGEN_API_KEY, NEXGEN_ACCESS_TOKEN or NEXGEN_ACT_AS_USER_ID), under row level security:
  nexgen-os organisation create --name <n>                                          an organisation, the person its owner
  nexgen-os member add --organisation <id> --user <id> [--role owner|editor|viewer]  give a person a role (an owner)
  nexgen-os member list --organisation <id>                                         the members and their roles
  nexgen-os member role --organisation <id> --user <id> --role <r>                  change a member's role
  nexgen-os member remove --organisation <id> --user <id>                           remove a member
  nexgen-os member invite --organisation <id> --email <address> --role owner|editor|viewer [--project <id>]
                                                                                    invite an address: into the organisation, or to one project; the token is shown once
  nexgen-os invitation list --organisation <id>                                     who was invited and has not joined yet, never a token
  nexgen-os invitation revoke <id>                                                  withdraw an invitation not yet accepted
  nexgen-os invitation accept                                                       take the invitations open to your address (a session: nexgen-os login)
  nexgen-os key create --organisation <id> --name <n> [--write | --capabilities <code,…>] [--expires <iso>]   issue a key (an owner)
  nexgen-os key list --organisation <id>                                            the keys, never a secret
  nexgen-os key rotate <id> [--overlap <interval>]                                  a new key, the old one valid one day more (or the overlap)
  nexgen-os key restrict <id> [--networks <cidr,…>]                                 the networks a key is used from; none for anywhere
  nexgen-os key delegate <id> [--participant <id>]                                  one participant a key reaches; none for the organisation
  nexgen-os key revoke <id>                                                         withdraw a key
  nexgen-os project create --organisation <id> --name <n> --country <cc> [--kind k]
  nexgen-os project import --organisation <id> --file <description.json|sheet.csv|sheet.xlsx> [--worksheet <name>] [--dry-run]   a project, its participants, meters, devices; again without a duplicate
  nexgen-os project import --organisation <id> --file <study.pvprj> --country <cc> [--time-zone tz] [--dry-run]   a PV*SOL study: its participant, inverters and PV system
  nexgen-os job submit --organisation <id> --project-file <project.json> --file <lines.ndjson>   one participant per line, queued to join the project
  nexgen-os job run <id> [--max-lines <n>]                                         write the queued lines; a line refused keeps its refusal
  nexgen-os job show <id>                                                           where a job stands, and the lines that failed
  nexgen-os webhook create --organisation <id> --url <https://…> --events <code,…> --secret-ref <name>   an address the events are posted to, signed (an owner)
  nexgen-os webhook list --organisation <id>                                        the webhooks, never a secret
  nexgen-os webhook delete <id>                                                     remove a webhook
  nexgen-os webhook deliver --organisation <id>                                     post the events not received yet, each signed with the secret
                                                                                    the environment variable its secret_ref names holds
  nexgen-os participant add --project <id> --name <n> [--place <json>|--address <text>] [--country cc] [--time-zone tz] [--category c]
  nexgen-os participant invite --participant <id> --email <address>                 offer a participant its own account, as the end customer it is
  nexgen-os meter declare --participant <id> --identifier <v> --scheme <s> [--direction d]
  nexgen-os device install --participant <id> --type <t> --name <n> [--product <id>] [--power kw]
  nexgen-os device status <id> --status installed|in_service|out_of_service [--on yyyy-mm-dd]   where it stands, on the day it happened
  nexgen-os series import --format homeassistant --file <path> --entity <id> --organisation <id>
                          --object-kind <k> --object <id> --quantity <code> --source <code>
  nexgen-os series store --values <file.json> --organisation <id> --object-kind <k> --object <id> --quantity <code> --source <code>
                         [--step <interval>] [--value-kind interval|instant|cumulative] [--unit <code>]
                                                                                    values [{ "at", "value" }], each dated at the start of its interval
  nexgen-os series read --series <id> --from <iso> --to <iso> --step <interval>       a series per bucket of a regular step (resample())
  nexgen-os size --module solar|battery --request <file.json>                       to size, with a named criterion
  nexgen-os kpis --object-kind <k> --object <id> --from <iso> --to <iso>            the indicators of an object
  nexgen-os kpis compute --object-kind <k> --object <id> --indicator <code> --from <iso> --to <iso>
  nexgen-os solar estimate --project <id> --name <n> --country <cc> --lon <x> --lat <y>
                           --kwp <p> --azimuth <deg from north> --tilt <deg> [--year yyyy] [--loss pct] [--time-zone tz]
                                                                                    a PV system at a point and its yield by month
  nexgen-os heat balance --network <id> --from <iso> --to <iso>                     what a heat network supplied, delivered, stored and lost, kept
  nexgen-os heat balances --network <id>                                            the balances kept, latest period first
  nexgen-os heat performance --device <id> --from <iso> --to <iso>                  the seasonal performance factor of a heat device, measured
  nexgen-os heat reuse --participant <id> --from <iso> --to <iso>                   the energy reuse factor of a participant, measured
  nexgen-os heat recovered --participant <id> --from <iso> --to <iso>               the heat a participant recovered against what it could, measured
  nexgen-os heat cost --investment <a> --fixed-cost <a/yr> --energy-cost <a/yr> --delivered-kwh <kWh/yr>
                      --discount-rate <0.04> --lifetime <years>                     the cost of a MWh of heat delivered, by the annuity method
`;

/** The flags these commands take, beside those of the installer. */
export const GESTURE_FLAGS: Record<string, 'value' | 'switch'> = {
  organisation: 'value', name: 'value', country: 'value', kind: 'value', project: 'value', place: 'value', address: 'value',
  'time-zone': 'value', category: 'value', participant: 'value', identifier: 'value', scheme: 'value', direction: 'value',
  type: 'value', product: 'value', power: 'value', 'object-kind': 'value', object: 'value', quantity: 'value', source: 'value',
  format: 'value', file: 'value', 'project-file': 'value', 'max-lines': 'value', url: 'value', events: 'value', 'secret-ref': 'value', worksheet: 'value', entity: 'value', module: 'value', request: 'value', indicator: 'value', from: 'value', to: 'value',
  write: 'switch', capabilities: 'value', expires: 'value', lon: 'value', lat: 'value', kwp: 'value', azimuth: 'value', tilt: 'value', year: 'value', loss: 'value', user: 'value', role: 'value', email: 'value', status: 'value', on: 'value',
  network: 'value', device: 'value', values: 'value', step: 'value', 'value-kind': 'value', unit: 'value', series: 'value', investment: 'value', 'fixed-cost': 'value', 'energy-cost': 'value', 'delivered-kwh': 'value', 'discount-rate': 'value', lifetime: 'value',
};

function need(flags: Flags, name: string): string {
  const value = flags.get(name);
  if (typeof value !== 'string' || value.length === 0) throw new NexgenError('usage', `--${name} is required`);
  return value;
}

function number(flags: Flags, name: string): number {
  const value = Number(need(flags, name));
  if (!Number.isFinite(value)) throw new NexgenError('usage', `--${name} takes a number`);
  return value;
}

/**
 * The capabilities a key is issued with: the codes listed by `--capabilities`
 * (`flexibility.read` for the party an offer is made to), else `data.read`,
 * and `data.write` with `--write`.
 */
function keyCapabilities(flags: Flags): string[] {
  const listed = optional(flags, 'capabilities');
  if (listed === undefined) return flags.has('write') ? ['data.read', 'data.write'] : ['data.read'];
  if (flags.has('write')) throw new NexgenError('usage', '--write and --capabilities: name data.write in the list instead');
  const codes = listed.split(',').map((c) => c.trim()).filter((c) => c !== '');
  if (codes.length === 0) throw new NexgenError('usage', '--capabilities takes a list of codes, data.read,data.write…');
  return codes;
}

function optional(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export interface GestureIo {
  env: Record<string, string | undefined>;
  open: (url: string) => Promise<SqlClient>;
  computations?: Computations;
  fetch?: typeof globalThis.fetch;
}

/** Runs one gesture as the person the environment names, and returns what it answered. */
export async function runGesture(command: string, sub: string | undefined, operand: string | undefined, flags: Flags, io: GestureIo): Promise<unknown> {
  const config = readSurfaceConfig({ ...io.env, NEXGEN_DB_URL: optional(flags, 'db') ?? io.env.NEXGEN_DB_URL, NEXGEN_WRITE: '1' }, 'this command line');
  const acting = config.acting.kind === 'token'
    ? { kind: 'user' as const, ...(await verifyAccessToken(config.acting.supabaseUrl, config.acting.anonKey, config.acting.token, io.fetch)) }
    : config.acting;
  const client = await io.open(config.dbUrl);
  // A person who signed in joins what they were invited to before their gesture runs.
  if (config.acting.kind === 'token' && acting.kind === 'user') await takeInvitations(client, acting);
  const session = personSession(client, acting, { writable: true });
  try {
    return await session.run((db) => gesture(db, command, sub, operand, flags, io));
  } finally {
    await session.close();
  }
}

async function gesture(db: Db, command: string, sub: string | undefined, operand: string | undefined, f: Flags, io: GestureIo): Promise<unknown> {
  switch (`${command} ${sub ?? ''}`.trim()) {
    case 'organisation create':
      return createOrganisation(db, need(f, 'name'));
    case 'member add':
      return addMember(db, { organisation_id: need(f, 'organisation'), user_id: need(f, 'user'), ...(optional(f, 'role') ? { role: optional(f, 'role')! } : {}) });
    case 'member list':
      return listMembers(db, need(f, 'organisation'));
    case 'member role':
      return setMemberRole(db, { organisation_id: need(f, 'organisation'), user_id: need(f, 'user'), role: need(f, 'role') });
    case 'member remove':
      return removeMember(db, need(f, 'organisation'), need(f, 'user'));
    case 'member invite':
      return inviteMember(db, { organisation_id: need(f, 'organisation'), email: need(f, 'email'), role: need(f, 'role'), project_id: optional(f, 'project') });
    case 'participant invite':
      return inviteParticipant(db, { participant_id: need(f, 'participant'), email: need(f, 'email') });
    case 'invitation list':
      return listInvitations(db, need(f, 'organisation'));
    case 'invitation revoke':
      if (operand === undefined) throw new NexgenError('usage', 'invitation revoke <id>');
      return revokeInvitation(db, operand);
    case 'invitation accept':
      return acceptInvitations(db);
    case 'key create':
      return createApiKey(db, {
        organisation_id: need(f, 'organisation'), name: need(f, 'name'),
        capabilities: keyCapabilities(f), ...(optional(f, 'expires') ? { expires_at: optional(f, 'expires')! } : {}),
      });
    case 'key list':
      return listApiKeys(db, need(f, 'organisation'));
    case 'key rotate':
      if (operand === undefined) throw new NexgenError('usage', 'key rotate <id> [--overlap <interval>]');
      return rotateApiKey(db, operand, optional(f, 'overlap'));
    case 'key delegate': {
      if (operand === undefined) throw new NexgenError('usage', 'key delegate <id> [--participant <id>]');
      return delegateApiKey(db, operand, optional(f, 'participant') ?? null);
    }
    case 'key restrict':
      if (operand === undefined) throw new NexgenError('usage', 'key restrict <id> [--networks <cidr,…>]');
      return restrictApiKey(db, operand, (optional(f, 'networks') ?? '').split(',').map((n) => n.trim()).filter((n) => n !== ''));
    case 'key revoke':
      if (operand === undefined) throw new NexgenError('usage', 'key revoke <id>');
      return revokeApiKey(db, operand);
    case 'project create':
      return createProject(db, { organisation_id: need(f, 'organisation'), name: need(f, 'name'), country: need(f, 'country'), ...(optional(f, 'kind') ? { kind: optional(f, 'kind')! } : {}) });
    case 'project import': {
      // A description in JSON, a PV*SOL study, or a project sheet a spreadsheet saved: its .xlsx workbook or a CSV, any separator.
      const file = need(f, 'file');
      const options = { dryRun: f.has('dry-run') };
      if (/\.pvprj$/i.test(file)) {
        // The study read stays out of what is printed, its load profile a year of values; the results PV*SOL simulated are shown.
        const { study, ...imported } = await importPvsolStudy(db, need(f, 'organisation'), new Uint8Array(await readFile(file)), {
          ...options, country: need(f, 'country'), ...(optional(f, 'time-zone') ? { time_zone: optional(f, 'time-zone')! } : {}),
        });
        return { ...imported, results: study.results };
      }
      if (/\.json$/i.test(file)) return importProject(db, need(f, 'organisation'), JSON.parse(await readFile(file, 'utf8')), options);
      const sheet = /\.xlsx$/i.test(file) ? new Uint8Array(await readFile(file)) : await readFile(file, 'utf8');
      const worksheet = optional(f, 'worksheet');
      return importProjectSheet(db, need(f, 'organisation'), sheet, { ...options, ...(worksheet === undefined ? {} : { worksheet }) });
    }
    case 'job submit':
      return submitImportJob(db, need(f, 'organisation'), JSON.parse(await readFile(need(f, 'project-file'), 'utf8')), await readFile(need(f, 'file'), 'utf8'));
    case 'job run':
      if (operand === undefined) throw new NexgenError('usage', 'job run <id> [--max-lines <n>]');
      return runImportJob(db, operand, optional(f, 'max-lines') === undefined ? {} : { maxLines: number(f, 'max-lines') });
    case 'job show':
      if (operand === undefined) throw new NexgenError('usage', 'job show <id>');
      return { ...(await importJobStatus(db, operand)), failures: await importJobFailures(db, operand) };
    case 'webhook create':
      return createWebhook(db, {
        organisation_id: need(f, 'organisation'), url: need(f, 'url'), secret_ref: need(f, 'secret-ref'),
        events: need(f, 'events').split(',').map((e) => e.trim()).filter((e) => e !== ''),
      });
    case 'webhook list':
      return listWebhooks(db, need(f, 'organisation'));
    case 'webhook delete':
      if (operand === undefined) throw new NexgenError('usage', 'webhook delete <id>');
      return deleteWebhook(db, operand);
    case 'webhook deliver':
      // The vault of a command line is its environment: secret_ref names the variable that holds the signing secret.
      return deliverWebhooks(db, need(f, 'organisation'), { secret: (ref) => io.env[ref] });
    case 'participant add': {
      const place = optional(f, 'place');
      const geocoder = optional(f, 'address') === undefined ? undefined : await geocoderChain(db, await loadGeocoders(geocoderNames(io.env), io.env));
      return addParticipant(db, {
        project_id: need(f, 'project'), name: need(f, 'name'),
        ...(place ? { place: JSON.parse(place) as Record<string, unknown> } : {}),
        ...(optional(f, 'address') ? { address: optional(f, 'address')! } : {}),
        ...(optional(f, 'country') ? { country: optional(f, 'country')! } : {}),
        ...(optional(f, 'time-zone') ? { time_zone: optional(f, 'time-zone')! } : {}),
        ...(optional(f, 'category') ? { category: optional(f, 'category')! } : {}),
      }, geocoder);
    }
    case 'meter declare':
      return declareMeter(db, {
        participant_id: need(f, 'participant'), identifier: need(f, 'identifier'), scheme: need(f, 'scheme'),
        ...(optional(f, 'direction') ? { direction: optional(f, 'direction')! } : {}), ...(optional(f, 'name') ? { name: optional(f, 'name')! } : {}),
      });
    case 'device install':
      return installDevice(db, {
        participant_id: need(f, 'participant'), device_type: need(f, 'type'), name: need(f, 'name'),
        ...(optional(f, 'product') ? { product_id: optional(f, 'product')! } : {}),
        ...(optional(f, 'power') ? { rated_power_kw: Number(optional(f, 'power')) } : {}),
      });
    case 'device status': {
      if (operand === undefined) throw new NexgenError('usage', 'device status <id> --status installed|in_service|out_of_service [--on yyyy-mm-dd]');
      const status = need(f, 'status');
      if (status !== 'installed' && status !== 'in_service' && status !== 'out_of_service') {
        throw new NexgenError('usage', '--status installed, in_service or out_of_service; a device is removed by retire_device()');
      }
      return setDeviceStatus(db, { device_id: operand, status, ...(optional(f, 'on') ? { on: optional(f, 'on')! } : {}) });
    }
    case 'series import': {
      if (need(f, 'format') !== 'homeassistant') throw new NexgenError('usage', '--format homeassistant is the format this command reads');
      const target: SeriesTarget = {
        organisationId: need(f, 'organisation'), objectKind: need(f, 'object-kind'), objectId: need(f, 'object'), sourceCode: need(f, 'source'), kind: 'measured',
      };
      return importHomeAssistantSeries(db, target, JSON.parse(await readFile(need(f, 'file'), 'utf8')), need(f, 'entity'), need(f, 'quantity'));
    }
    case 'series store': {
      const valueKind = optional(f, 'value-kind') ?? 'interval';
      if (valueKind !== 'interval' && valueKind !== 'instant' && valueKind !== 'cumulative') {
        throw new NexgenError('usage', '--value-kind interval, instant or cumulative');
      }
      const values = JSON.parse(await readFile(need(f, 'values'), 'utf8')) as { at: string; value: number }[];
      if (!Array.isArray(values) || values.length === 0) throw new NexgenError('usage', '--values names a JSON file of [{ "at": <iso>, "value": <number> }]');
      const target: SeriesTarget = {
        organisationId: need(f, 'organisation'), objectKind: need(f, 'object-kind'), objectId: need(f, 'object'), sourceCode: need(f, 'source'), kind: 'measured',
      };
      return storeSeries(db, target, {
        quantity_code: need(f, 'quantity'), value_kind: valueKind, step: optional(f, 'step') ?? null, values,
        ...(optional(f, 'unit') ? { unit: optional(f, 'unit')! } : {}),
      });
    }
    case 'series read':
      return readSeries(db, need(f, 'series'), need(f, 'from'), need(f, 'to'), need(f, 'step'));
    case 'size': {
      const module = need(f, 'module');
      if (module !== 'solar' && module !== 'battery') throw new NexgenError('usage', '--module solar or --module battery');
      const request = JSON.parse(await readFile(need(f, 'request'), 'utf8')) as Record<string, unknown>;
      return compute(db, io.computations ?? {}, `${module}.size`, request);
    }
    case 'kpis':
      return kpisOf(db, need(f, 'object-kind'), need(f, 'object'), need(f, 'from'), need(f, 'to'));
    case 'kpis compute':
      return computeKpi(db, need(f, 'object-kind'), need(f, 'object'), need(f, 'indicator'), need(f, 'from'), need(f, 'to'));
    case 'solar estimate':
      return estimatePvYieldAt(db, io.computations ?? {}, {
        project_id: need(f, 'project'), name: need(f, 'name'), country: need(f, 'country'),
        lon: number(f, 'lon'), lat: number(f, 'lat'), kwp: number(f, 'kwp'), azimuth_deg: number(f, 'azimuth'), tilt_deg: number(f, 'tilt'),
        ...(optional(f, 'year') !== undefined ? { year: number(f, 'year') } : {}),
        // A percentage, as PVGIS takes it; the attribute holds a fraction.
        ...(optional(f, 'loss') !== undefined ? { system_loss: number(f, 'loss') / 100 } : {}),
        ...(optional(f, 'time-zone') ? { time_zone: optional(f, 'time-zone')! } : {}),
      });
    case 'heat balance':
      return balanceHeat(db, need(f, 'network'), need(f, 'from'), need(f, 'to'));
    case 'heat balances':
      return heatBalancesOf(db, need(f, 'network'));
    case 'heat performance':
      return heatSeasonalPerformance(db, need(f, 'device'), need(f, 'from'), need(f, 'to'));
    case 'heat reuse':
      return heatEnergyReuseFactor(db, need(f, 'participant'), need(f, 'from'), need(f, 'to'));
    case 'heat recovered':
      return heatRecovered(db, need(f, 'participant'), need(f, 'from'), need(f, 'to'));
    case 'heat cost':
      return heatLevelisedCost(db, {
        investment: number(f, 'investment'), fixed_cost: number(f, 'fixed-cost'), energy_cost: number(f, 'energy-cost'),
        delivered_kwh: number(f, 'delivered-kwh'), discount_rate: number(f, 'discount-rate'), lifetime_years: number(f, 'lifetime'),
      });
    default:
      throw new NexgenError('usage', `unknown command ${command} ${sub ?? ''}; run nexgen-os --help`);
  }
}

/** What a gesture answered, for a person: one line per field, or per row. */
export function printGesture(out: (line: string) => void, value: unknown): void {
  if (Array.isArray(value)) {
    if (value.length === 0) out('nothing');
    for (const row of value) out(JSON.stringify(row));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) out(`${k.padEnd(15)}${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
    return;
  }
  out(String(value));
}
