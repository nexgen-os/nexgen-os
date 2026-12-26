// The connection of a surface that lives for hours, lost while nothing runs
// and in the middle of a transaction, over a real socket: the process goes
// on, the next transaction connects again as the same person, and nothing
// ever goes on alone on a new connection, which would act as nobody.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { connect, personSession, type Session } from '../packages/core/src/index.js';
import { handleHttpRequest } from '../packages/mcp/src/index.js';
import { USER_A, USER_B, freshDatabase, organisation } from './helpers/db.js';

let db: PGlite;
let server: PGLiteSocketServer;
let port: number;
let session: Session;

const listen = async (at: number) => {
  server = new PGLiteSocketServer({ db, port: at, host: '127.0.0.1' });
  await server.start();
  port = Number(server.getServerConn().split(':').at(-1));
};
/** Closes every connection, as a pooler or a restart does, and listens again at the same address. */
const drop = async () => {
  await server.stop();
  await new Promise((seen) => setTimeout(seen, 50));
  await listen(port);
};
const names = () => session.run(async (as) => (await as.query<{ name: string }>('select name from organisations order by name')).rows.map((r) => r.name));

beforeAll(async () => {
  db = await freshDatabase();
  await organisation(db, 'Ours', USER_A);
  await organisation(db, 'Theirs', USER_B);
  await listen(0);
  session = personSession(await connect(`postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable`), { kind: 'user', userId: USER_A }, { writable: true });
});

afterAll(async () => {
  await session?.close();
  await server?.stop();
  await db?.close();
});

describe('a connection that is lost', () => {
  it('while nothing runs, is opened again by the next transaction, as the same person', async () => {
    expect(await names()).toEqual(['Ours']);
    await drop();
    expect(await names()).toEqual(['Ours']);
  });

  it('within a transaction, refuses the rest of it: nothing runs on a new connection, and nothing is kept', async () => {
    let after: string | undefined;
    await expect(session.run(async (as) => {
      await as.query(`update organisations set name = 'Renamed'`);
      await drop();
      after = await as.query('select name from organisations').then(() => 'answered', () => 'refused');
    })).rejects.toThrow();
    expect(after).toBe('refused');
    expect(await names()).toEqual(['Ours']);
  });

  it('is answered over HTTP without the address of the database', async () => {
    const response = await handleHttpRequest(new Request('https://mcp.example.test/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ngk_a_b' }, body: '{}',
    }), {
      origin: 'https://mcp.example.test', supabaseUrl: 'https://project.example.test', anonKey: 'anon',
      connect: () => connect('postgresql://keeper@127.0.0.1:1/postgres'),
    });
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain('database_unreachable: ');
    expect(text).not.toMatch(/127\.0\.0\.1|keeper|ECONNREFUSED/);
  });
});
