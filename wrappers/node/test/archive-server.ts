/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * A local web server for the tests that download an archive. A module that uses it also leaves the developer's own proxy
 * out of its requests and out of the processes that it starts.
 */
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  setGlobalProxyFromEnv,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";

const proxyVariables = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]
  .flatMap(name => [name, name.toLowerCase()]);

// Node has read them at its start, so deleting them is not enough when its proxy support is on.
if (proxyVariables.some(name => process.env[name])) {
  setGlobalProxyFromEnv({ HTTP_PROXY: "http://127.0.0.1", NO_PROXY: "*" });
}
for (const name of proxyVariables) delete process.env[name];
delete process.env["NODE_USE_ENV_PROXY"];
delete process.env["PORTABLE_POSTGRES_OFFLINE"];

export interface ArchiveServer extends AsyncDisposable {
  /** The address of an archive. Everything in it that an error must not show contains the word `hidden`. */
  readonly url: string;
  readonly requests: () => number;
  readonly connections: () => number;
}

/** Starts a server that gives every request to `answer`, with the number of requests so far. */
export async function serve(
  answer: (response: ServerResponse, count: number, request: IncomingMessage) => unknown,
): Promise<ArchiveServer> {
  let requests = 0;
  const connections = new Set<Socket>();
  const server = createServer((request, response) => {
    answer(response, ++requests, request);
  });
  // So that a connection which stays open belongs to an answer that has not ended.
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket: Socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hidden-path/archive?token=hidden-query#hidden-fragment`,
    requests: () => requests,
    connections: () => connections.size,
    [Symbol.asyncDispose]: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}
