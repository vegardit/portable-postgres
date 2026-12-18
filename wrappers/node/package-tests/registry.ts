/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * A local npm registry with the packages that `pack.ts` made. Package managers read a package's versions from it and
 * download its tarball, as they do from npm.
 */
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { readIndex } from "./packages.ts";

export interface Registry extends AsyncDisposable {
  readonly url: string;
  /** The names of the packages whose tarballs were asked for, sorted, also of those that are missing here. */
  readonly requested: () => string[];
}

// Package managers can refuse a version that was published only recently.
const published = "2026-01-01T00:00:00.000Z";

/**
 * Serves the packages of a directory, on `port` or a free one.
 * A tarball may be missing, as long as no package manager asks for it.
 */
export async function startRegistry(directory: string, port = 0): Promise<Registry> {
  const packages = await readIndex(directory);
  const requested = new Set<string>();
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? "").slice(1);
    const listed = packages.find(({ manifest }) => manifest.name === path);
    if (listed !== undefined) {
      const { file, integrity, manifest } = listed;
      const tarball = `http://${request.headers.host ?? ""}/tarballs/${file}`;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        "name": manifest.name,
        "dist-tags": { latest: manifest.version },
        "time": { created: published, modified: published, [manifest.version]: published },
        "versions": { [manifest.version]: { ...manifest, dist: { tarball, integrity } } },
      }));
      return;
    }
    const packed = packages.find(({ file }) => `tarballs/${file}` === path);
    if (packed === undefined) {
      response.writeHead(404).end();
      return;
    }
    requested.add(packed.manifest.name);
    void sendFile(join(directory, packed.file), response);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    requested: () => [...requested].sort(),
    [Symbol.asyncDispose]: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

async function sendFile(path: string, response: ServerResponse): Promise<void> {
  // Read as a whole, so that a missing file gets an answer. A cut connection would make npm try again for minutes.
  const content = await readFile(path).catch(() => undefined);
  if (content === undefined) response.writeHead(404);
  response.end(content);
}
