/**
 * The limits of a request, the same through every surface: a command of
 * `nexgen-os`, a tool of the MCP server, the Python client and the REST API
 * of the installation. `tests/limits.test.ts` holds them equal to
 * `supabase/config.toml`, to the core's `window()` and to the Python client,
 * and `docs/usage.md` says them to a reader.
 */

/** The most rows one list returns: PostgREST's `max_rows`, and the most a gesture or a tool lists. */
export const MAX_ROWS = 1000;

/** The most values one write sends to `store()`, and the most `window()` reads by default. */
export const MAX_VALUES = 100_000;

/** The most bytes the body of one HTTP request to the MCP server holds: the largest file a tool takes, in base64, fits. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** A requested count of rows, kept between 1 and `MAX_ROWS`. */
export function rowLimit(limit: number): number {
  return Math.min(Math.max(limit, 1), MAX_ROWS);
}
