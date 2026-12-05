/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Reads an extension's control file and its install scripts as PostgreSQL does, for the release validation of
 * each extension's default version.
 */
type ControlDefault = { version: string } | { problem: string };

// PostgreSQL's configuration lexer accepts a bare word, integer (possibly with units), or real.
const bareWord = /^[A-Za-z_\u0080-\u00FF][\w.:/\u0080-\u00FF-]*$/;
const bareNumber = /^[+-]?(?:(?:0x[\da-fA-F]+|\d+)[a-zA-Z]*|\d*\.\d*(?:[eE][+-]?\d+)?)$/;
// With the optional equals sign omitted, a quote or a leading plus can start the next token.
const settingName = /^(?:default_version|include_if_exists|include_dir|include)(?=[ ='+]|$)/i;
const escapes: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decodes one configuration value in its original bytes, including PostgreSQL's octal escapes. */
function valueBytes(token: string): string | undefined {
  if (bareWord.test(token) || bareNumber.test(token)) return token;
  const quoted = /^'((?:[^'\\]|''|\\[\s\S])*)'$/.exec(token);
  return quoted?.[1]?.replaceAll(/''|\\([0-7]{1,3}|[\s\S])/g, (_match, escaped?: string) => {
    if (escaped === undefined) return "'";
    if (/^[0-7]/.test(escaped)) return String.fromCodePoint(Number.parseInt(escaped, 8) & 0xFF);
    return escapes[escaped] ?? escaped;
  });
}

/**
 * Reads the effective direct default_version. maxVersionBytes comes from the longest available SQL filename:
 * a longer value cannot match one, even if the control file is enormous.
 *
 * It finds the default that PostgreSQL would use, but does not validate the file: PostgreSQL also rejects
 * unknown parameters, including an upper-case DEFAULT_VERSION, and a qualified name such as a.b as a value.
 * CREATE EXTENSION in the native smoke test catches such files.
 */
export async function readControlDefault(
  chunks: AsyncIterable<Uint8Array>,
  maxVersionBytes: number,
): Promise<ControlDefault> {
  // Four source bytes can encode one version byte as an octal escape. The rest holds the key,
  // separators and quotes. Whitespace outside quotes is collapsed and comments are discarded.
  const maxPrefix = "default_version = '' ".length + 4 * maxVersionBytes;
  let result: ControlDefault = { problem: "missing default_version" };
  let prefix = "";
  let quoted = false;
  let escaped = false;
  let skipRest: "comment" | "overflow" | undefined;

  function finishLine(): void {
    const key = settingName.exec(prefix)?.[0];
    if (key === "default_version") {
      const token = prefix.slice(key.length).replace(/^ *=? */, "").replace(/ $/, "");
      const bytes = skipRest === "overflow" ? undefined : valueBytes(token);
      result = bytes === undefined || bytes.length > maxVersionBytes
        ? { problem: "invalid or unmatched default_version" }
        : { version: Buffer.from(bytes, "latin1").toString("utf8") };
    } else if (key?.toLowerCase().startsWith("include")) {
      // An include takes effect here. A later direct assignment establishes the default again.
      result = { problem: "default_version may be set by an include directive" };
    }
    prefix = "";
    quoted = false;
    escaped = false;
    skipRest = undefined;
  }

  for await (const chunk of chunks) {
    for (let index = 0; index < chunk.length; index++) {
      if (skipRest) {
        index = chunk.indexOf(10, index);
        if (index < 0) break;
      }
      const char = String.fromCodePoint(chunk[index]!);
      if (char === "\n") {
        finishLine();
      } else if (!quoted && char === "#") {
        skipRest = "comment";
      } else if (!quoted && (char === " " || char === "\t" || char === "\r")) {
        if (prefix && !prefix.endsWith(" ")) prefix += " ";
      } else if (prefix.length >= maxPrefix) {
        skipRest = "overflow";
      } else {
        prefix += char;
        if (escaped) escaped = false;
        else if (quoted && char === "\\") escaped = true;
        else if (char === "'") quoted = !quoted;
      }
    }
  }
  finishLine();
  return result;
}

/**
 * Returns whether PostgreSQL accepts `name` as an extension or version name: not empty, without `--`, not
 * beginning or ending with `-`, and without a directory separator. PostgreSQL treats a backslash as a separator
 * on Windows only; it is refused everywhere here.
 */
function isValidName(name: string): boolean {
  return name !== "" && !name.includes("--") && !/^-|-$|[/\\]/.test(name);
}

/**
 * Returns whether the scripts install `version`: a base script `<name>--<version>.sql`, or a base script of an
 * older version with upgrade scripts `<name>--<from>--<to>.sql` that lead to it. Every script path starts with
 * `prefix`, which ends with `<name>--`.
 */
export function hasInstallPath(sql: readonly string[], prefix: string, version: string): boolean {
  // PostgreSQL refuses an invalid version name before it looks for a script. With "--", a version could also
  // match an upgrade script as a base script.
  if (!isValidName(version)) return false;
  if (sql.includes(prefix + version + ".sql")) return true;
  // PostgreSQL checks only the requested version's name. It builds upgrade paths from every script name as it is,
  // so the names along the path are not checked here either.
  const reachable = new Set<string>();
  const upgrades = new Map<string, string[]>();
  for (const path of sql) {
    const [from, to, ...rest] = path.slice(prefix.length, -".sql".length).split("--");
    if (from === undefined || rest.length > 0) continue;
    if (to === undefined) reachable.add(from);
    else {
      const next = upgrades.get(from);
      if (next === undefined) upgrades.set(from, [to]);
      else next.push(to);
    }
  }
  // Set iteration visits newly reached versions once, even when upgrade scripts form a cycle.
  for (const from of reachable) {
    for (const to of upgrades.get(from) ?? []) {
      if (to === version) return true;
      reachable.add(to);
    }
  }
  return false;
}
