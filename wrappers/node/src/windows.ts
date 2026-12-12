/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * What the start needs on Windows before anything runs: paths that `cmd.exe` or the ANSI code page would change, and
 * an instance directory that only the current user can open. PostgreSQL's programs take their arguments and open their
 * files in the ANSI code page, and `pg_ctl` starts the server through `cmd.exe`.
 */
import { randomBytes } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./child.ts";

/** The programs of `System32`, by full path, so that no directory on the caller's `PATH` can stand in for them. */
function systemProgram(name: string): string {
  return join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", name);
}

/** A minimal environment for the system programs: they need nothing but `SYSTEMROOT`. */
function systemEnvironment(): Record<string, string> {
  return { SYSTEMROOT: process.env["SYSTEMROOT"] ?? "C:\\Windows" };
}

/** The decoders of the ANSI code pages that Windows uses as the system default, by code page number. */
const decoderLabels: Readonly<Record<number, string>> = {
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
};

/** The double-byte code pages: a lead byte from 0x81 is followed by a second byte. */
const doubleByte: ReadonlySet<number> = new Set([932, 936, 949, 950]);

/** The UTF-8 code page, which the system can use as its ANSI code page (a beta option since Windows 10 1903). */
const utf8CodePage = 65_001;

/** The characters outside ASCII that reach PostgreSQL unchanged, built once per code page. */
const characterSets = new Map<number, ReadonlySet<string>>();

/**
 * The characters outside ASCII that reach PostgreSQL unchanged in a code page, from decoding every byte and, for a
 * double-byte code page, every pair of bytes. Windows replaces any other character by a similar one or by `?`.
 * PostgreSQL turns every byte 0x5C (`\`) of a path into `/`, also the second byte of a character such as ソ
 * (83 5C) in code page 932, so such a character is left out, also when it has a second code without that byte.
 */
function characterSet(codePage: number): ReadonlySet<string> {
  const known = characterSets.get(codePage);
  if (known !== undefined) return known;
  const characters = new Set<string>();
  const changed = new Set<string>();
  const label = decoderLabels[codePage];
  if (label !== undefined) {
    const decoder = new TextDecoder(label);
    const add = (bytes: Uint8Array): void => {
      const text = decoder.decode(bytes);
      const single = text !== "" && String.fromCodePoint(text.codePointAt(0)!) === text;
      if (!single || text === "\uFFFD") return;
      if (bytes.includes(0x5C)) changed.add(text);
      else characters.add(text);
    };
    for (let first = 0x80; first <= 0xFF; first++) {
      add(Uint8Array.of(first));
      if (!doubleByte.has(codePage) || first < 0x81 || first > 0xFE) continue;
      for (let second = 0x40; second <= 0xFE; second++) add(Uint8Array.of(first, second));
    }
    for (const text of changed) characters.delete(text);
  }
  characterSets.set(codePage, characters);
  return characters;
}

/**
 * Whether a text reaches PostgreSQL unchanged in the ANSI code page. An unknown code page passes only ASCII, which
 * refuses rather than risks a path that the server would open under another name.
 */
export function unchangedInCodePage(text: string, codePage: number): boolean {
  if (codePage === utf8CodePage) return true;
  const characters = characterSet(codePage);
  for (const character of text) {
    if (character.codePointAt(0)! >= 0x80 && !characters.has(character)) return false;
  }
  return true;
}

/**
 * Reads bytes that PostgreSQL's programs received in the ANSI code page, such as the data directory that the server
 * reports. With the UTF-8 code page, or an unknown one, which passes only ASCII, they are UTF-8.
 */
export function fromAnsiBytes(bytes: Uint8Array, codePage: number | undefined): string {
  const label = codePage === undefined ? undefined : decoderLabels[codePage];
  return new TextDecoder(label ?? "utf8").decode(bytes);
}

/**
 * Whether two paths name the same directory on Windows, which ignores the letter case and reads `/` as `\`. A
 * directory that differs only in case, on a volume that distinguishes case, would belong to another server, and that
 * server fails the identity query's login with this instance's random password before this comparison.
 */
export function sameWindowsPath(a: string, b: string): boolean {
  const form = (path: string): string => path.replaceAll("\\", "/").toLowerCase();
  return form(a) === form(b);
}

/** Reads the ANSI code page number from the output of `reg query … /v ACP`. */
export function parseAnsiCodePage(output: string): number | undefined {
  const match = /\bACP\s+REG_SZ\s+(\d+)/.exec(output);
  return match === null ? undefined : Number(match[1]);
}

let ansiCodePageNumber: Promise<number | undefined> | undefined;

/** The system's ANSI code page, read once from the registry, or `undefined` when it cannot be read. */
export function ansiCodePage(): Promise<number | undefined> {
  ansiCodePageNumber ??= run(systemProgram("reg.exe"), [
    "query",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage",
    "/v",
    "ACP",
  ], { environment: systemEnvironment(), timeout: 10_000 })
    .then(result => result.code === 0 ? parseAnsiCodePage(result.stdout) : undefined,
      () => undefined);
  return ansiCodePageNumber;
}

/**
 * Why a path cannot be handed to PostgreSQL on Windows, or `undefined` when it can. `pg_ctl` passes the installation
 * root and the instance directory through `cmd.exe`, which expands `%`, and `!` when delayed expansion is on, and the
 * programs open them in the ANSI code page.
 */
export function windowsPathProblem(path: string, codePage: number | undefined): string | undefined {
  if (path.includes("%")) return "contains %, which cmd.exe expands";
  // The registry can turn on delayed expansion for every cmd.exe, which then also expands !NAME!.
  if (path.includes("!")) return "contains !, which cmd.exe expands when delayed expansion is on";
  if (!unchangedInCodePage(path, codePage ?? 0)) {
    return codePage === undefined
      ? "contains characters outside ASCII, and the system's ANSI code page could not be read"
      : `contains characters that do not reach PostgreSQL unchanged in the system's ANSI code page ${codePage}`;
  }
  return undefined;
}

/**
 * Gives the current user, and nobody else, access to a new, empty directory and everything that will be created in it:
 * its access list ends up as a single entry that grants the user's security identifier full control, inherited by
 * everything in it. The server runs with the user's identifier also when `pg_ctl` drops an administrator's rights.
 *
 * Removing the inherited entries is not always enough. A new directory can also get explicit entries: from the
 * creator's default access list when the parent has no inheritable entries, and as copies of the parent's inheritable
 * entries that do not count as inherited, as on GitHub's Windows runners. Such a copy can name any account. So
 * `/reset` first replaces the whole list with what the parent passes on, all of it marked as inherited, and
 * `/inheritance:r` then drops all of that. Unlike removing entries by account, this also clears an entry for an
 * account that no longer exists, which icacls cannot name. The directory is refused when anything else remains.
 *
 * Until the restriction, an account that the parent gives rights to new folders could open the directory and keep
 * that handle, which is why the parent must give no other user such rights (see the `directory` option). Such an
 * account could also create a file or folder in it first, which keeps an access list of its own, so a directory that
 * is not empty after the restriction is refused. The owner can always change the list; for an elevated process that is
 * the Administrators group, whose members can take ownership of anything anyway.
 */
export async function restrictToCurrentUser(directory: string): Promise<void> {
  const environment = systemEnvironment();
  const user = await run(systemProgram("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    environment,
    timeout: 10_000,
  });
  const sid = /"(S-1-[\d-]+)"/.exec(user.stdout)?.[1];
  if (user.code !== 0 || sid === undefined) {
    throw new Error(`Could not read the current user's security identifier: ${user.output.trim()}`);
  }
  const icacls = async (args: readonly string[]): Promise<string> => {
    const result = await run(systemProgram("icacls.exe"), [directory, ...args], {
      environment,
      timeout: 10_000,
    });
    if (result.code !== 0) {
      throw new Error(`Could not restrict access to ${directory}: ${result.output.trim()}`);
    }
    return result.output;
  };
  await icacls(["/reset"]);
  await icacls(["/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]);
  const saved = await saveAccessList(icacls);
  if (!onlyUserGrant(saved, sid)) {
    throw new Error(
      `Could not restrict access to ${directory}: its access list still has other entries: ${
        accessList(saved)
      }`,
    );
  }
  // Checked after the restriction, so that nobody else can add an entry afterwards. An entry from before, such as a
  // pgpass, data or server.log that the start would then write into, could let its creator read what is written.
  const entries = await readdir(directory);
  if (entries.length > 0) {
    throw new Error(
      `Could not restrict access to ${directory}: it already holds ${entries.join(", ")}, `
        + "which may have an access list of its own",
    );
  }
}

/**
 * What `icacls /save` writes for the directory: its name and its access list in SDDL form, such as
 * `D:PAI(A;OICI;FA;;;S-1-5-21-…)`, as UTF-16 lines. SDDL names accounts by security identifier, or by a short name
 * such as `BA`, in every language. The file is outside the directory: until the check is done, an account that the
 * parent gave rights could replace a file in it, and a deny entry for the user could keep one from being written. The
 * user's temporary folder is normally only the user's.
 */
async function saveAccessList(
  icacls: (args: readonly string[]) => Promise<string>,
): Promise<string> {
  const file = join(tmpdir(),
    `portable-postgres-access-list-${randomBytes(8).toString("hex")}.txt`);
  try {
    await icacls(["/save", file]);
    return (await readFile(file)).toString("utf16le");
  } finally {
    // The file holds only the access list, nothing secret. A delete that fails, such as while a virus scanner holds
    // the file, must neither fail a start whose list is correct nor hide the error of the save.
    await rm(file, { force: true }).catch(() => {});
  }
}

/** The access list in what `icacls /save` wrote: its second line. */
function accessList(saved: string): string {
  return saved.split(/\r?\n/)[1] ?? "";
}

/**
 * Whether the access list in what `icacls /save` wrote is protected from inheritance (`P`) and holds nothing but the
 * user's grant: full control, inherited by everything below. The whole list is matched as one text rather than split
 * into entries, which a conditional entry with parentheses of its own could mislead. An audit list (`S:`) after it
 * grants nothing.
 */
export function onlyUserGrant(saved: string, sid: string): boolean {
  const account = /^D:P[A-Z]*\(A;OICI;FA;;;([^;()]+)\)(?:S:.*)?$/.exec(accessList(saved))?.[1];
  return account !== undefined && sddlNames(sid).includes(account);
}

/** The well-known accounts that SDDL writes by a short name instead of their identifier. */
const sddlShortNames: Readonly<Record<string, string>> = {
  "S-1-5-18": "SY",
  "S-1-5-19": "LS",
  "S-1-5-20": "NS",
};

/**
 * The names under which SDDL can write the user: the identifier, and the short name of a well-known account. `LA` and
 * `LG` stand for the computer's Administrator and Guest, whose identifiers end in 500 and 501; they are accepted for
 * any such identifier, because the computer's cannot be told from a domain's here.
 */
function sddlNames(sid: string): string[] {
  const names = [sid];
  const shortName = sddlShortNames[sid];
  if (shortName !== undefined) names.push(shortName);
  if (/^S-1-5-21-\d+-\d+-\d+-500$/.test(sid)) names.push("LA");
  if (/^S-1-5-21-\d+-\d+-\d+-501$/.test(sid)) names.push("LG");
  return names;
}
