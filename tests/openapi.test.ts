// The reference of the functions the REST API serves, as OpenAPI 3.1, one
// document per schema (PostgREST serves one schema per profile). The
// installed database is the one source: the functions a signed-in person may
// execute, their named arguments and types, what they return and their
// comment. The documents under docs/openapi/ are written by
// `npx vitest run tests/openapi.test.ts -u` and this test fails when they are
// behind the migrations.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, shippedModules } from './helpers/db.js';

type Fn = {
  schema: string;
  name: string;
  set: boolean;
  returns: string;
  ndefaults: number;
  names: string[] | null;
  modes: string[] | null;
  types: string[];
  comment: string | null;
};

const scalar: Record<string, object> = {
  uuid: { type: 'string', format: 'uuid' },
  text: { type: 'string' },
  character: { type: 'string' },
  'character varying': { type: 'string' },
  date: { type: 'string', format: 'date' },
  'timestamp with time zone': { type: 'string', format: 'date-time' },
  interval: { type: 'string', description: 'ISO 8601 duration or Postgres interval' },
  integer: { type: 'integer' },
  smallint: { type: 'integer' },
  bigint: { type: 'integer' },
  numeric: { type: 'number' },
  'double precision': { type: 'number' },
  real: { type: 'number' },
  boolean: { type: 'boolean' },
  jsonb: {},
  json: {},
  geometry: { type: 'object', description: 'GeoJSON geometry (PostGIS)' },
};

/** The JSON schema of a Postgres type; a type of the schema (an enum, a row) is named. */
function schemaOf(type: string): object {
  if (type.endsWith('[]')) return { type: 'array', items: schemaOf(type.slice(0, -2)) };
  return scalar[type] ?? { description: `Postgres type ${type}` };
}

function operation(fn: Fn) {
  const modes = fn.modes ?? fn.types.map(() => 'i');
  const inputs = fn.types
    .map((type, i) => ({ type, mode: modes[i], name: fn.names?.[i] ?? '' }))
    .filter((a) => a.mode === 'i' || a.mode === 'b' || a.mode === 'v');
  const outputs = fn.types
    .map((type, i) => ({ type, mode: modes[i], name: fn.names?.[i] ?? '' }))
    .filter((a) => a.mode === 'o' || a.mode === 'b' || a.mode === 't');
  const required = inputs.slice(0, inputs.length - fn.ndefaults).map((a) => a.name);
  const row = outputs.length
    ? { type: 'object', properties: Object.fromEntries(outputs.map((o) => [o.name, schemaOf(o.type)])) }
    : schemaOf(fn.returns);
  return {
    operationId: `${fn.schema}.${fn.name}`,
    summary: `${fn.schema}.${fn.name}()`,
    ...(fn.comment ? { description: fn.comment } : {}),
    parameters: [{ $ref: '#/components/parameters/ContentProfile' }],
    requestBody: {
      required: required.length > 0,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: Object.fromEntries(inputs.map((a) => [a.name, schemaOf(a.type)])),
            ...(required.length ? { required } : {}),
            additionalProperties: false,
          },
        },
      },
    },
    responses: {
      '200': { description: 'What the function returns', content: { 'application/json': { schema: fn.set ? { type: 'array', items: row } : row } } },
      default: { $ref: '#/components/responses/Refusal' },
    },
  };
}

/** The OpenAPI document of the functions of one schema. */
function openapi(schema: string, fns: Fn[]) {
  return {
    openapi: '3.1.0',
    info: {
      title: `Nexgen OS — the functions of the schema ${schema}`,
      version: 'unreleased',
      description:
        'The functions of this schema as the REST API of an installation serves them (PostgREST): POST /rest/v1/rpc/<name> with the schema in the Content-Profile header and the named arguments as one JSON object. Every function acts as the person whose session or key calls it, under row level security. A refusal starts with its name: docs/refusals.md.',
    },
    servers: [{ url: 'https://{project}.supabase.co/rest/v1', variables: { project: { default: 'your-project-ref' } } }],
    security: [{ bearer: [] }],
    paths: Object.fromEntries(fns.map((fn) => [`/rpc/${fn.name}`, { post: operation(fn) }])),
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'The access token of a session of the installation (Supabase Auth); the project key goes in the apikey header' } },
      parameters: { ContentProfile: { name: 'Content-Profile', in: 'header', required: true, schema: { const: schema } } },
      responses: {
        Refusal: {
          description: 'A refusal of the database; `message` starts with its name (docs/refusals.md)',
          content: { 'application/json': { schema: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {}, hint: {} } } } },
        },
      },
    },
  };
}

let db: PGlite;
let fns: Fn[];

beforeAll(async () => {
  db = await freshDatabase(shippedModules);
  const result = await db.query<Fn>(
    `select n.nspname as schema, p.proname as name, p.proretset as set, format_type(p.prorettype, null) as returns,
            p.pronargdefaults as ndefaults, p.proargnames as names, p.proargmodes::text[] as modes,
            array(select format_type(t, null) from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) with ordinality u(t, i) order by i) as types,
            obj_description(p.oid, 'pg_proc') as comment
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where (n.nspname = 'nexgen' or n.nspname = any($1)) and p.prokind = 'f'
        and p.prorettype <> 'trigger'::regtype
        and has_function_privilege('authenticated', p.oid, 'execute')
      order by 1, 2`,
    [shippedModules],
  );
  fns = result.rows;
}, 120_000);

afterAll(async () => {
  await db?.close();
});

describe('the OpenAPI reference of the functions (docs/openapi/)', () => {
  it('a function a person may call has named arguments and is not overloaded', () => {
    const keys = fns.map((f) => `${f.schema}.${f.name}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(fns.filter((f) => f.types.length && !f.names).map((f) => `${f.schema}.${f.name}`)).toEqual([]);
  });

  it('reads a function as PostgREST serves it: its arguments, the required ones, its result', () => {
    const doc = openapi('heat', fns.filter((f) => f.schema === 'heat'));
    const op = doc.paths['/rpc/levelised_cost'].post;
    const body = op.requestBody.content['application/json'].schema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(body.properties)).toContain('p_discount_rate');
    expect(body.required).toBeDefined();
    expect(op.description).toMatch(/annuity method/);
  });

  it('docs/openapi/<schema>.json is what the installed database serves', async () => {
    const schemas = [...new Set(fns.map((f) => f.schema))].sort();
    expect(schemas).toContain('nexgen');
    for (const schema of schemas) {
      const doc = openapi(schema, fns.filter((f) => f.schema === schema));
      await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot(`../docs/openapi/${schema}.json`);
    }
  });
});
