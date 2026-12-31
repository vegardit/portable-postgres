/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Publishes one package to npm, after its optional dependencies: for the binaries package, these are the platform
 * packages, so that nobody can install it while one of them is missing. It leaves alone what npm has already, so a run
 * that stopped halfway is finished by running it again.
 *
 * Usage: node binaries/npm/publish.ts <output directory of pack.ts> <package> [--publish | --verify-only]
 * Without an option, it only says what it would do. With `--verify-only`, it fails if npm does not have everything yet.
 *
 * It needs no installed dependencies: the job that may publish then runs no code of others but npm itself.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runSuccessfully } from "../../wrappers/node/package-tests/command.ts";
import {
  type PackedPackage,
  readIndex,
  readTarball,
} from "../../wrappers/node/package-tests/packages.ts";
import { compareVersions } from "../sources/compare-versions.ts";

const registry = process.env["NPM_CONFIG_REGISTRY"] ?? "https://registry.npmjs.org/";
/** For each npm command, as a computer can have another registry as its default. */
export const registryOption = `--registry=${registry}`;
/**
 * For `npm publish`, where a registry that a computer has for the scope would win over the general one. The other commands
 * use the general one, and `npm trust` of npm 11 refuses an option for the scope.
 */
export const publishOptions = `--access public ${registryOption} --@vegardit:registry=${registry}`;
const guide = 'section "npm packages" of docs/maintaining.md';

/** What npm says about a package. */
interface Listing {
  readonly versions: Readonly<Record<string, { readonly dist: { readonly tarball: string } }>>;
}

/**
 * The tag under which a version is published, as npm always sets one: `latest` for the highest version, `pg18` for the
 * native packages' highest version of PostgreSQL 18 once there is a later major version, and `backfill` for any other.
 */
export function distTag(
  { name, version }: Pick<PackedPackage["manifest"], "name" | "version">,
  published: readonly string[],
): string {
  // Without npm's placeholder 0.0.0-stage for a package that is new.
  const others = published.filter(other => /^\d+\.\d+\.\d+$/.test(other));
  const major = version.split(".")[0];
  const isNewest = (versions: readonly string[]): boolean =>
    versions.every(other => compareVersions(other, version) < 0);
  if (isNewest(others)) return "latest";
  return name !== "@vegardit/portable-postgres"
      && isNewest(others.filter(other => other.split(".")[0] === major))
    ? `pg${major}`
    : "backfill";
}

/** Reads from the registry, again after a short wait, because nobody has to act on a failure that is over by then. */
async function read(url: string | URL): Promise<Response> {
  for (let attempt = 1;; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (response.status < 500) return response;
      throw new Error(`${String(url)} answered HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 3) {
        throw new Error(
          "Could not read from npm in 3 attempts. Who acts: whoever looks after this run. Choose"
            + ' "Re-run failed jobs" later; it continues where it stopped.',
          { cause: error },
        );
      }
      await delay(attempt * 10_000);
    }
  }
}

/** Returns what npm says about a package, or `undefined` when npm does not know it. */
export async function listing(name: string): Promise<Listing | undefined> {
  const response = await read(new URL(name.replace("/", "%2f"), registry));
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`npm answered HTTP ${response.status} for ${name}`);
  return await response.json() as Listing;
}

/**
 * The parts of a package that its users depend on, by file. Texts for people may differ from what was published: the
 * wording in this repository can have changed since.
 */
async function essentials(tarball: Buffer): Promise<Map<string, string>> {
  const parts = new Map<string, string>();
  for (const [path, content] of await readTarball(tarball)) {
    if (path.endsWith(".md")) continue;
    if (path === "package.json") {
      const manifest = JSON.parse(Buffer.from(content).toString("utf8")) as Record<string, unknown>;
      for (const text of ["description", "keywords", "homepage"]) delete manifest[text];
      parts.set(path, JSON.stringify(manifest));
    } else {
      parts.set(path, createHash("sha256").update(content).digest("hex"));
    }
  }
  return parts;
}

/** Refuses a published version whose content is not the one that was packed. */
async function requireSame(packed: Candidate, url: string): Promise<void> {
  const response = await read(url);
  if (!response.ok) throw new Error(`npm answered HTTP ${response.status} for ${url}`);
  const theirs = await essentials(Buffer.from(await response.arrayBuffer()));
  const ours = await essentials(packed.bytes);
  const different = [...new Set([...ours.keys(), ...theirs.keys()])]
    .filter(path => ours.get(path) !== theirs.get(path)).sort();
  if (different.length > 0) {
    throw new Error(
      `${label(packed)} on npm differs from the package that was packed here in ${
        different.join(", ")
      }. A published`
        + " version cannot be changed. Who acts: a maintainer. Find out where the published version comes from; a"
        + " correction needs a new version.",
    );
  }
}

interface Candidate extends PackedPackage {
  readonly bytes: Buffer;
}

const label = ({ manifest }: PackedPackage): string => `${manifest.name}@${manifest.version}`;

/** Reads a packed package and checks that its tarball is still the one that was packed, and belongs to the name. */
async function candidate(
  directory: string,
  index: readonly PackedPackage[],
  name: string,
): Promise<Candidate> {
  const packed = index.find(({ manifest }) => manifest.name === name);
  if (packed === undefined) throw new Error(`${directory} has no package ${name}`);
  // It becomes a part of a command line.
  if (!/^[a-z0-9-]+-\d+\.\d+\.\d+\.tgz$/.test(packed.file)) {
    throw new Error(`${packed.file} is not the name of a packed package`);
  }
  const bytes = await readFile(join(directory, packed.file));
  if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== packed.integrity) {
    throw new Error(`${packed.file} is not the tarball that was packed`);
  }
  // npm publishes what the tarball says, not what the index says.
  const content = (await readTarball(bytes)).get("package.json") ?? [];
  const manifest = JSON.parse(Buffer.from(content).toString("utf8")) as PackedPackage["manifest"];
  if (manifest.name !== name || packed.file !== `${basename(name)}-${manifest.version}.tgz`) {
    throw new Error(
      `${packed.file} does not contain ${name}, but ${manifest.name}@${manifest.version}`,
    );
  }
  return { ...packed, manifest, bytes };
}

/** Waits until npm lists a version that it has accepted, which can take a moment. */
async function untilListed(packed: Candidate): Promise<void> {
  const end = Date.now() + 10 * 60_000;
  while ((await listing(packed.manifest.name))?.versions[packed.manifest.version] === undefined) {
    if (Date.now() > end) {
      throw new Error(
        `npm accepted ${
          label(packed)
        } but does not list it after 10 minutes. Who acts: whoever looks after this run.`
          + ' Choose "Re-run failed jobs" later; it continues where it stopped.',
      );
    }
    await delay(10_000);
  }
}

if (import.meta.main) {
  const [packages, name, flag] = process.argv.slice(2);
  if (!packages || !name || ![undefined, "--publish", "--verify-only"].includes(flag)) {
    throw new Error(
      "Usage: node binaries/npm/publish.ts <output directory of pack.ts> <package> [--publish | --verify-only]",
    );
  }
  const directory = resolve(packages);
  const index = await readIndex(directory);
  const last = await candidate(directory, index, name);
  const before = await Promise.all(
    Object.keys(last.manifest.optionalDependencies ?? {}).map(dependency =>
      candidate(directory, index, dependency)
    ),
  );
  const all = [...before, last];
  const listings = new Map(
    await Promise.all(
      all.map(async packed => [packed, await listing(packed.manifest.name)] as const),
    ),
  );
  const unknown = all.filter(packed => listings.get(packed) === undefined);
  if (unknown.length > 0 && flag === "--publish") {
    throw new Error(
      `npm does not know ${
        unknown.map(({ manifest }) => manifest.name).join(", ")
      } yet, and lets a workflow publish`
        + ` only to a package that exists. Who acts: a maintainer with npm rights for @vegardit. Follow the ${guide},`
        + ' then choose "Re-run failed jobs".',
    );
  }
  // Everything that is there already is checked before anything is added to it.
  const missing: Candidate[] = [];
  for (const packed of all) {
    const published = listings.get(packed)?.versions[packed.manifest.version];
    if (published === undefined) {
      missing.push(packed);
    } else {
      await requireSame(packed, published.dist.tarball);
      console.log(`npm has ${label(packed)} already, with the same content.`);
    }
  }
  if (missing.length === 0) {
    console.log("Nothing is left to do.");
  } else if (flag === "--verify-only") {
    throw new Error(
      `npm does not have ${missing.map(label).join(", ")}, and --verify-only publishes nothing.`,
    );
  }
  for (const packed of missing) {
    const tag = distTag(packed.manifest, Object.keys(listings.get(packed)?.versions ?? {}));
    if (flag !== "--publish") {
      const note = unknown.includes(packed) ? `, once the package exists (see the ${guide})` : "";
      console.log(`Would publish ${label(packed)} as ${tag}${note}.`);
      continue;
    }
    // A missing optional dependency is no error for a package manager, so it would install no PostgreSQL at all.
    if (packed === last) await Promise.all(before.map(untilListed));
    // npm itself adds the provenance when it logs in with the workflow's identity.
    try {
      await runSuccessfully(`npm publish ./${packed.file} --tag ${tag} ${publishOptions}`,
        directory);
    } catch (error) {
      throw new Error(
        label(packed)
          + " was not published. Who acts: a maintainer with npm rights for @vegardit. If npm refused the"
          + ` login, follow the ${guide}. Then, or after a problem with the network, choose "Re-run failed jobs".`,
        { cause: error },
      );
    }
    console.log(`Published ${label(packed)} as ${tag}.`);
  }
}
