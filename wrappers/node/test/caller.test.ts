/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Callers without a supervisor, each a Node process of its own (`caller.ts`) with a real server: a caller ends as it
 * would without the wrapper and leaves its server running, and an interrupt from a terminal reaches the caller but
 * never the server, so that the caller's own handler can still use the server before it stops it.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { openInstallation } from "../src/installation.ts";
import { LineSplitter } from "../src/util.ts";
import {
  cleanUp,
  endLeftovers,
  installation,
  parentDirectory,
  postmasterFile,
  query,
  skip,
  test,
  within,
} from "./real-server.ts";

const windows = process.platform === "win32";
const script = join(import.meta.dirname, "caller.ts");

/** The exit code of a process that Ctrl+C ends on Windows because it has no handler for it: STATUS_CONTROL_C_EXIT. */
const controlCExit = 0xC0_00_01_3A;

type Mode = "exit" | "throw" | "wait" | "interrupt" | "input";

/** What a caller printed about its server. */
interface Printed {
  readonly directory: string;
  readonly environment: Record<string, string>;
}

interface Caller {
  readonly child: ChildProcess;
  /** What the caller printed about its server, which is in the case's parent directory. */
  readonly server: Promise<Printed>;
  /** Settles once the caller waits. */
  readonly ready: Promise<void>;
  /** How the caller ended, once its output has been read. */
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** The lines that it printed so far. */
  readonly lines: () => readonly string[];
  /** All that it wrote so far, for messages. */
  readonly output: () => string;
  /** Kills the caller, and the PowerShell that runs it, as far as they still run: the cleanup of every case. */
  readonly kill: () => void;
}

/**
 * Follows the output of a caller, which `child` runs itself or, through PowerShell, passes on after a line
 * `caller <pid>`. The caller's server must be in `parent`: the cleanup ends only what it finds there, so a server
 * elsewhere would pass the checks of a case and keep running.
 */
function follow(child: ChildProcess, parent: string): Caller {
  const lines: string[] = [];
  let output = "";
  let callerPid: number | undefined;
  const server = Promise.withResolvers<Printed>();
  const ready = Promise.withResolvers<void>();
  const stdout = new LineSplitter(line => {
    lines.push(line);
    output += `${line}\n`;
    if (line.startsWith("{")) {
      const printed = JSON.parse(line) as Printed;
      // The wrapper creates the instance directory in the real path of `parent`, which parentDirectory() returns.
      if (dirname(printed.directory) === parent) server.resolve(printed);
      else server.reject(new Error(`The server is in ${printed.directory}, not in ${parent}.`));
    }
    if (line === "ready") ready.resolve();
    const passedOn = /^caller (\d+)$/.exec(line)?.[1];
    if (passedOn !== undefined) callerPid = Number(passedOn);
  });
  child.stdout?.on("data", (chunk: Buffer) => stdout.write(chunk));
  child.stdout?.on("end", () => stdout.end());
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  // "close" comes after the output has been read, unlike "exit".
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => {
      const early = new Error(
        `The caller ended with ${String(code ?? signal)} before it waited:\n${output}`,
      );
      server.reject(early);
      ready.reject(early);
      resolve({ code, signal });
    });
  });
  // A start that never gets that far fails the case instead of hanging it, so that its finally still cleans up. 120 s
  // is above the wrapper's deadline for initdb, 60 s by default, so that the wrapper, not this, ends a hung initdb.
  const printed = within("the caller's server", server.promise, 120_000);
  const waiting = within("the caller's wait", ready.promise, 120_000);
  // A case that does not wait for one of them must not end with an unhandled rejection.
  printed.catch(() => {});
  waiting.catch(() => {});
  const kill = (): void => {
    // A caller outlives a killed PowerShell, and would go on to start a server that nobody stops. Its process ID is
    // safe to use while PowerShell runs, whose Process object holds the caller's handle. Node learns of PowerShell's
    // end a moment late, and a kill in that moment could reach a new process with the same ID. This is accepted: it
    // takes a failed case and Windows reusing the ID within that moment.
    if (callerPid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(callerPid, "SIGKILL");
      } catch {
        // It has ended.
      }
    }
    child.kill("SIGKILL");
  };
  return {
    child,
    server: printed,
    ready: waiting,
    exit,
    lines: () => lines,
    output: () => output,
    kill,
  };
}

/** Starts a caller. `detached`: in a process group of its own on Linux and macOS, without a console on Windows. */
function caller(mode: Mode, parent: string, options: { readonly detached?: boolean } = {}): Caller {
  return follow(spawn(process.execPath, [script, mode, parent, installation ?? ""], {
    stdio: "pipe",
    detached: options.detached === true,
  }), parent);
}

/**
 * The arguments of a PowerShell that runs `source`. Like every process that the test starts with `windowsHide` and
 * without inherited handles, it runs in a hidden console of its own. It shows no progress, which PowerShell would
 * write to stderr as CLIXML.
 */
function powershell(source: string): [string, string[]] {
  return [
    join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell",
      "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(`$ProgressPreference = "SilentlyContinue"\n${source}`, "utf16le").toString(
        "base64",
      ),
    ],
  ];
}

/**
 * Runs the caller of `PORTABLE_POSTGRES_TEST_CALLER` in its own console, prints its process ID as `caller <pid>`,
 * passes the caller's output on, sends Ctrl+C to the console once the caller waits, and exits with the caller's exit
 * code. Ctrl+C reaches every process in the console that does not ignore it: the caller, and the server as well if it
 * shared the console. Whether a process ignores Ctrl+C is inherited, and a runner may start the tests with it ignored,
 * so the script clears it before it starts the caller and sets it for itself only before it sends Ctrl+C. It also makes
 * its standard output, the test's pipe, non-inheritable, through every handle that PowerShell holds to it, which are
 * two: Process.Start passes every inheritable handle on to the caller, which makes only its own standard handles
 * non-inheritable, so the server that the caller starts would hold the pipe open while it runs, and with it the end
 * of the case.
 */
const consoleHost = String.raw`
Add-Type -Namespace PortablePostgres -Name Kernel -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroup);
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int stdHandle);
[DllImport("kernel32.dll")] public static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
[DllImport("kernelbase.dll")] public static extern bool CompareObjectHandles(IntPtr first, IntPtr second);
'@
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[void][PortablePostgres.Kernel]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
$output = [PortablePostgres.Kernel]::GetStdHandle(-11)
for ($handle = 4; $handle -lt 65536; $handle += 4) {
  if ([PortablePostgres.Kernel]::CompareObjectHandles([IntPtr]$handle, $output)) {
    # HANDLE_FLAG_INHERIT
    [void][PortablePostgres.Kernel]::SetHandleInformation([IntPtr]$handle, 1, 0)
  }
}
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:PORTABLE_POSTGRES_TEST_NODE
$start.Arguments = $env:PORTABLE_POSTGRES_TEST_CALLER
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
$caller = [System.Diagnostics.Process]::Start($start)
[Console]::Out.WriteLine('caller ' + $caller.Id)
while ($null -ne ($line = $caller.StandardOutput.ReadLine())) {
  [Console]::Out.WriteLine($line)
  if ($line -eq 'ready') {
    [void][PortablePostgres.Kernel]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
    if (-not [PortablePostgres.Kernel]::GenerateConsoleCtrlEvent(0, 0)) {
      [Console]::Error.WriteLine('Ctrl+C failed')
    }
  }
}
$caller.WaitForExit()
exit $caller.ExitCode
`;

/** Starts a caller in a console that the test creates for it, which gets Ctrl+C once the caller waits. */
function callerInConsole(mode: Mode, parent: string): Caller {
  const [program, args] = powershell(consoleHost);
  const callerArguments = [script, mode, parent, installation ?? ""].map(argument => {
    // Windows command-line quoting, enough for these paths: they contain no quote, and none ends with "\".
    assert.ok(!argument.includes('"') && !argument.endsWith("\\"), argument);
    return `"${argument}"`;
  });
  return follow(spawn(program, args, {
    stdio: "pipe",
    windowsHide: true,
    env: {
      ...process.env,
      PORTABLE_POSTGRES_TEST_NODE: process.execPath,
      PORTABLE_POSTGRES_TEST_CALLER: callerArguments.join(" "),
    },
  }), parent);
}

/**
 * Whether the console of a process has a window: "window 0" for a console without one, as a program gets that is
 * started with `windowsHide` and without inherited handles. A console program that a caller without a console starts
 * otherwise gets a new console with a visible window.
 */
async function consoleWindow(pid: number): Promise<string> {
  const [program, args] = powershell(String.raw`
Add-Type -Namespace PortablePostgres -Name Window -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint processId);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
'@
[void][PortablePostgres.Window]::FreeConsole()
if ([PortablePostgres.Window]::AttachConsole(${pid})) {
  'window ' + [PortablePostgres.Window]::GetConsoleWindow()
} else {
  'no console, error ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()
}
`);
  const { stdout } = await promisify(execFile)(program, args, {
    windowsHide: true,
    timeout: 60_000,
  });
  return stdout.trim();
}

/**
 * Asserts that the server that a caller left running still answers, then ends it and asserts that too: the cleanup
 * keeps quiet about a server that it cannot end, so that a failed case keeps its own error.
 */
async function keptRunning(printed: Printed, parent: string): Promise<void> {
  const handle = {
    installation: await openInstallation(installation ?? ""),
    clientEnvironment: () => printed.environment,
  };
  assert.equal(await query(handle, "SELECT 1;"), "1");
  assert.ok(await endLeftovers(parent), `The server in ${parent} did not end.`);
}

/** Asserts that the caller used the server after it waited, stopped it, and ended with code 0. */
async function usedAndStopped(run: Caller, parent: string): Promise<void> {
  assert.deepEqual(await within("the caller ended", run.exit, 120_000), { code: 0, signal: null },
    run.output());
  assert.deepEqual(run.lines().slice(run.lines().indexOf("ready") + 1), ["answered", "stopped"],
    run.output());
  assert.deepEqual(await readdir(parent), []);
}

test("keeps the exit code of a caller that exits, and its server keeps running", { skip },
  async () => {
    const parent = await parentDirectory();
    const run = caller("exit", parent);
    try {
      const printed = await run.server;
      assert.deepEqual(await within("the caller ended", run.exit, 60_000), {
        code: 3,
        signal: null,
      }, run.output());
      await keptRunning(printed, parent);
    } finally {
      run.kill();
      await cleanUp(parent);
    }
  });

test("ends a caller that throws with code 1, and its server keeps running", { skip }, async () => {
  const parent = await parentDirectory();
  const run = caller("throw", parent);
  try {
    const printed = await run.server;
    assert.deepEqual(await within("the caller ended", run.exit, 60_000), { code: 1, signal: null },
      run.output());
    assert.match(run.output(), /The caller failed\./);
    await keptRunning(printed, parent);
  } finally {
    run.kill();
    await cleanUp(parent);
  }
});

// On Windows, Node ends a process for each of these signals as for SIGKILL; a console's Ctrl+C is the interrupt there.
for (const signal of windows ? ["SIGKILL"] as const : ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
  test(`ends a caller on ${signal} as without the wrapper, and its server keeps running`, { skip },
    async () => {
      const parent = await parentDirectory();
      const run = caller("wait", parent);
      try {
        const printed = await run.server;
        await run.ready;
        run.child.kill(signal);
        assert.deepEqual(await within("the caller ended", run.exit, 60_000), { code: null, signal },
          run.output());
        await keptRunning(printed, parent);
      } finally {
        run.kill();
        await cleanUp(parent);
      }
    });
}

test(
  "ends a caller on a console's Ctrl+C as without the wrapper, and its server keeps running",
  { skip: skip || (!windows && "Windows only") },
  async () => {
    const parent = await parentDirectory();
    const run = callerInConsole("wait", parent);
    try {
      const printed = await run.server;
      // PowerShell exits with the caller's exit code.
      assert.deepEqual(await within("the caller ended", run.exit, 60_000), {
        code: controlCExit,
        signal: null,
      }, run.output());
      await keptRunning(printed, parent);
    } finally {
      run.kill();
      await cleanUp(parent);
    }
  },
);

test(
  "passes an interrupt of the caller's process group to the caller only, whose handler uses the server and stops it",
  { skip: skip || (windows && "process groups get POSIX signals on Linux and macOS only") },
  async () => {
    const parent = await parentDirectory();
    // A process group of its own, as a shell gives each command that it runs in a terminal.
    const run = caller("interrupt", parent, { detached: true });
    try {
      await run.server;
      await run.ready;
      const pid = run.child.pid;
      assert.ok(pid !== undefined);
      // Until Node has seen the caller end, its ID, and with it the group's, stays reserved.
      assert.ok(run.child.exitCode === null && run.child.signalCode === null, run.output());
      process.kill(-pid, "SIGINT");
      await usedAndStopped(run, parent);
    } finally {
      run.kill();
      await cleanUp(parent);
    }
  },
);

test(
  "passes a console's Ctrl+C to the caller only, whose handler uses the server and stops it",
  { skip: skip || (!windows && "Windows only") },
  async () => {
    const parent = await parentDirectory();
    const run = callerInConsole("interrupt", parent);
    try {
      await run.server;
      await usedAndStopped(run, parent);
    } finally {
      run.kill();
      await cleanUp(parent);
    }
  },
);

test(
  "starts and stops a server for a caller without a console, and gives the server no console window",
  { skip: skip || (!windows && "Windows only") },
  async () => {
    const parent = await parentDirectory();
    const run = caller("input", parent, { detached: true });
    try {
      const printed = await run.server;
      await run.ready;
      const file = await postmasterFile(join(printed.directory, "data"));
      assert.ok(file !== "missing" && file.pid !== undefined);
      assert.equal(await consoleWindow(file.pid), "window 0");
      run.child.stdin?.end();
      await usedAndStopped(run, parent);
    } finally {
      run.kill();
      await cleanUp(parent);
    }
  },
);
