/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Publishes fixture packages with the real npm to a registry of its own, as a published version cannot be taken back. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, expect, it } from "vitest";
import { artifactTargets } from "../binaries/artifact/runtime-layout.ts";
import { distTag } from "../binaries/npm/publish.ts";
import { root } from "../binaries/paths.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory, cleanup } = temporaryDirectories("npm-publish");
const prefix = "@vegardit/portable-postgres-";
const platforms = artifactTargets.map(target => prefix + target);
const binaries = prefix + "binaries";
const wrapper = "@vegardit/portable-postgres";
const version = "18.7.1";
/** npm is slow to start on Windows, and a case runs it up to seven times. */
const timeLimit = 180_000;

type Listed = { versions: Record<string, Buffer>; tags: Record<string, string> };

/** The packages that the registry has, by name. */
let listed: Map<string, Listed>;
/** What was published, in this order. */
let published: string[];
/** The workflows that the registry was told to trust. */
let trusted: string[];
/** Whether the registry refuses to publish, as npm does when it does not trust the workflow. */
let refusing: boolean;
let server: Server;
let url: string;
/** What each npm command gets from the computer that it runs on. */
let computer: Record<string, string>;

beforeEach(async () => {
  // As after the setup for npm: every package exists, without a release.
  listed = new Map([...platforms, binaries].map(name => [
    name,
    { versions: { "0.0.0-stage": Buffer.alloc(0) }, tags: { latest: "0.0.0-stage" } },
  ]));
  published = [];
  trusted = [];
  refusing = false;
  server = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? "").slice(1);
    const [name = "", tarball] = path.split("/-/");
    const known = listed.get(name);
    if (path === "-/whoami") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ username: "fixture" }));
    } else if (request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const [{ claims, permissions }] = JSON.parse(text) as [{
          claims: { repository: string; workflow_ref: { file: string } };
          permissions: string[];
        }];
        trusted.push([path, claims.repository, claims.workflow_ref.file, ...permissions].join(" "));
        response.writeHead(201, { "content-type": "application/json" }).end(text);
      });
    } else if (request.method === "PUT" && refusing) {
      response.writeHead(403, { "content-type": "application/json" }).end("{}");
    } else if (request.method === "PUT") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          "dist-tags": Record<string, string>;
          "_attachments": Record<string, { data: string }>;
        };
        const [[tag, number]] = Object.entries(body["dist-tags"]) as [[string, string]];
        const [{ data }] = Object.values(body["_attachments"]) as [{ data: string }];
        const entry = known ?? { versions: {}, tags: {} };
        entry.versions[number] = Buffer.from(data, "base64");
        entry.tags[tag] = number;
        listed.set(name, entry);
        published.push(`${name}@${number} ${tag}`);
        response.writeHead(201, { "content-type": "application/json" }).end("{}");
      });
    } else if (known === undefined) {
      response.writeHead(404, { "content-type": "application/json" }).end("{}");
    } else if (tarball === undefined) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name,
        "dist-tags": known.tags,
        "versions": Object.fromEntries(Object.keys(known.versions).map(number => [
          number,
          { name, version: number, dist: { tarball: `${url}${name}/-/${number}` } },
        ])),
      }));
    } else {
      response.end(known.versions[tarball]);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  // Not the developer's own settings: with a login to npm, a fixture could be published there. The scope's registry,
  // where nothing listens, would win over the general one, as on the computer of somebody who has set one.
  const settings = await directory();
  await writeFile(join(settings, "user"),
    `${url.slice("http:".length)}:_authToken=fixture\n@vegardit:registry=http://127.0.0.1:9/\n`);
  computer = {
    NPM_CONFIG_USERCONFIG: join(settings, "user"),
    NPM_CONFIG_GLOBALCONFIG: join(settings, "global"),
    NPM_CONFIG_REGISTRY: url,
  };
});

afterEach(async () => {
  server.close();
  server.closeAllConnections();
  await cleanup();
});

/** Packs one fixture package, with the paths that a package's tarball has. */
async function pack(name: string, files: Readonly<Record<string, string>> = {}): Promise<Buffer> {
  const cwd = await directory();
  const manifest = {
    name,
    version,
    description: "fixture",
    ...name === binaries
      ? { optionalDependencies: Object.fromEntries(platforms.map(item => [item, version])) }
      : {},
  };
  const content = {
    "package.json": JSON.stringify(manifest),
    archive: name,
    "README.md": "new",
    ...files,
  };
  for (const [path, text] of Object.entries(content)) {
    await mkdir(dirname(join(cwd, "package", path)), { recursive: true });
    await writeFile(join(cwd, "package", path), text);
  }
  await create({ file: join(cwd, "package.tgz"), cwd, gzip: true, portable: true },
    Object.keys(content).map(path => "package/" + path));
  return readFile(join(cwd, "package.tgz"));
}

/** Writes the packages of a release and their index, as `pack.ts` does. */
async function packages(): Promise<string> {
  const output = await directory();
  const index = await Promise.all([...platforms, binaries].map(async name => {
    const bytes = await pack(name);
    const file = `${name.slice("@vegardit/".length)}-${version}.tgz`;
    await writeFile(join(output, file), bytes);
    return {
      file,
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      manifest: {
        name,
        version,
        ...name === binaries
          ? { optionalDependencies: Object.fromEntries(platforms.map(item => [item, version])) }
          : {},
      },
    };
  }));
  await writeFile(join(output, "packages.json"), JSON.stringify(index));
  return output;
}

type Result = { code: number; text: string };

const publish = (output: string, ...flags: string[]): Promise<Result> =>
  runScript("publish.ts", [output, binaries, ...flags]);

function runScript(name: string, args: string[]): Promise<Result> {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [join(root, "binaries/npm", name), ...args],
      { env: { ...process.env, ...computer } },
      (error, stdout, stderr) => resolve({ code: error === null ? 0 : 1, text: stdout + stderr }),
    );
  });
}

it("tags the highest version latest, the highest of an older major version with that, and others as backfill", () => {
  const tag = (number: string, others: string[], name = binaries): string =>
    distTag({ name, version: number }, others);
  expect(tag("18.7.1", ["0.0.0-stage"])).toBe("latest");
  expect(tag("18.10.1", ["18.7.1", "18.9.12"])).toBe("latest");
  expect(tag("18.10.1", ["18.7.1", "19.0.1"])).toBe("pg18");
  expect(tag("18.7.2", ["18.7.1", "18.8.1"])).toBe("backfill");
  // The wrapper's major version is none of PostgreSQL.
  expect(tag("1.0.0", ["0.0.0", "0.9.0"], wrapper)).toBe("latest");
  expect(tag("1.4.1", ["1.4.0", "2.0.0"], wrapper)).toBe("backfill");
});

it("publishes the binaries package last, and nothing again in a second run", async () => {
  const output = await packages();
  const planned = await publish(output);
  expect(planned.text).toContain(`Would publish ${binaries}@${version} as latest.`);
  const early = await publish(output, "--verify-only");
  expect(early.code).toBe(1);
  expect(early.text).toContain(`npm does not have ${platforms[0]}@${version}, `);
  expect(published).toEqual([]);
  const first = await publish(output, "--publish");
  expect(first).toMatchObject({ code: 0 });
  expect(published).toEqual([...platforms, binaries].map(name => `${name}@${version} latest`));
  const second = await publish(output, "--publish");
  expect(second.text).toContain("Nothing is left to do.");
  await expect(publish(output, "--verify-only")).resolves.toMatchObject({ code: 0 });
  expect(published).toHaveLength(7);
}, timeLimit);

it("finishes a run that stopped halfway, also when only the texts for people have changed",
  async () => {
    const output = await packages();
    for (const name of platforms.slice(0, 5)) {
      listed.get(name)!.versions[version] = await pack(name, { "README.md": "old" });
    }
    const result = await publish(output, "--publish");
    expect(result).toMatchObject({ code: 0 });
    expect(published).toEqual([platforms[5]!, binaries].map(name => `${name}@${version} latest`));
  }, timeLimit);

it("publishes nothing beside a version that has other content", async () => {
  const output = await packages();
  listed.get(platforms[5]!)!.versions[version] = await pack(platforms[5]!, { archive: "foreign" });
  const result = await publish(output, "--publish");
  expect(result.code).toBe(1);
  expect(result.text).toContain(`${platforms[5]}@${version} on npm differs`);
  expect(result.text).toContain("in archive.");
  expect(published).toEqual([]);
}, timeLimit);

it("refuses to start before the packages exist on npm, but shows its plan", async () => {
  const output = await packages();
  listed.delete(binaries);
  const refused = await publish(output, "--publish");
  expect(refused.code).toBe(1);
  expect(refused.text).toContain(`npm does not know ${binaries} yet`);
  expect(published).toEqual([]);
  const planned = await publish(output);
  expect(planned).toMatchObject({ code: 0 });
  expect(planned.text).toContain("once the package exists");
}, timeLimit);

it("says who acts when npm refuses to publish", async () => {
  refusing = true;
  const result = await publish(await packages(), "--publish");
  expect(result.code).toBe(1);
  expect(result.text).toContain(
    `${platforms[0]}@${version} was not published. Who acts: a maintainer`,
  );
  // With npm's own words.
  expect(result.text).toContain("403 Forbidden");
  expect(published).toEqual([]);
}, timeLimit);

it("refuses a package whose entry in the index does not fit its tarball", async () => {
  const output = await packages();
  const path = join(output, "packages.json");
  const index = JSON.parse(await readFile(path, "utf8")) as Array<{ file: string }>;
  const [first, second] = index;
  // The name becomes a part of a command line, in the job that may publish.
  const name = `${first!.file} & echo run`;
  await copyFile(join(output, first!.file), join(output, name));
  await writeFile(path, JSON.stringify([{ ...first, file: name }, ...index.slice(1)]));
  const command = await publish(output, "--publish");
  expect(command.code).toBe(1);
  expect(command.text).toContain("is not the name of a packed package");
  await writeFile(path,
    JSON.stringify([{ ...second, manifest: { name: platforms[0], version } }, ...index.slice(1)]));
  const other = await publish(output, "--publish");
  expect(other.code).toBe(1);
  expect(other.text).toContain(`does not contain ${platforms[0]}`);
  expect(published).toEqual([]);
}, timeLimit);

it("refuses a tarball that is not the one that was packed", async () => {
  const output = await packages();
  await writeFile(join(output, `portable-postgres-${artifactTargets[0]}-${version}.tgz`),
    await pack(platforms[0]!, { archive: "swapped" }));
  const result = await publish(output, "--publish");
  expect(result.code).toBe(1);
  expect(result.text).toContain("is not the tarball that was packed");
  expect(published).toEqual([]);
}, timeLimit);

it("sets up npm once: a placeholder for a package that is new, and trust in the workflow for each",
  async () => {
    listed.delete(binaries);
    const planned = await runScript("setup.ts", []);
    expect(planned.text).toContain(`Would publish a placeholder of ${binaries}.`);
    expect([published, trusted]).toEqual([[], []]);
    const result = await runScript("setup.ts", ["--apply"]);
    expect(result).toMatchObject({ code: 0 });
    expect(published).toEqual([binaries, wrapper].map(name => `${name}@0.0.0 latest`));
    expect(trusted).toEqual(
      [...platforms, binaries, wrapper].map(name =>
        `-/package/${name}/trust vegardit/portable-postgres release.yml createPackage`
      ),
    );
    // What the setup leaves behind is what the workflow needs.
    const output = await packages();
    await expect(publish(output, "--publish")).resolves.toMatchObject({ code: 0 });
    expect(listed.get(binaries)!.tags).toEqual({ latest: version });
  }, timeLimit);
