/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks that the READMEs show the examples that the package tests run, so that a change to only one of them fails. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

async function text(url: URL): Promise<string> {
  return (await readFile(url, "utf8")).replaceAll("\r\n", "\n");
}

const examples = new URL("../package-tests/examples/", import.meta.url);

/** Compares TypeScript blocks of a README with the files of the examples. */
async function assertShown(blocks: string[], files: string[], readme: string): Promise<void> {
  assert.deepEqual(
    blocks,
    await Promise.all(files.map(file => text(new URL(file, examples)))),
    `Change ${readme} and ${files.join(", ")} in package-tests/examples alike.`,
  );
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
  await assertShown(codeBlocks(readme, "usage-npm"), [
    "quick-start.ts",
    "vitest.global-setup.ts",
    "item.test.ts",
  ], "README.md");
});

test("shows in the wrapper's README only TypeScript examples that the package tests run", async () => {
  const readme = await text(new URL("../README.md", import.meta.url));
  const blocks = [...codeBlocks(readme, "quick-start"), ...codeBlocks(readme, "start")];
  await assertShown(blocks, ["quick-start.ts", "extensions.ts"], "wrappers/node/README.md");
  // A further example, wherever it stands, would be one that nothing runs. So this counts them without regard to what
  // precedes them, such as a list marker. The formatter turns other fences, such as ~~~ts, into this form.
  assert.equal(readme.match(/```(?:ts|typescript)\b/g)?.length, blocks.length);
});
