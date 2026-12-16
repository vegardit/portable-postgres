/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the download of an archive against a local web server that answers well, badly or not at all. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { maxArchiveSize } from "../src/archive.ts";
import { download, downloadPatience, httpUrl, urlLabel } from "../src/download.ts";
import { type ArchiveServer, serve } from "./archive-server.ts";

const bytes = randomBytes(100_000);
const size = bytes.length;
// A busy computer can stop this process, and the server in it, for a moment, which must not look like a silent server.
const patience = { silence: 30_000, pauses: [1, 1] };
const running = new AbortController().signal;

/** Returns the error of a download, after checking that nothing in it shows what an address can hide. */
async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(() => assert.fail("the download succeeded"),
    (reason: unknown) => reason);
  assert.ok(error instanceof Error, String(error));
  assert.doesNotMatch(inspect(error, { depth: 10, showHidden: true }), /hidden-/);
  return error;
}

type Answer = (response: ServerResponse, count: number, request: IncomingMessage) => void;
const send: Answer = response => response.end(bytes);
const status = (code: number): Answer => response => response.writeHead(code).end("text");
const redirect = (location: string, code = 302): Answer => (response, count) =>
  count === 1 ? response.writeHead(code, { location }).end("text") : response.end(bytes);
const labelled = (encoding: string): Answer => response =>
  response.writeHead(200, { "content-encoding": encoding, "content-length": size }).end(bytes);
/** Sends the start of a body whose end never comes. */
const begin =
  (headers: Record<string, number>, after?: (response: ServerResponse) => void): Answer =>
  response => {
    response.writeHead(200, headers);
    response.write(bytes.subarray(0, 1000), () => after?.(response));
  };

test("downloads an archive", async () => {
  const cases: Array<[string, Answer, number]> = [
    ["at once", send, 1],
    ["without a length", response => {
      response.write(bytes.subarray(0, 1000));
      response.end(bytes.subarray(1000));
    }, 1],
    ...[301, 302, 303, 307, 308].map((
      code,
    ): [string, Answer, number] => [
      "after the redirect " + code,
      (response, count, request) => {
        const target = "/other?signature=hidden-target";
        if (count === 1) response.writeHead(code, { location: target }).end("text");
        else response.writeHead(request.url === target ? 200 : 404).end(bytes);
      },
      2,
    ]),
    // `fetch` leaves the bytes of these as they are.
    ...["identity", "aws-chunked", "custom-gzip", "gzip, aws-chunked", "aws-chunked, gzip"].map(
      (encoding): [string, Answer, number] => ["with the label " + encoding, labelled(encoding), 1],
    ),
    [
      "from a server that compresses when the client allows it",
      (response, count, request) => {
        const plain = request.headers["accept-encoding"] === "identity";
        (plain ? send : labelled("gzip"))(response, count, request);
      },
      1,
    ],
    ["at the third attempt", (response, count) => {
      if (count < 3) response.writeHead(503).end();
      else response.end(bytes);
    }, 3],
  ];
  for (const [what, answer, requests] of cases) {
    for (const expected of [size, undefined]) {
      await using server = await serve(answer);
      const result = await download(new URL(server.url), expected, patience, running);
      assert.ok(result.equals(bytes), what);
      assert.equal(server.requests(), requests, what);
    }
  }
});

test("refuses a wrong answer at once, and tries again after one that can pass", async () => {
  const notAllowed = /^127\.0\.0\.1:\d+ redirects to an address that is not allowed/;
  const noData = /^the server sent nothing for 1 s$/;
  const cases: Array<[string, Answer, RegExp, number, silence?: number]> = [
    ["a missing file", status(404), /^127\.0\.0\.1:\d+ answers with status 404$/, 1],
    ["no content", response => response.writeHead(204).end(), /status 204/, 1],
    ...[408, 429, 500, 503].map((
      code,
    ): [string, Answer, RegExp, number] => [
      `the status ${code}`,
      status(code),
      new RegExp(`status ${code}$`),
      3,
    ]),
    [
      "a circle",
      response => response.writeHead(302, { location: "?hidden-circle" }).end(),
      /redirected more than 5 times/,
      6,
    ],
    ...["ftp://example.com/hidden-file", "https://user:hidden-word@example.com/", "http://[hidden-"]
      .map(
        (
          location,
        ): [string, Answer, RegExp, number] => [
          "a redirect to " + location,
          redirect(location),
          notAllowed,
          1,
        ],
      ),
    ["a redirect to nowhere", response => response.writeHead(302).end(), notAllowed, 1],
    // `fetch` unpacks these, so that the digest would be the one of another file.
    ...["gzip", "x-gzip", "deflate", "br", "zstd", "GZIP", "br, gzip"].map(
      (
        encoding,
      ): [string, Answer, RegExp, number] => [
        "the label " + encoding,
        labelled(encoding),
        /with the header Content-Encoding/,
        1,
      ],
    ),
    // Their bodies never end, so these are refused before.
    [
      "another length",
      begin({ "content-length": 2000 }),
      /has 2000 bytes, expected are 100000$/,
      1,
    ],
    ["too large", begin({ "content-length": maxArchiveSize + 1 }), /at most 268435456$/, 1],
    [
      "more bytes",
      response => {
        response.write(bytes);
        response.write("x");
      },
      /more than 100000 bytes/,
      1,
    ],
    [
      "fewer bytes",
      response => {
        response.write(bytes.subarray(1));
        response.end();
      },
      /has 99999 bytes, expected are 100000$/,
      1,
    ],
    ["no answer", () => {}, noData, 3, 1000],
    ["no more data", begin({ "content-length": size }), noData, 3, 1000],
    [
      "a cut",
      begin({ "content-length": size }, response => response.destroy()),
      /the connection failed: /,
      3,
    ],
    [
      "a cut without a length",
      begin({}, response => response.destroy()),
      /the connection failed: /,
      3,
    ],
  ];
  for (const [what, answer, problem, requests, silence = patience.silence] of cases) {
    await using server = await serve(answer);
    const limits = { ...patience, silence };
    const error = await failure(download(new URL(server.url), size, limits, running));
    assert.match(error.message, problem, what);
    assert.equal(server.requests(), requests, what);
    // An answer whose body nobody reads would otherwise keep its connection, and with it the process.
    await disconnected(server, what);
  }
});

test("asks for nothing that is larger than an archive may be, whoever says so", async () => {
  await using server = await serve(send);
  const error = await failure(
    download(new URL(server.url), maxArchiveSize + 1, patience, running),
  );
  assert.match(error.message, /allowed are at most 268435456$/);
  assert.equal(server.requests(), 0);
});

async function disconnected(server: ArchiveServer, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (server.connections() > 0) {
    assert.ok(Date.now() < deadline, what + ": the connection stays open");
    await delay(10);
  }
}

/** Replaces `fetch` for one test, for answers and errors that no local server can give. */
function replaceFetch(context: TestContext, result: () => Promise<Response>): () => number {
  const { mock } = context.mock.method(globalThis, "fetch", result);
  return () => mock.callCount();
}

test("waits for a slow server, as long as something arrives", async context => {
  // With a clock of its own, because on a busy computer a real one can make any server look silent.
  let now = 0;
  let due = 0;
  let expire = (): void => {};
  let step = 0;
  const parts = 10;
  context.mock.method(globalThis, "fetch", (_url: URL, { signal }: { signal: AbortSignal }) => {
    let part = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: controller => {
        now += step;
        if (now >= due) expire();
        // As a real connection ends when the download gives up.
        signal.throwIfAborted();
        if (part === parts) controller.close();
        else controller.enqueue(bytes.subarray(part * size / parts, ++part * size / parts));
      },
    }, { highWaterMark: 0 });
    return Promise.resolve(new Response(body));
  });
  const downloadWith = (milliseconds: number): Promise<Buffer> => {
    step = milliseconds;
    const timer = context.mock.method(globalThis, "setTimeout",
      (callback: () => void, limit: number) => {
        const refresh = (): void => {
          due = now + limit;
        };
        refresh();
        expire = callback;
        return { refresh };
      });
    const limits = { silence: 1000, pauses: [] };
    const result = download(new URL("https://example.com/"), size, limits, running);
    // The download has its timer by now, and nothing else may get one that never runs.
    timer.mock.restore();
    return result;
  };
  assert.ok((await downloadWith(999)).equals(bytes));
  assert.match((await failure(downloadWith(1000))).message, /^the server sent nothing for 1 s$/);
});

test("follows no redirect from https to http, which would show the address to everyone on the way", async context => {
  const calls = replaceFetch(context, () =>
    Promise.resolve(
      new Response(null, { status: 302, headers: { location: "http://example.com/hidden-file" } }),
    ));
  const error = await failure(
    download(new URL("https://example.com/hidden-path/archive"), size, patience, running),
  );
  assert.match(error.message, /^example\.com redirects to an address that is not allowed/);
  assert.equal(calls(), 1);
});

test("says why a connection failed", async context => {
  const closed = await serve(send);
  await closed[Symbol.asyncDispose]();
  const refused = async (): Promise<string> =>
    (await failure(download(new URL(closed.url), size, patience, running))).message;
  assert.match(await refused(), /^the connection failed: connect ECONNREFUSED 127\.0\.0\.1:\d+$/);
  for (const name of ["HTTPS_PROXY", "http_proxy"]) {
    process.env[name] = "http://user:hidden-word@127.0.0.1:1";
    const advice =
      /If this download needs the proxy from \w+_proxy, start Node\.js with NODE_USE_ENV_PROXY=1 or --use-env-proxy$/i;
    assert.match(await refused(), advice);
    process.env["NODE_USE_ENV_PROXY"] = "1";
    assert.doesNotMatch(await refused(), advice);
    delete process.env["NODE_USE_ENV_PROXY"];
    delete process.env[name];
  }
  // Under a test runner with contexts of its own, such as Jest, no error of `fetch` is an instance of this Error.
  const foreign: unknown = runInNewContext(`
    new TypeError("fetch failed", { cause: Object.assign(new Error("no such host"), { code: "ENOTFOUND" }) })
  `);
  // A name with several addresses, none of which answers. Node's own error has no message.
  const several = new TypeError("fetch failed", {
    cause: new AggregateError([new Error("connect ETIMEDOUT"), new Error("other")], "none"),
  });
  // Another library can replace `fetch`, and its errors can name the address.
  const talkative = new Error("request to " + closed.url + " failed, reason: no route");
  // Like the status 407 of other proxies, and for the same reason not tried again.
  const login = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Authentication failed"), {
      code: "UND_ERR_SOCKS5_AUTH_FAILED",
    }),
  });
  for (
    const [reason, text, attempts] of [
      [foreign, /ENOTFOUND: .*no such host$/, 3],
      [several, /connect ETIMEDOUT$/, 3],
      [talkative, /request to .* failed, reason: no route$/, 3],
      [login, /^the proxy refuses the login$/, 1],
    ] as const
  ) {
    const calls = replaceFetch(context, () => Promise.reject(reason));
    assert.match(await refused(), text);
    assert.equal(calls(), attempts);
    context.mock.restoreAll();
  }
});

test("asks a proxy only once when it refuses the login", { timeout: 60_000 }, async () => {
  // Repeated wrong passwords can lock an account. The rule depends on the text of Node's error.
  let logins = 0;
  const proxy = createServer(socket => {
    socket.on("error", () => {}).once("data", () => {
      logins++;
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n");
    });
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = `http://user:hidden-word@127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    for (const url of ["https://example.com/archive", "http://example.com/archive"]) {
      logins = 0;
      const module = new URL("../src/download.ts", import.meta.url).href;
      const child = spawn(process.execPath, [
        "--input-type=module",
        "--eval",
        `
        import { inspect } from "node:util";
        import { download } from ${JSON.stringify(module)};
        const patience = { silence: 10_000, pauses: [1, 1] };
        await download(new URL(${JSON.stringify(url)}), 1, patience, new AbortController().signal)
          .catch(error => console.log(inspect(error, { depth: 10, showHidden: true })));
      `,
      ], {
        // Node reads the variables for a proxy only at its start.
        env: { ...process.env, HTTP_PROXY: address, HTTPS_PROXY: address, NODE_USE_ENV_PROXY: "1" },
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        output += text;
      });
      await once(child, "close");
      assert.match(output, /the proxy refuses the login/);
      assert.doesNotMatch(output, /hidden-/);
      assert.equal(logins, 1, url);
    }
  } finally {
    proxy.close();
  }
});

test("stops at an abort, also between two attempts", { timeout: 60_000 }, async () => {
  const reason = new Error("enough");
  // Limits that the test would not survive.
  const patient = { silence: 600_000, pauses: [600_000] };
  const answers: Array<[string, Answer]> = [
    ["before the answer", () => {}],
    ["in the body", begin({ "content-length": size })],
    ["in the pause", status(503)],
  ];
  for (const [what, answer] of answers) {
    await using server = await serve(answer);
    const controller = new AbortController();
    const result = download(new URL(server.url), size, patient, controller.signal);
    while (server.requests() === 0) await delay(5);
    await delay(50);
    controller.abort(reason);
    await assert.rejects(result, (error: unknown) => error === reason, what);
    await disconnected(server, what);
    assert.equal(server.requests(), 1, what);
  }
});

test("waits longer for a silent server when the caller gives more time", () => {
  const silence = (timeout: number): number => downloadPatience(timeout).silence;
  // A proxy that scans files can stay silent until it has the whole file.
  assert.equal(silence(1000), 60_000);
  assert.equal(silence(300_000), 60_000);
  assert.equal(silence(1_000_000), 200_000);
  // `fetch` itself gives up after this time.
  assert.equal(silence(2_147_483_647), 300_000);
});

test("names an address without its secrets", () => {
  const label = (text: string): string => urlLabel(httpUrl(text) ?? assert.fail());
  assert.equal(label("https://example.com/a.zip?b#c"), "https://example.com/a.zip");
  assert.equal(label("https://example.com:8443/x/y/a.zip?b"), "https://example.com:8443/.../a.zip");
  assert.equal(label("http://example.com"), "http://example.com/");
});
