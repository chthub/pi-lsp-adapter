import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DidOpenTextDocumentNotification,
  HoverRequest,
  InitializeRequest,
  PublishDiagnosticsNotification,
} from "vscode-languageserver-protocol";
import type { Disposable } from "vscode-jsonrpc";
import { LspRuntimeManager } from "../../src/lsp/runtimeManager.js";
import type { LspConnection, LspServerProcess } from "../../src/lsp/client.js";
import { LspProcessRegistry, type ProcessProbe } from "../../src/lsp/processRegistry.js";
import type { LspInstallManager } from "../../src/install/manager.js";
import type { LoadLspConfigResult } from "../../src/config/loadConfig.js";
import type { ServerDefinition } from "../../src/registry/schema.js";

let tempDir: string;
let projectDir: string;
let registryPath: string;
let nextPid: number;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-lsp-runtime-"));
  projectDir = join(tempDir, "project");
  registryPath = join(tempDir, "lsp.pid.json");
  nextPid = 5000;
  await mkdir(join(projectDir, "src"), { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("LspRuntimeManager", () => {
  it("starts the configured server for a file, syncs it, records diagnostics, and registers the pid", async () => {
    await writeFile(join(projectDir, "package.json"), "{}\n", "utf8");
    await writeFile(join(projectDir, "src", "index.ts"), "const value: string = 1;\n", "utf8");
    const connections: FakeConnection[] = [];
    const runtime = runtimeManager({
      connectionFactory: (process) => {
        const connection = new FakeConnection(process.pid!);
        connections.push(connection);
        return connection;
      },
    });

    const result = await runtime.diagnostics("src/index.ts");

    expect(result.serverId).toBe("vtsls");
    expect(result.rootDir).toBe(projectDir);
    expect(result.diagnostics[0]?.message).toBe("Type mismatch");
    expect(
      connections[0]?.notifications.find((entry) => entry.method === DidOpenTextDocumentNotification.method),
    ).toMatchObject({
      method: DidOpenTextDocumentNotification.method,
      params: { textDocument: { languageId: "typescript" } },
    });
    await expect(runtime.registry.list()).resolves.toEqual([
      expect.objectContaining({ serverId: "vtsls", rootDir: projectDir, pid: 5000, ownerPid: process.pid }),
    ]);
  });

  it("falls back to cwd as root when no root marker is found", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const runtime = runtimeManager();

    const result = await runtime.hover("src/index.ts", 0, 0);

    expect(result.rootDir).toBe(projectDir);
    expect(result.result?.contents).toMatchObject({ value: "hover text" });
  });

  it("rejects out-of-range positions before sending noisy LSP requests", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const runtime = runtimeManager();

    await expect(runtime.hover("src/index.ts", 99, 0)).rejects.toThrow(
      "line 100 was requested, but the file has 2 line(s)",
    );
    await expect(runtime.hover("src/index.ts", 0, 99)).rejects.toThrow("column 100 was requested on line 1");
    await expect(runtime.registry.list()).resolves.toEqual([]);
  });

  it("returns typed source context and never spawns for invalid coordinates", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "first()\nsecond()\nfit()\nfourth()\nfifth()", "utf8");
    const spawner = vi.fn(() => new FakeProcess(nextPid++));
    const runtime = runtimeManager({ spawner });
    for (const [line, character] of [
      [2, 99],
      [99, 0],
      [-1, 0],
      [0.5, 0],
      [0, -1],
    ]) {
      await expect(runtime.hover("src/index.ts", line!, character!)).rejects.toMatchObject({
        code: "invalid-position",
        payload: { fileLineCount: 5, requestedPosition: { line: line! + 1, column: character! + 1 } },
      });
    }
    expect(spawner).not.toHaveBeenCalled();
  });

  it("classifies missing files before spawning", async () => {
    const runtime = runtimeManager();
    await expect(runtime.hover("src/missing.ts", 0, 0)).rejects.toMatchObject({ code: "file-not-found" });
    expect(runtime.activeClients()).toEqual([]);
  });

  it("resolves symbols in the synchronized snapshot for all position tools", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "\t😀 中文 fit(data)", "utf8");
    const connections: FakeConnection[] = [];
    const runtime = runtimeManager({
      connectionFactory: (process) => {
        const connection = new FakeConnection(process.pid!);
        connections.push(connection);
        return connection;
      },
    });
    for (const method of ["hover", "definition", "references"] as const) {
      const result = await runtime[method]("src/index.ts", 0, "fit");
      expect(result.resolvedPosition).toEqual({ line: 1, column: 8 });
      expect(result.selector).toEqual({ symbol: "fit" });
      expect(connections[0]?.requests.at(-1)?.params).toMatchObject({ position: { line: 0, character: 7 } });
    }
    expect(connections[0]?.notifications.find((n) => n.method === "textDocument/didOpen")?.params).toMatchObject({
      textDocument: { text: "\t😀 中文 fit(data)" },
    });
  });

  it("does not spawn for missing, ambiguous or invalid symbol selectors", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "fit(); // fit()", "utf8");
    const spawner = vi.fn(() => new FakeProcess(nextPid++));
    const runtime = runtimeManager({ spawner });
    await expect(runtime.hover("src/index.ts", 0, "fit")).rejects.toMatchObject({ code: "ambiguous-symbol" });
    await expect(runtime.hover("src/index.ts", 0, "missing")).rejects.toMatchObject({ code: "symbol-not-found" });
    await expect(runtime.hover("src/index.ts", 0, "")).rejects.toMatchObject({ code: "invalid-selector" });
    await expect(runtime.hover("src/index.ts", 99, "fit")).rejects.toMatchObject({
      code: "invalid-position",
      payload: { requestedPosition: { line: 100, symbol: "fit" } },
    });
    expect(spawner).not.toHaveBeenCalled();
    const explicit = await runtime.hover("src/index.ts", 0, 10);
    expect(explicit.resolvedPosition).toEqual({ line: 1, column: 11 });
  });

  it("accepts files in sibling git worktrees at the same subdirectory, and nothing else", async () => {
    const repo = join(tempDir, "repo");
    const worktree = join(tempDir, "repo-wt");
    await mkdir(join(repo, "pkg", "src"), { recursive: true });
    await mkdir(join(repo, "other"), { recursive: true });
    await writeFile(join(repo, "pkg", "package.json"), "{}\n");
    await writeFile(join(repo, "pkg", "src", "index.ts"), "export const a = 1;\n");
    await writeFile(join(repo, "other", "index.ts"), "export const b = 1;\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        stdio: "ignore",
      });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("worktree", "add", "-q", worktree);
    await writeFile(join(tempDir, "unrelated.ts"), "export const c = 1;\n");

    const runtime = runtimeManager({ cwd: join(repo, "pkg") });
    const result = await runtime.diagnostics(join(worktree, "pkg", "src", "index.ts"));
    expect(result).toMatchObject({ rootDir: join(worktree, "pkg"), diskCheck: "matched" });
    await expect(runtime.hover(join(worktree, "other", "index.ts"), 0, 0)).rejects.toMatchObject({
      code: "outside-workspace",
    });
    await expect(runtime.hover(join(tempDir, "unrelated.ts"), 0, 0)).rejects.toMatchObject({
      code: "outside-workspace",
    });
    await runtime.shutdown();
  });

  it("allows explicitly configured roots without expanding scope to their parent or symlink targets", async () => {
    const references = join(tempDir, "references");
    const source = join(references, "index.ts");
    const outside = join(tempDir, "outside.ts");
    const escape = join(references, "escape.ts");
    await mkdir(references);
    await writeFile(source, "export const value = 1;");
    await writeFile(outside, "export const other = 2;");
    await writeFile(join(tempDir, "package.json"), "{}");
    await symlink(outside, escape);

    const runtime = runtimeManager({ additionalWorkspaceRoots: [references] });
    expect(await runtime.hover(source, 0, "value")).toMatchObject({ rootDir: references });
    for (const path of [outside, escape]) {
      await expect(runtime.hover(path, 0, 0)).rejects.toMatchObject({ code: "outside-workspace" });
    }
    await runtime.shutdown();
  });

  it("refuses symlink escapes without disclosing outside source", async () => {
    const outside = join(tempDir, "secret.ts");
    await writeFile(outside, "OUTSIDE_SECRET");
    await symlink(outside, join(projectDir, "src", "link.ts"));
    const runtime = runtimeManager();
    await expect(runtime.hover("src/link.ts", 99, 0)).rejects.toMatchObject({
      code: "outside-workspace",
      payload: undefined,
    });
    expect(runtime.activeClients()).toEqual([]);
  });

  it("serializes positional snapshots against sibling read warmup", async () => {
    const path = join(projectDir, "src", "index.ts");
    await writeFile(path, "fit()");
    let finishRequest!: () => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    const connection = new FakeConnection(5000);
    const send = connection.sendRequest.bind(connection);
    vi.spyOn(connection, "sendRequest").mockImplementation(async <R>(method: string, params?: unknown): Promise<R> => {
      if (method !== HoverRequest.method) return send<R>(method, params);
      requestStarted();
      await new Promise<void>((resolve) => {
        finishRequest = resolve;
      });
      return null as R;
    });
    const runtime = runtimeManager({ connectionFactory: () => connection });
    const query = runtime.hover("src/index.ts", 0, "fit");
    await started;
    await writeFile(path, "other(); fit()");
    const warmup = runtime.warmupFile("src/index.ts");
    expect(connection.notifications.filter((n) => n.method === "textDocument/didChange")).toHaveLength(0);
    finishRequest();
    expect((await query).resolvedPosition).toEqual({ line: 1, column: 1 });
    await warmup;
    expect(connection.notifications.filter((n) => n.method === "textDocument/didChange")).toHaveLength(1);
  });

  it("cleans up a startup overlapping session shutdown", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "fit()");
    let finishStart!: () => void;
    let startEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      startEntered = resolve;
    });
    const connection = new FakeConnection(5000);
    const send = connection.sendRequest.bind(connection);
    vi.spyOn(connection, "sendRequest").mockImplementation(async <R>(method: string, params?: unknown): Promise<R> => {
      if (method === InitializeRequest.method) {
        startEntered();
        await new Promise<void>((resolve) => {
          finishStart = resolve;
        });
      }
      return send<R>(method, params);
    });
    const runtime = runtimeManager({ connectionFactory: () => connection });
    const query = runtime.diagnostics("src/index.ts");
    const assertion = expect(query).rejects.toMatchObject({ code: "shutdown" });
    await entered;
    const shutdown = runtime.shutdown();
    finishStart();
    await assertion;
    await shutdown;
    expect(runtime.activeClients()).toEqual([]);
    await expect(runtime.registry.list()).resolves.toEqual([]);
    await expect(runtime.diagnostics("src/index.ts")).rejects.toMatchObject({ code: "shutdown" });
  });

  it("reports missing installed metadata without spawning", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const runtime = runtimeManager({ installed: false });

    const results = await runtime.startServer("vtsls");

    expect(results[0]).toMatchObject({ status: "missing" });
    await expect(runtime.registry.list()).resolves.toEqual([]);
  });

  it("does not trigger prompt installs from file-based runtime calls", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const runtime = runtimeManager({ installMode: "prompt" });

    await expect(runtime.diagnostics("src/index.ts")).rejects.toThrow("Run /lsp install vtsls");
    await expect(runtime.registry.list()).resolves.toEqual([]);
  });

  it("does not install missing servers while warming a read file", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const installManager = { ensureInstalled: vi.fn() } as unknown as LspInstallManager;
    const runtime = runtimeManager({ installMode: "auto", installManager });

    await expect(runtime.warmupFile("src/index.ts")).resolves.toBe(false);

    expect(installManager.ensureInstalled).not.toHaveBeenCalled();
    await expect(runtime.registry.list()).resolves.toEqual([]);
  });

  it("warms an installed server for a read file and syncs the document", async () => {
    await writeFile(join(projectDir, "package.json"), "{}\n", "utf8");
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    await writeFile(
      join(tempDir, "lsp.lock.json"),
      JSON.stringify(
        {
          servers: {
            vtsls: {
              installer: "system",
              resolvedCommand: ["fake-ls", "--stdio"],
              installedAt: "2026-05-28T00:00:00.000Z",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const connections: FakeConnection[] = [];
    const runtime = runtimeManager({
      connectionFactory: (process) => {
        const connection = new FakeConnection(process.pid!);
        connections.push(connection);
        return connection;
      },
      installManager: { ensureInstalled: vi.fn() } as unknown as LspInstallManager,
    });

    await expect(runtime.warmupFile("src/index.ts")).resolves.toBe(true);

    expect(runtime.activeClients()).toEqual([{ id: `vtsls:${projectDir}`, serverId: "vtsls", rootDir: projectDir }]);
    expect(connections[0]?.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: DidOpenTextDocumentNotification.method,
          params: expect.objectContaining({ textDocument: expect.objectContaining({ languageId: "typescript" }) }),
        }),
      ]),
    );
    await expect(runtime.registry.list()).resolves.toEqual([expect.objectContaining({ serverId: "vtsls" })]);
  });

  it("refuses to start workspaces for files outside cwd", async () => {
    const outsideFile = join(tempDir, "outside.ts");
    await writeFile(outsideFile, "export const outside = 1;\n", "utf8");
    const runtime = runtimeManager();

    await expect(runtime.diagnostics(outsideFile)).rejects.toThrow("outside workspace");
    await expect(runtime.registry.list()).resolves.toEqual([]);
  });

  it("queries only active clients for workspace symbols when no server id is provided", async () => {
    const connections: FakeConnection[] = [];
    const runtime = runtimeManager({
      connectionFactory: (process) => {
        const connection = new FakeConnection(process.pid!);
        connections.push(connection);
        return connection;
      },
    });

    await expect(runtime.workspaceSymbols("value")).resolves.toEqual([]);

    expect(connections).toEqual([]);
  });

  it("reports unsupported server capabilities before sending a request", async () => {
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    const runtime = runtimeManager({ connectionFactory: (process) => new FakeConnection(process.pid!, {}) });

    await expect(runtime.hover("src/index.ts", 0, 0)).rejects.toThrow("does not support LSP hover");
  });

  it("does not replace a client when the old process refuses to exit during restart", async () => {
    await writeFile(join(projectDir, "package.json"), "{}\n", "utf8");
    await writeFile(join(projectDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    let spawns = 0;
    const runtime = runtimeManager({
      spawner: () => {
        spawns += 1;
        return new NonExitingFakeProcess(nextPid++);
      },
    });

    await runtime.diagnostics("src/index.ts");
    const result = await runtime.restartServer("vtsls");

    expect(result[0]).toMatchObject({ status: "error" });
    expect(spawns).toBe(1);
    await expect(runtime.registry.list()).resolves.toEqual([expect.objectContaining({ serverId: "vtsls", pid: 5000 })]);
  });
});

function runtimeManager(
  options: {
    installed?: boolean;
    installMode?: LoadLspConfigResult["installMode"];
    additionalWorkspaceRoots?: string[];
    spawner?: () => LspServerProcess;
    connectionFactory?: (process: LspServerProcess) => LspConnection;
    installManager?: LspInstallManager;
    cwd?: string;
  } = {},
): LspRuntimeManager & {
  registry: LspProcessRegistry;
} {
  const registry = new LspProcessRegistry({
    path: registryPath,
    ownerId: "owner-test",
    probe: fakeProbe(),
    terminateGraceMs: 0,
  });
  const runtime = new LspRuntimeManager({
    cwd: options.cwd ?? projectDir,
    ownerId: "owner-test",
    config: { ...config(options.installMode ?? "auto"), additionalWorkspaceRoots: options.additionalWorkspaceRoots },
    installManager: options.installManager ?? fakeInstallManager(options.installed ?? true),
    processRegistry: registry,
    lockfileOptions: { lockfilePath: join(tempDir, "lsp.lock.json") },
    spawner: options.spawner ?? (() => new FakeProcess(nextPid++)),
    connectionFactory: options.connectionFactory ?? ((process) => new FakeConnection(process.pid!)),
    diagnosticsWaitMs: 0,
    requestTimeoutMs: 500,
    shutdownGraceMs: 0,
  }) as LspRuntimeManager & { registry: LspProcessRegistry };
  runtime.registry = registry;
  return runtime;
}

function config(installMode: LoadLspConfigResult["installMode"]): LoadLspConfigResult {
  return {
    catalog: { servers: { vtsls: serverDefinition() } },
    warnings: [],
    installMode,
    warmup: true,
  };
}

function serverDefinition(): ServerDefinition {
  return {
    id: "vtsls",
    displayName: "JavaScript/TypeScript Language Server (VTSLS)",
    filetypes: ["typescript"],
    rootMarkers: ["package.json"],
    install: { type: "system", command: ["fake-ls"] },
    command: ["fake-ls", "--stdio"],
    env: {},
    settings: {},
    initializationOptions: {},
    lazy: true,
  };
}

function fakeInstallManager(installed: boolean): LspInstallManager {
  return {
    ensureInstalled: async (serverId: string) =>
      installed
        ? {
            status: "installed",
            serverId,
            installedNow: false,
            metadata: {
              installer: "system",
              resolvedCommand: ["fake-ls", "--stdio"],
              installedAt: "2026-05-28T00:00:00.000Z",
            },
          }
        : {
            status: "missing",
            serverId,
            installCommand: `/lsp install ${serverId}`,
            message: `${serverId} is not installed.`,
          },
  } as LspInstallManager;
}

function fakeProbe(): ProcessProbe {
  return {
    isRunning: () => true,
    commandMatches: () => true,
    terminate: () => undefined,
  };
}

class FakeProcess extends EventEmitter implements LspServerProcess {
  constructor(readonly pid: number) {
    super();
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.emit("exit", null, signal ?? null);
    return true;
  }
}

class NonExitingFakeProcess extends EventEmitter implements LspServerProcess {
  constructor(readonly pid: number) {
    super();
  }

  kill(): boolean {
    return true;
  }
}

class FakeConnection implements LspConnection {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  private readonly notificationHandlers = new Map<string, (params: unknown) => void>();

  constructor(
    private readonly pid: number,
    private readonly capabilities: Record<string, unknown> = {
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
    },
  ) {}

  listen(): void {}

  async sendRequest<R>(method: string, params?: unknown): Promise<R> {
    this.requests.push({ method, params });
    if (method === InitializeRequest.method) {
      return { capabilities: this.capabilities } as R;
    }
    if (method === HoverRequest.method) {
      return { contents: { kind: "markdown", value: "hover text" } } as R;
    }
    return null as R;
  }

  async sendNotification(method: string, params?: unknown): Promise<void> {
    this.notifications.push({ method, params });
    if (method === DidOpenTextDocumentNotification.method && isDidOpenParams(params)) {
      this.notificationHandlers.get(PublishDiagnosticsNotification.method)?.({
        uri: params.textDocument.uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
            severity: 1,
            message: "Type mismatch",
            source: `fake-${this.pid}`,
          },
        ],
      });
    }
  }

  onNotification(method: string, handler: (params: unknown) => void): Disposable {
    this.notificationHandlers.set(method, handler);
    return { dispose: () => this.notificationHandlers.delete(method) };
  }

  onRequest(): Disposable {
    return { dispose: () => undefined };
  }

  dispose(): void {}
  end(): void {}
}

function isDidOpenParams(value: unknown): value is { textDocument: { uri: string } } {
  return (
    typeof value === "object" &&
    value !== null &&
    "textDocument" in value &&
    typeof value.textDocument === "object" &&
    value.textDocument !== null &&
    "uri" in value.textDocument &&
    typeof value.textDocument.uri === "string"
  );
}
