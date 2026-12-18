/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks that the README shows the examples that the package tests run, so that a change to only one of them fails. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

async function text(url: URL): Promise<string> {
  return (await readFile(url, "utf8")).replaceAll("\r\n", "\n");
}

/** The TypeScript blocks of the README's section `anchor`, up to the next heading of its level or a higher one. */
function codeBlocks(readme: string, anchor: string): string[] {
  const heading = new RegExp(`^(#+) <a name="${anchor}"></a>.*$`, "m").exec(readme);
  assert.ok(heading, `The README has no section ${anchor}.`);
  // Matches whole code blocks, so that a line in one, such as a shell comment, is not taken for the next heading.
  const parts = new RegExp(`^\`\`\`(\\w*)\\n(.*?)^\`\`\`$|^#{1,${heading[1]?.length}} `, "gms");
  const blocks: string[] = [];
  for (const [, language, code] of readme.slice(heading.index + heading[0].length).matchAll(
    parts,
  )) {
    if (language === undefined) break; // The next heading.
    if (language === "ts" || language === "typescript") blocks.push(code ?? "");
  }
  return blocks;
}

test("shows in the README for npm the examples that the package tests run", async () => {
  const readme = await text(new URL("../../../README.md", import.meta.url));
  const examples = new URL("../package-tests/examples/", import.meta.url);
  const files = ["quick-start.ts", "vitest.global-setup.ts", "item.test.ts"];
  assert.deepEqual(
    codeBlocks(readme, "usage-npm"),
    await Promise.all(files.map(file => text(new URL(file, examples)))),
    `Change README.md and ${files.join(", ")} in package-tests/examples alike.`,
  );
});
