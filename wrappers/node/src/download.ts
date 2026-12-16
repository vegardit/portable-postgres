/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Downloads an archive into memory with Node's own `fetch`. The caller checks the digest, which proves the content, so
 * the checks here only find errors early. No error shows more of an address than its server and file name, because
 * everything else in it can hold a secret.
 */
import { checkSize, maxArchiveSize } from "./archive.ts";
import { describeError, pause } from "./util.ts";

/** How patient a download is; only tests choose other values than `downloadPatience`. */
export interface DownloadPatience {
  /** How many milliseconds a server may send nothing. */
  readonly silence: number;
  /** The milliseconds before the second attempt and each further one. */
  readonly pauses: readonly number[];
}

/**
 * The patience within an installation's deadline. A proxy that scans files can stay silent until it has the whole file,
 * so a caller who gives more time also gives the server more time. `fetch` itself gives up after 300 seconds.
 */
export function downloadPatience(timeout: number): DownloadPatience {
  return { silence: Math.min(Math.max(60_000, timeout / 5), 300_000), pauses: [1000, 3000] };
}

const maxRedirects = 5;
const redirects: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The encodings that `fetch` undoes without a way to turn that off. One other name in the list makes it undo none. */
const unpackedEncodings: ReadonlySet<string> = new Set([
  "gzip",
  "x-gzip",
  "deflate",
  "br",
  "zstd",
]);

/** A failure that the next attempt may not have. Every other one would only repeat. */
class PassingError extends Error {
  override readonly name = "PassingError";
}

/**
 * Parses an address that an archive can be downloaded from: http or https, without a login. `fetch` refuses a login, with
 * an error that repeats it. Returns `undefined` for everything else, so that the caller reports it in its own words.
 */
export function httpUrl(text: unknown, base?: URL): URL | undefined {
  const url = typeof text === "string" ? URL.parse(text, base) : null;
  return url !== null && /^https?:$/.test(url.protocol) && url.username === ""
      && url.password === ""
    ? url
    : undefined;
}

/** Names an address in messages, by its server and file name only. */
export function urlLabel({ origin, pathname }: URL): string {
  const file = pathname.lastIndexOf("/");
  return origin + (file > 0 ? "/..." : "") + pathname.slice(file);
}

/** Downloads an archive. Rejects with the signal's reason when it is aborted, else with an error that says why. */
export async function download(
  url: URL,
  expected: number | undefined,
  { silence, pauses }: DownloadPatience,
  signal: AbortSignal,
): Promise<Buffer> {
  if (expected !== undefined) checkSize(expected, expected);
  for (let attempt = 0;; attempt++) {
    try {
      // From the first address each time: the one that a server redirects to can be valid for a short time only.
      return await attemptDownload(url, expected, silence, signal);
    } catch (error) {
      signal.throwIfAborted();
      const wait = pauses[attempt];
      if (!(error instanceof PassingError) || wait === undefined) throw error;
      await pause(wait, signal);
    }
  }
}

async function attemptDownload(
  start: URL,
  expected: number | undefined,
  silence: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const attempt = new AbortController();
  const timer = setTimeout(() => {
    attempt.abort(new PassingError(`the server sent nothing for ${silence / 1000} s`));
  }, silence);
  const limit = AbortSignal.any([signal, attempt.signal]);
  /** Waits for `fetch`, whose own errors do not say what happened. */
  const received = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      limit.throwIfAborted();
      throw connectionError(error);
    } finally {
      timer.refresh();
    }
  };
  let url = start;
  try {
    for (let count = 0; count <= maxRedirects; count++) {
      // Redirects are followed here, because `fetch` would also follow one from https to http.
      const { status, headers, body } = await received(
        fetch(url, {
          headers: { "accept-encoding": "identity" },
          redirect: "manual",
          signal: limit,
        }),
      );
      if (redirects.has(status)) {
        url = redirectTarget(url, headers.get("location"));
        continue;
      }
      if (status !== 200) {
        const passes = status === 408 || status === 429 || status >= 500;
        throw new (passes ? PassingError : Error)(`${url.host} answers with status ${status}`);
      }
      const encodings = headers.get("content-encoding")?.toLowerCase().split(",")
        .map(name => name.trim());
      if (encodings?.every(name => unpackedEncodings.has(name)) === true) {
        throw new Error(
          `${url.host} sends it with the header Content-Encoding: ${
            encodings.join(", ")
          }, for which Node.js unpacks it; `
            + "the server must send the file without this header",
        );
      }
      const length = headers.get("content-length");
      if (length !== null) checkSize(Number(length), expected);
      const most = expected ?? maxArchiveSize;
      const bytes = await received(readBody(body, most, () => timer.refresh()));
      if (bytes === undefined) throw new Error(`it has more than ${most} bytes`);
      checkSize(bytes.length, expected);
      return bytes;
    }
    throw new Error(`it is redirected more than ${maxRedirects} times`);
  } finally {
    clearTimeout(timer);
    // Closes the connection of an answer that was not read to its end, which would keep the process alive.
    attempt.abort();
  }
}

/** Reads a body, or stops and returns `undefined` when it has more than `most` bytes. `onData` runs for every part. */
async function readBody(
  body: AsyncIterable<Uint8Array> | null,
  most: number,
  onData: () => void,
): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    onData();
    size += chunk.length;
    if (size > most) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** The digest proves the content, but it does not protect the address, which can hold a secret. */
function redirectTarget(from: URL, location: string | null): URL {
  const to = httpUrl(location, from);
  if (to === undefined || (from.protocol === "https:" && to.protocol === "http:")) {
    throw new Error(
      `${from.host} redirects to an address that is not allowed: it must be http: or https: without a login, and `
        + "https: must not lead to http:",
    );
  }
  return to;
}

/** What the errors of `fetch` have in common, also those of another JavaScript context. */
interface NestedError {
  readonly cause?: NestedError;
  /** Of an `AggregateError`, which Node throws without a message when several addresses of a name do not answer. */
  readonly errors?: readonly NestedError[];
}

/**
 * Says why a connection failed. `fetch` itself says only "fetch failed"; the reason is the innermost error. It is found
 * without `instanceof`, which fails for Node's errors under a test runner with contexts of its own, such as Jest. The
 * original error is not kept as the cause, because nothing rules out that it holds the address.
 */
function connectionError(error: unknown): Error {
  const inner = ({ cause, errors }: NestedError): NestedError | undefined => cause ?? errors?.[0];
  let reason = error as NestedError;
  for (let next = inner(reason); next !== undefined; next = inner(next)) reason = next;
  // Node's own errors name no address, but another library can have replaced `fetch`.
  const text = describeError(reason).replaceAll(/https?:\/\/\S+/gi, "the address");
  // Not tried again, because repeated wrong passwords can lock an account. Only SOCKS proxies have an error code for it.
  if (text.includes("(407)") || text.includes("SOCKS5_AUTH_FAILED")) {
    return new Error("the proxy refuses the login");
  }
  return new PassingError(`the connection failed: ${text}${proxyAdvice()}`);
}

/** Node ignores the usual variables for a proxy by default, so a company's user may wonder why nothing answers. */
function proxyAdvice(): string {
  const { env } = process;
  const name = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].find(key => env[key]);
  return name === undefined || env["NODE_USE_ENV_PROXY"] === "1"
    ? ""
    : `. If this download needs the proxy from ${name}, start Node.js with NODE_USE_ENV_PROXY=1 or --use-env-proxy`;
}
