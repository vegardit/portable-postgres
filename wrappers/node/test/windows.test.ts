/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The Windows rules, on Windows only: the ANSI code page and cmd.exe's % in paths, the access list of the instance
 * directory, and the cmd.exe that PostgreSQL's programs run.
 */
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { childEnvironment, run } from "../src/child.ts";
import { createInstanceDirectory, deleteInstanceDirectory } from "../src/instance-directory.ts";
import {
  fromAnsiBytes,
  onlyUserGrant,
  parseAnsiCodePage,
  restrictToCurrentUser,
  sameWindowsPath,
  unchangedInCodePage,
  windowsPathProblem,
} from "../src/windows.ts";
import { holdDirectory } from "./directory-holder.ts";
import { test } from "./windows-only.ts";

test("reads the ANSI code page from the registry's answer", () => {
  const answer = "\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage\r\n"
    + "    ACP    REG_SZ    1252\r\n\r\n";
  assert.equal(parseAnsiCodePage(answer), 1252);
  assert.equal(
    parseAnsiCodePage("ERROR: The system was unable to find the specified registry key."),
    undefined,
  );
});

test("accepts a text only when each of its characters reaches PostgreSQL unchanged in the code page", () => {
  assert.ok(unchangedInCodePage("C:\\Users\\Zoë Müller\\data", 1252));
  // Windows would turn ā into a, and 日 into ?, so the server would open another path.
  assert.ok(!unchangedInCodePage("C:\\Users\\ā", 1252));
  assert.ok(!unchangedInCodePage("C:\\日本", 1252));
  // Double-byte code pages represent their own script, including half-width katakana in a single byte.
  assert.ok(unchangedInCodePage("C:\\日本\\ｶﾀｶﾅ", 932));
  assert.ok(!unchangedInCodePage("C:\\Zoë", 932));
  assert.ok(unchangedInCodePage("C:\\Дом", 1251));
  // The UTF-8 code page represents everything; an unknown one only ASCII.
  assert.ok(unchangedInCodePage("C:\\日本 ā \u{1F600}", 65_001));
  assert.ok(unchangedInCodePage("C:\\plain ascii", 0));
  assert.ok(!unchangedInCodePage("C:\\é", 0));
  // PostgreSQL turns the byte 0x5C of ソ (83 5C) and 乗 (81 5C) into `/`; ア (83 41) has none.
  assert.ok(!unchangedInCodePage("C:\\ソ", 932));
  assert.ok(unchangedInCodePage("C:\\ア", 932));
  assert.ok(!unchangedInCodePage("C:\\乗", 936));
});

test("reads the data directory that the server reports in the bytes of the ANSI code page", () => {
  assert.equal(fromAnsiBytes(Uint8Array.of(0x43, 0x3A, 0x2F, 0xE9), 1252), "C:/é");
  assert.equal(fromAnsiBytes(Uint8Array.of(0x93, 0xFA), 932), "日");
  assert.equal(fromAnsiBytes(Uint8Array.of(0xC3, 0xA9), 65_001), "é");
  assert.equal(fromAnsiBytes(Uint8Array.of(0x43, 0x3A), undefined), "C:");
});

test("compares Windows paths without letter case and separators, but character by character", () => {
  assert.ok(sameWindowsPath("c:/Users/Zoë/data", "C:\\users\\ZOË\\data"));
  // In code page 932, ア (83 41) and ヂ (83 61) differ only in a byte that is an ASCII letter on its own.
  assert.ok(
    !sameWindowsPath(fromAnsiBytes(Uint8Array.of(0x83, 0x41), 932),
      fromAnsiBytes(Uint8Array.of(0x83, 0x61), 932)),
  );
  assert.ok(!sameWindowsPath("C:/data", "C:/data2"));
});

test("explains why a path cannot reach PostgreSQL unchanged", () => {
  assert.equal(windowsPathProblem("C:\\Program Files\\Zoë", 1252), undefined);
  assert.match(windowsPathProblem("C:\\100%\\data", 1252) ?? "",
    /contains %, which cmd\.exe expands/);
  assert.match(windowsPathProblem("C:\\a!b\\data", 1252) ?? "",
    /contains !, which cmd\.exe expands/);
  assert.match(windowsPathProblem("C:\\ā", 1252) ?? "",
    /do not reach PostgreSQL unchanged in the system's ANSI code page 1252/);
  assert.match(windowsPathProblem("C:\\é", undefined) ?? "", /ANSI code page could not be read/);
});

test("accepts only a protected access list with nothing but the user's grant, by identifier or short name", () => {
  const user = "S-1-5-21-1-2-3-1001";
  const saved = (list: string): string => `instance\r\n${list}\r\n`;
  const grant = `(A;OICI;FA;;;${user})`;
  assert.ok(onlyUserGrant(saved(`D:PAI${grant}`), user));
  assert.ok(onlyUserGrant(saved(`D:PAI${grant}S:(AU;FA;FA;;;WD)`), user),
    "an audit list grants nothing");
  assert.ok(onlyUserGrant(saved("D:PAI(A;OICI;FA;;;SY)"), "S-1-5-18"), "SYSTEM");
  assert.ok(onlyUserGrant(saved("D:PAI(A;OICI;FA;;;LA)"), "S-1-5-21-1-2-3-500"),
    "the built-in Administrator");
  const refused: Readonly<Record<string, string>> = {
    "another entry": `D:PAI${grant}(A;;FA;;;BA)`,
    "the grant not inherited": `D:PAI(A;;FA;;;${user})`,
    "less than full control": `D:PAI(A;OICI;0x1200a9;;;${user})`,
    "a deny": `D:PAI(D;OICI;FA;;;${user})`,
    // An unbalanced ( inside a quoted text would hide this entry from a parser that counts parentheses.
    "a conditional entry with a ( in a text": `D:PAI${grant}(XA;;FA;;;WD;(@User.Title == "a(b"))`,
    "a single grant to another account": "D:PAI(A;OICI;FA;;;AU)",
    "LA for a user who is not the Administrator": "D:PAI(A;OICI;FA;;;LA)",
    "an unprotected list": `D:AI${grant}`,
    "nothing read": "",
  };
  for (const [name, list] of Object.entries(refused))
    assert.ok(!onlyUserGrant(saved(list), user), name);
});

test(
  "gives PostgreSQL's programs the system's cmd.exe, also when the caller's environment names none",
  () => {
    const comspec = process.env["COMSPEC"];
    delete process.env["COMSPEC"];
    try {
      const systemRoot = process.env["SYSTEMROOT"] ?? "C:\\Windows";
      assert.equal(childEnvironment("bin", "openssl.cnf")["COMSPEC"],
        join(systemRoot, "System32", "cmd.exe"));
    } finally {
      if (comspec !== undefined) process.env["COMSPEC"] = comspec;
    }
  },
);

/** Runs a program of the Windows system directory and returns its standard output; fails when it fails. */
async function system(program: string, args: readonly string[]): Promise<string> {
  const systemRoot = process.env["SYSTEMROOT"] ?? "C:\\Windows";
  const result = await run(join(systemRoot, "System32", program), args, {
    environment: { SYSTEMROOT: systemRoot },
    timeout: 30_000,
  });
  assert.equal(result.code, 0, result.output);
  return result.stdout;
}

/**
 * A path's access list as SDDL, which names accounts by security identifier in every language; `icacls /save` writes it
 * to `file`.
 */
async function sddl(path: string, file: string): Promise<string> {
  await system("icacls.exe", [path, "/save", file]);
  return (await readFile(file)).toString("utf16le").split("\r\n")[1] ?? "";
}

/**
 * Adds entries, written in SDDL, to a directory's access list, also those that icacls cannot name, and returns the new
 * list. Through .NET, not `Get-Acl` and `Set-Acl`: PowerShell finds a command by searching its modules, which took up
 * to a minute on GitHub's runners, and this way only the access list is written. The time limit leaves room for a slow
 * start of PowerShell there.
 */
async function addAccessEntries(directory: string, entries: string): Promise<string> {
  const systemRoot = process.env["SYSTEMROOT"] ?? "C:\\Windows";
  const result = await run(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; "
      + "$acl = [System.IO.Directory]::GetAccessControl($env:ACL_DIRECTORY, 'Access'); "
      + "$acl.SetSecurityDescriptorSddlForm($acl.GetSecurityDescriptorSddlForm('Access') + $env:ACL_ENTRIES, 'Access'); "
      + "[System.IO.Directory]::SetAccessControl($env:ACL_DIRECTORY, $acl); "
      + "[System.IO.Directory]::GetAccessControl($env:ACL_DIRECTORY, 'Access').GetSecurityDescriptorSddlForm('Access')",
    ],
    {
      environment: { SYSTEMROOT: systemRoot, ACL_DIRECTORY: directory, ACL_ENTRIES: entries },
      timeout: 180_000,
    },
  );
  assert.equal(result.code, 0, result.output);
  return result.stdout;
}

test(
  "leaves only the current user's entry in the access list, also when the new directory gets others or a deny",
  async () => {
    const sid = /"(S-1-[\d-]+)"/.exec(await system("whoami.exe", ["/user", "/fo", "csv", "/nh"]))
      ?.[1];
    assert.ok(sid !== undefined);
    const parent = await mkdtemp(join(tmpdir(), "portable-postgres-acl-"));
    try {
      // Without inheritable entries in the parent, Windows gives a new directory the creator's default access list
      // (the user, SYSTEM, Administrators); another account's entry stands for what a parent can pass on besides. The
      // new parent can hold copies of its own parent's entries that do not count as inherited, as on GitHub's runners,
      // which /inheritance:r would keep; /reset first turns them into inherited ones.
      await system("icacls.exe", [parent, "/reset"]);
      await system("icacls.exe", [parent, "/inheritance:r", "/grant:r", `*${sid}:F`]);
      const parentList = await sddl(parent, join(parent, "parent-acl.txt"));
      assert.match(parentList, /^D:P[A-Z]*\(A;;FA;;;[^;()]+\)(?:S:.*)?$/,
        "the parent passes nothing on");
      const directory = join(parent, "instance");
      await mkdir(directory);
      // Two entries that are hard to remove one by one: one for an identifier without an account, which icacls cannot
      // name, and a conditional one with a ( in its quoted text, which misleads a parser that counts parentheses.
      const orphan = "S-1-5-21-1111111111-2222222222-3333333333-1001";
      const added = await addAccessEntries(directory,
        `(A;OICI;FA;;;${orphan})(XA;OICI;FA;;;WD;(@User.Project == "a(b"))`);
      assert.ok(added.includes(orphan) && added.includes(`"a(b"`), added);
      await system("icacls.exe", [directory, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"]);
      // A deny of adding files for the user, which the restriction removes, must not stop it from reading the list.
      await system("icacls.exe", [directory, "/deny", `*${sid}:(WD)`]);
      await restrictToCurrentUser(directory);
      const list = await sddl(directory, join(parent, "acl.txt"));
      // An audit list (S:) after the access list grants nothing; on GitHub's runners, which run as administrator, the
      // list once ended in S:PAINO_ACCESS_CONTROL.
      const match = /^D:P[A-Z]*\(A;OICI;FA;;;([^;()]+)\)(?:S:.*)?$/.exec(list);
      assert.ok(match !== null, list);
      // SDDL writes some accounts by a short name: SYSTEM, LocalService and NetworkService, and the built-in
      // Administrator and Guest, whose identifiers end in 500 and 501. A short name passes only for the user's own.
      const shortNames: Readonly<Record<string, string>> = {
        "S-1-5-18": "SY",
        "S-1-5-19": "LS",
        "S-1-5-20": "NS",
      };
      const names = [sid];
      const shortName = shortNames[sid];
      if (shortName !== undefined) names.push(shortName);
      if (sid.endsWith("-500")) names.push("LA");
      if (sid.endsWith("-501")) names.push("LG");
      assert.ok(names.includes(match[1] ?? ""), list);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test(
  "refuses a directory that already holds an entry, whose own access list the restriction cannot vouch for",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "portable-postgres-acl-"));
    try {
      const directory = join(parent, "instance");
      await mkdir(directory);
      // What an account with rights in the parent could create before the restriction, to read what is written to it.
      await writeFile(join(directory, "pgpass"), "");
      await assert.rejects(restrictToCurrentUser(directory), /already holds pgpass/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test("waits only once for a program that holds something deep in the data, and keeps what appears meanwhile", async () => {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-directory-"));
  const directory = await createInstanceDirectory(parent);
  // As deep as a table's file.
  const held = join(directory.data, "base", "5", "held");
  await mkdir(held, { recursive: true });
  let holder = await holdDirectory(held);
  try {
    const start = performance.now();
    await assert.rejects(deleteInstanceDirectory(directory, 500), { code: "EBUSY" });
    const seconds = (performance.now() - start) / 1000;
    // Waiting at every level of the tree would multiply the half second.
    assert.ok(seconds < 10, `It took ${seconds.toFixed(1)} s.`);
    await holder.release();
    // A program that is done after a moment, such as a virus scanner, does not keep the data. What appears meanwhile is
    // not known to be the handle's, and stays.
    const unknown = join(directory.path, "unknown");
    // The deletion goes through the entries in the order of their names, so it has listed them once "a" is gone.
    const first = join(directory.path, "a");
    await writeFile(first, "");
    holder = await holdDirectory(held);
    const rejected = assert.rejects(deleteInstanceDirectory(directory, 3000), {
      code: "ENOTEMPTY",
    });
    for (let waited = 0; await access(first).then(() => true, () => false); waited += 50) {
      assert.ok(waited < 10_000, "The deletion did not begin.");
      await delay(50);
    }
    await writeFile(unknown, "");
    await holder.release();
    await rejected;
    assert.deepEqual(await readdir(directory.path), ["unknown"]);
    await rm(unknown);
    await deleteInstanceDirectory(directory);
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await holder.release();
    await rm(parent, { recursive: true, force: true });
  }
});
