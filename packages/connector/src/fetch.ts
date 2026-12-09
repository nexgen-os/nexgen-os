// The one network call a connector makes, as a type: whoever runs it passes
// `fetch`, a test passes a stand-in, a proxy passes its own. `getJson()` is
// the GET every source of JSON is read by, through the `fetch` it is given:
// this package still opens no connection of its own.

/** The subset of `fetch` the adapters use, so a test or a proxy can stand in. */
export type Fetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** What `getJson()` is given beside the address and the name of its refusal. */
export interface GetJsonOptions {
  /** Headers sent beside `Accept: application/json` (a `User-Agent` a service asks for). */
  headers?: Record<string, string>;
  /** How the refusal names where it came from; the address itself when absent. An address carrying a secret passes its shown form here. */
  shown?: string;
}

/**
 * The JSON body of a GET to `url`, through `doFetch`. An answer other than
 * 2xx is refused by the name the caller gives (`geocoder_unavailable`,
 * `source_unavailable`), with the status and where it came from:
 * `geocoder_unavailable: 503 from https://…`.
 */
export async function getJson(doFetch: Fetch, url: string, refusal: string, options: GetJsonOptions = {}): Promise<unknown> {
  const response = await doFetch(url, { headers: { Accept: 'application/json', ...options.headers } });
  if (!response.ok) throw new Error(`${refusal}: ${response.status} from ${options.shown ?? url}`);
  return response.json();
}

/** The base address of a service without its trailing slashes, ready for a path. */
export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
