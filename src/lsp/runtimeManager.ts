import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { LspError, fileReadError } from "./errors.js";
import { sourceContext, splitLines } from "./sourceContext.js";
import { resolveSymbol } from "./positionSelector.js";
import { isAbsolute, join, relative, resolve } from "node:path";

import type {
  Definition,
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  SymbolInformation,
  WorkspaceSymbol,
} from "vscode-languageserver-protocol";
import { detectFiletype } from "../detect/filetypes.js";
import { detectRoot } from "../detect/root.js";
import type { LoadLspConfigResult } from "../config/loadConfig.js";
import type { LspInstallManager } from "../install/manager.js";
import { readLockfile, type LockfileOptions } from "../install/lockfile.js";
import type { InstalledServerMetadata, ServerDefinition } from "../registry/schema.js";
import { resolveServerConfig } from "../resolve/resolveServer.js";
import type { LspProcessRegistry } from "./processRegistry.js";
import {
  LspClient,
  type LspConnectionFactory,
  type LspDiagnosticsResult,
  type LspClientDocument,
  type LspServerSpawner,
} from "./client.js";

export interface LspRuntimeManagerOptions {
  cwd: string;
  ownerId: string;
  config: LoadLspConfigResult;
  installManager: LspInstallManager;
  processRegistry: LspProcessRegistry;
  spawner?: LspServerSpawner;
  connectionFactory?: LspConnectionFactory;
  lockfileOptions?: LockfileOptions;
  requestTimeoutMs?: number;
  diagnosticsWaitMs?: number;
  shutdownGraceMs?: number;
  /** Lists extra workspace roots for `cwd`; defaults to the same directory in sibling git worktrees. */
  listWorktreeRoots?: (cwd: string) => Promise<string[]>;
}

export type LspStartStatus = "started" | "already-running" | "missing" | "declined" | "error";

export interface LspStartResult {
  serverId: string;
  rootDir: string;
  status: LspStartStatus;
  message: string;
  installedNow?: boolean;
}

export interface LspRuntimeFileResult<T> {
  serverId: string;
  rootDir: string;
  filePath: string;
  uri: string;
  result: T;
  resolvedPosition?: { line: number; column: number };
  selector?: { symbol: string };
}

export interface LspWorkspaceSymbolsResult {
  serverId: string;
  rootDir: string;
  result: SymbolInformation[] | WorkspaceSymbol[] | null;
}

interface SelectedServer {
  server: ServerDefinition;
  rootDir: string;
  rootMarker?: string;
  filetype: string;
  filePath: string;
  text: string;
}

interface ClientTarget {
  client: LspClient;
  serverId: string;
  rootDir: string;
  started: boolean;
}

interface ClientShutdownResult {
  client: LspClient;
  stopped: boolean;
}

interface ClientStartOptions {
  allowPromptInstall: boolean;
  allowAutoInstall?: boolean;
}

interface EnsureClientInput {
  server: ServerDefinition;
  rootDir: string;
  rootMarker?: string;
  allowPromptInstall: boolean;
  allowAutoInstall?: boolean;
}

interface StartClientInput extends EnsureClientInput {
  key: string;
}

export class LspRuntimeError extends LspError {}

export class LspRuntimeManager {
  private readonly cwd: string;
  private readonly ownerId: string;
  private readonly config: LoadLspConfigResult;
  private readonly installManager: LspInstallManager;
  private readonly processRegistry: LspProcessRegistry;
  private readonly spawner?: LspServerSpawner;
  private readonly connectionFactory?: LspConnectionFactory;
  private readonly lockfileOptions: LockfileOptions;
  private readonly requestTimeoutMs: number;
  private readonly diagnosticsWaitMs: number;
  private readonly shutdownGraceMs: number;
  private readonly listWorktreeRoots: (cwd: string) => Promise<string[]>;
  private workspaceRoots: Promise<string[]> | undefined;
  private readonly clients = new Map<string, LspClient>();
  private readonly starting = new Map<string, Promise<ClientTarget>>();
  private readonly filetypeCache = new Map<string, string>();
  private readonly fileQueues = new Map<string, Promise<void>>();
  private closed = false;

  constructor(options: LspRuntimeManagerOptions) {
    this.cwd = options.cwd;
    this.ownerId = options.ownerId;
    this.config = options.config;
    this.installManager = options.installManager;
    this.processRegistry = options.processRegistry;
    this.spawner = options.spawner;
    this.connectionFactory = options.connectionFactory;
    this.lockfileOptions = options.lockfileOptions ?? {};
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.diagnosticsWaitMs = options.diagnosticsWaitMs ?? 1_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 1_000;
    this.listWorktreeRoots = options.listWorktreeRoots ?? gitWorktreeRoots;
  }

  async startServer(
    serverId?: string,
    options: ClientStartOptions = { allowPromptInstall: false },
  ): Promise<LspStartResult[]> {
    const targets = serverId ? [serverId] : await this.installedServerIds();
    if (targets.length === 0) return [];

    const results: LspStartResult[] = [];
    for (const targetId of targets) {
      results.push(await this.startServerAtRoot(targetId, this.cwd, options));
    }
    return results;
  }

  async restartServer(
    serverId?: string,
    options: ClientStartOptions = { allowPromptInstall: false },
  ): Promise<LspStartResult[]> {
    const targetIds = new Set(serverId ? [serverId] : [...this.clients.values()].map((client) => client.serverId));
    if (!serverId && targetIds.size === 0) {
      return this.startServer(undefined, options);
    }

    const stopped = await this.shutdownClients((client) => targetIds.has(client.serverId));
    const failed = stopped.filter((entry) => !entry.stopped);
    if (failed.length > 0) {
      return failed.map(({ client }) => ({
        serverId: client.serverId,
        rootDir: client.rootDir,
        status: "error",
        message: `Could not restart ${client.serverId} for ${client.rootDir}; old process did not exit.`,
      }));
    }

    return this.startServer(serverId, options);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.filetypeCache.clear();
    await this.shutdownClients(() => true);
    await Promise.allSettled(this.starting.values());
  }

  async stopServer(serverId?: string): Promise<number> {
    const stopped = await this.shutdownClients((client) => !serverId || client.serverId === serverId);
    return stopped.filter((entry) => entry.stopped).length;
  }

  async warmupFile(filePath: string): Promise<boolean> {
    try {
      return await this.withFileQueue(filePath, async () => {
        const selected = await this.selectServerForFile(filePath);
        const target = await this.ensureClient({
          server: selected.server,
          rootDir: selected.rootDir,
          rootMarker: selected.rootMarker,
          allowPromptInstall: false,
          allowAutoInstall: false,
        });
        await target.client.syncFile(selected.filePath, selected.filetype, selected.text);
        return true;
      });
    } catch {
      return false;
    }
  }

  async diagnostics(filePath: string, signal?: AbortSignal): Promise<LspDiagnosticsResult> {
    if (signal?.aborted) throw new LspRuntimeError("Diagnostic query cancelled.", "cancelled");
    const target = await this.withFileQueue(filePath, () => {
      if (signal?.aborted) throw new LspRuntimeError("Diagnostic query cancelled.", "cancelled");
      return this.prepareFileTarget(filePath);
    });
    const waitBudgetMs = target.client.diagnosticsWaitMs ?? this.diagnosticsWaitMs;
    const waitStartedAt = Date.now();
    await target.client.collectDiagnostics(target.document, waitBudgetMs, signal);
    const waitedMs = Date.now() - waitStartedAt;
    let diskCheck: LspDiagnosticsResult["diskCheck"] = "unavailable";
    try {
      const path = await realpath(target.filePath);
      if (await this.workspaceRootFor(path, true)) {
        diskCheck = (await readFile(path, "utf8")) === target.text ? "matched" : "changed";
      } else diskCheck = "changed";
    } catch {
      /* The source may have disappeared or become unreadable during the query. */
    }
    const snapshot = await target.client.waitForDiagnostics(target.document, 0, signal);
    return {
      ...snapshot,
      status:
        diskCheck === "changed"
          ? "stale"
          : diskCheck === "unavailable" && snapshot.status === "fresh"
            ? "unverified"
            : snapshot.status,
      serverId: target.client.serverId,
      rootDir: target.client.rootDir,
      filePath: target.filePath,
      uri: target.uri,
      diskCheck,
      waitBudgetMs,
      waitedMs,
    };
  }

  async hover(filePath: string, line: number, character: number | string): Promise<LspRuntimeFileResult<Hover | null>> {
    return this.queryPosition(filePath, line, character, (target) =>
      target.client.hover(target.uri, line, target.character),
    );
  }

  async definition(
    filePath: string,
    line: number,
    character: number | string,
  ): Promise<LspRuntimeFileResult<Definition | LocationLink[] | null>> {
    return this.queryPosition(filePath, line, character, (target) =>
      target.client.definition(target.uri, line, target.character),
    );
  }

  async references(
    filePath: string,
    line: number,
    character: number | string,
    includeDeclaration = false,
  ): Promise<LspRuntimeFileResult<Location[] | null>> {
    return this.queryPosition(filePath, line, character, (target) =>
      target.client.references(target.uri, line, target.character, includeDeclaration),
    );
  }

  async documentSymbols(
    filePath: string,
  ): Promise<LspRuntimeFileResult<DocumentSymbol[] | SymbolInformation[] | null>> {
    return this.withFileQueue(filePath, async () => {
      const target = await this.prepareFileTarget(filePath);
      return {
        serverId: target.client.serverId,
        rootDir: target.client.rootDir,
        filePath: target.filePath,
        uri: target.uri,
        result: await target.client.documentSymbols(target.uri),
      };
    });
  }

  async workspaceSymbols(
    query: string,
    serverId?: string,
    options: ClientStartOptions = { allowPromptInstall: false },
  ): Promise<LspWorkspaceSymbolsResult[]> {
    const clients = serverId
      ? [
          await this.ensureClient({
            server: this.getServer(serverId),
            rootDir: this.cwd,
            allowPromptInstall: options.allowPromptInstall,
          }),
        ]
      : this.workspaceSymbolClients();
    const results: LspWorkspaceSymbolsResult[] = [];
    for (const target of clients) {
      results.push({
        serverId: target.client.serverId,
        rootDir: target.client.rootDir,
        result: await target.client.workspaceSymbols(query),
      });
    }
    return results;
  }

  activeClients(): Array<{ id: string; serverId: string; rootDir: string }> {
    const active: Array<{ id: string; serverId: string; rootDir: string }> = [];
    for (const client of this.clients.values()) {
      if (!client.isExited) active.push({ id: client.id, serverId: client.serverId, rootDir: client.rootDir });
    }
    return active;
  }

  private workspaceSymbolClients(): ClientTarget[] {
    const active: ClientTarget[] = [];
    for (const client of this.clients.values()) {
      if (!client.isExited) active.push({ client, serverId: client.serverId, rootDir: client.rootDir, started: false });
    }
    return active;
  }

  // Serialize only sync + positional requests per file. Diagnostic waiting stays outside
  // the queue, so newer versions and sibling waiters remain independent.
  private async withFileQueue<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    const key = this.resolvePath(filePath);
    const previous = this.fileQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    this.fileQueues.set(key, tail);
    await previous;
    try {
      if (this.closed) throw new LspRuntimeError("LSP session shut down or was replaced.", "shutdown");
      return await operation();
    } finally {
      release();
      if (this.fileQueues.get(key) === tail) this.fileQueues.delete(key);
    }
  }

  private async queryPosition<T>(
    filePath: string,
    line: number,
    character: number | string,
    query: (target: { client: LspClient; uri: string; character: number }) => Promise<T>,
  ): Promise<LspRuntimeFileResult<T>> {
    return this.withFileQueue(filePath, async () => {
      const target = await this.prepareFilePositionTarget(filePath, line, character);
      return {
        serverId: target.client.serverId,
        rootDir: target.client.rootDir,
        filePath: target.filePath,
        uri: target.uri,
        result: await query(target),
        resolvedPosition: { line: line + 1, column: target.character + 1 },
        ...(typeof character === "string" ? { selector: { symbol: character } } : {}),
      };
    });
  }

  private async prepareFileTarget(
    filePath: string,
  ): Promise<SelectedServer & { client: LspClient; uri: string; document: Readonly<LspClientDocument> }> {
    const selected = await this.selectServerForFile(filePath);
    return this.attachClient(selected);
  }

  private async prepareFilePositionTarget(
    filePath: string,
    line: number,
    character: number | string,
  ): Promise<
    SelectedServer & { client: LspClient; uri: string; document: Readonly<LspClientDocument>; character: number }
  > {
    const selected = await this.selectServerForFile(filePath);
    try {
      validatePosition(selected, line, typeof character === "string" ? 0 : character);
    } catch (error) {
      if (typeof character === "string" && error instanceof LspError && error.payload) {
        throw new LspRuntimeError(error.message, error.code, {
          ...error.payload,
          requestedPosition: { line: line + 1, symbol: character },
        });
      }
      throw error;
    }
    const resolvedCharacter =
      typeof character === "string" ? resolveSymbol(selected.text, selected.filePath, line, character) : character;
    return { ...(await this.attachClient(selected)), character: resolvedCharacter };
  }

  private async attachClient(
    selected: SelectedServer,
  ): Promise<SelectedServer & { client: LspClient; uri: string; document: Readonly<LspClientDocument> }> {
    const target = await this.ensureClient({
      server: selected.server,
      rootDir: selected.rootDir,
      rootMarker: selected.rootMarker,
      allowPromptInstall: false,
    });
    const document = await target.client.syncDocument(selected.filePath, selected.filetype, selected.text);
    return { ...selected, client: target.client, uri: document.uri, document };
  }

  private async selectServerForFile(filePath: string): Promise<SelectedServer> {
    const resolvedPath = this.resolvePath(filePath);
    const workspaceRoot = await this.workspaceRootFor(resolvedPath);
    if (!workspaceRoot) {
      throw new LspRuntimeError(
        `Refusing to start LSP for ${resolvedPath}; target is outside workspace ${this.cwd} and its allowed roots.`,
        "outside-workspace",
      );
    }
    let text: string;
    try {
      const physicalFile = await realpath(resolvedPath);
      if (!(await this.workspaceRootFor(physicalFile, true))) {
        throw new LspRuntimeError("Refusing source access through a symlink outside workspace.", "outside-workspace");
      }
      text = await readFile(physicalFile, "utf8");
    } catch (error) {
      if (error instanceof LspError) throw error;
      throw fileReadError(error, resolvedPath);
    }
    const cached = this.filetypeCache.get(resolvedPath);
    const filetype = cached ?? detectFiletype({ path: resolvedPath, content: text });
    if (cached === undefined) {
      if (filetype) this.filetypeCache.set(resolvedPath, filetype);
    }
    if (!filetype) {
      throw new LspRuntimeError(`No LSP filetype detected for ${resolvedPath}.`, "no-filetype");
    }

    const server = Object.values(this.config.catalog.servers).find((entry) => entry.filetypes.includes(filetype));
    if (!server) {
      throw new LspRuntimeError(
        `No configured LSP server handles filetype ${filetype} for ${resolvedPath}.`,
        "no-server",
      );
    }

    const root = await detectRoot(resolvedPath, server.rootMarkers);
    const rootDir = root && isPathInside(workspaceRoot, root.rootDir) ? root.rootDir : workspaceRoot;
    return {
      server,
      rootDir,
      rootMarker: rootDir === root?.rootDir ? root.marker : undefined,
      filetype,
      filePath: resolvedPath,
      text,
    };
  }

  private async startServerAtRoot(
    serverId: string,
    rootDir: string,
    options: ClientStartOptions,
  ): Promise<LspStartResult> {
    try {
      const target = await this.ensureClient({
        server: this.getServer(serverId),
        rootDir,
        allowPromptInstall: options.allowPromptInstall,
      });
      return {
        serverId,
        rootDir: target.rootDir,
        status: target.started ? "started" : "already-running",
        message: target.started
          ? `Started ${serverId} for ${target.rootDir}.`
          : `${serverId} is already running for ${target.rootDir}.`,
      };
    } catch (error) {
      if (error instanceof LspRuntimeError && (error.code === "not-installed" || error.code === "declined")) {
        return {
          serverId,
          rootDir,
          status: error.code === "not-installed" ? "missing" : "declined",
          message: error.message,
        };
      }
      return { serverId, rootDir, status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private getServer(serverId: string): ServerDefinition {
    const server = this.config.catalog.servers[serverId];
    if (!server) throw new LspRuntimeError(`Unknown LSP server: ${serverId}.`, "no-server");
    return server;
  }

  private async ensureClient(input: EnsureClientInput): Promise<ClientTarget> {
    if (this.closed) throw new LspRuntimeError("LSP session shut down or was replaced.", "shutdown");
    const server = input.server;
    const rootDir = resolve(input.rootDir);
    const key = clientKey(server.id, rootDir);
    const existing = this.clients.get(key);
    if (existing && !existing.isExited) {
      return { client: existing, serverId: server.id, rootDir, started: false };
    }

    const inflight = this.starting.get(key);
    if (inflight) return inflight;

    const start = this.startClient({ ...input, rootDir, key });
    this.starting.set(key, start);
    try {
      return await start;
    } finally {
      this.starting.delete(key);
    }
  }

  private async startClient(input: StartClientInput): Promise<ClientTarget> {
    const install = await this.ensureInstalled(input.server.id, {
      allowPromptInstall: input.allowPromptInstall,
      allowAutoInstall: input.allowAutoInstall,
    });
    const resolved = await resolveServerConfig({
      server: input.server,
      rootDir: input.rootDir,
      rootMarker: input.rootMarker,
      install,
    });
    let client: LspClient | undefined;
    try {
      if (this.closed) throw new LspRuntimeError("LSP session shut down before server startup.", "shutdown");
      client = new LspClient({
        id: input.key,
        ownerId: this.ownerId,
        config: resolved,
        processRegistry: this.processRegistry,
        spawner: this.spawner,
        connectionFactory: this.connectionFactory,
        requestTimeoutMs: this.requestTimeoutMs,
        shutdownGraceMs: this.shutdownGraceMs,
      });
      await client.start();
      if (this.closed) throw new LspRuntimeError("LSP session shut down during server startup.", "shutdown");
      this.clients.set(input.key, client);
      return { client, serverId: input.server.id, rootDir: input.rootDir, started: true };
    } catch (error) {
      await client?.shutdown().catch(() => false);
      if (error instanceof LspError) throw error;
      throw new LspRuntimeError(
        `Failed to start ${input.server.id}. Check /lsp doctor and the server configuration.`,
        "start-failed",
      );
    }
  }

  private async ensureInstalled(serverId: string, options: ClientStartOptions): Promise<InstalledServerMetadata> {
    const lockfile = await readLockfile(this.lockfileOptions);
    const existing = lockfile.servers[serverId];
    if (existing) return existing;

    if (!options.allowPromptInstall && (!(options.allowAutoInstall ?? true) || this.config.installMode !== "auto")) {
      throw new LspRuntimeError(
        `${serverId} is not installed. Run /lsp install ${serverId} to install it explicitly.`,
        "not-installed",
      );
    }

    const result = await this.installManager.ensureInstalled(serverId);
    if (result.status === "installed") return result.metadata;
    throw new LspRuntimeError(result.message, result.status === "declined" ? "declined" : "not-installed");
  }

  private async installedServerIds(): Promise<string[]> {
    const lockfile = await readLockfile(this.lockfileOptions);
    return Object.keys(lockfile.servers).filter((serverId) => this.config.catalog.servers[serverId] !== undefined);
  }

  private async shutdownClients(predicate: (client: LspClient) => boolean): Promise<ClientShutdownResult[]> {
    const entries = [...this.clients.entries()].filter(([_key, client]) => predicate(client));
    const stopped = await Promise.all(
      entries.map(async ([key, client]) => {
        const didStop = await client.shutdown();
        if (didStop || client.isExited) this.clients.delete(key);
        return { client, stopped: didStop || client.isExited };
      }),
    );
    return stopped;
  }

  private resolvePath(filePath: string): string {
    return isAbsolute(filePath) ? resolve(filePath) : resolve(this.cwd, filePath);
  }

  // Choose the most specific root: cwd, a sibling worktree counterpart, or an explicit root.
  // `physical` compares against resolved real paths for symlink checks.
  private async workspaceRootFor(path: string, physical = false): Promise<string | undefined> {
    const find = async (roots: string[]) => {
      const candidates = physical
        ? await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)))
        : roots;
      return candidates
        .filter((root): root is string => root !== undefined && isPathInside(root, path))
        .sort((a, b) => b.length - a.length)[0];
    };
    const baseRoots = [this.cwd, ...(this.config.additionalWorkspaceRoots ?? [])];
    const load = () =>
      this.listWorktreeRoots(this.cwd).then(
        (roots) => [...baseRoots, ...roots],
        () => baseRoots,
      );
    const found = await find(await (this.workspaceRoots ??= load()));
    if (found) return found;
    // Worktrees added after the first lookup are picked up on a miss.
    this.workspaceRoots = load();
    return find(await this.workspaceRoots);
  }
}

const execFileAsync = promisify(execFile);

async function gitWorktreeRoots(cwd: string): Promise<string[]> {
  try {
    const git = async (args: string[]) => (await execFileAsync("git", args, { cwd, timeout: 2_000 })).stdout.trim();
    const [top, list, physicalCwd] = await Promise.all([
      git(["rev-parse", "--show-toplevel"]),
      git(["worktree", "list", "--porcelain"]),
      realpath(cwd),
    ]);
    // Keep the same subdirectory scope as cwd inside each sibling worktree.
    const offset = relative(await realpath(top), physicalCwd);
    if (offset.startsWith("..") || isAbsolute(offset)) return [];
    return list
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => join(line.slice("worktree ".length), offset));
  } catch {
    return [];
  }
}

function clientKey(serverId: string, rootDir: string): string {
  return `${serverId}:${rootDir}`;
}

function isPathInside(rootDir: string, targetPath: string): boolean {
  const relativePath = relative(resolve(rootDir), resolve(targetPath));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function validatePosition(selected: SelectedServer, line: number, character: number): void {
  const lines = splitLines(selected.text);
  const payload = {
    filePath: selected.filePath,
    requestedPosition: { line: line + 1, column: character + 1 },
    fileLineCount: lines.length,
    ...(Number.isInteger(line) && line >= 0 && line < lines.length
      ? { validColumnRange: { minimum: 1, maximum: lines[line]!.length + 1 } }
      : {}),
    context: sourceContext(selected.text, line),
  };
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    throw new LspRuntimeError(
      `Invalid LSP position for ${selected.filePath}. Use integer 1-based line/column.`,
      "invalid-position",
      payload,
    );
  }
  if (line >= lines.length) {
    throw new LspRuntimeError(
      `Position is outside ${selected.filePath}: line ${line + 1} was requested, but the file has ${lines.length} line(s).`,
      "invalid-position",
      payload,
    );
  }
  const maxCharacter = lines[line]!.length;
  if (character > maxCharacter) {
    throw new LspRuntimeError(
      `Position is outside ${selected.filePath}: column ${character + 1} was requested on line ${line + 1}, but the maximum column is ${maxCharacter + 1}.`,
      "invalid-position",
      payload,
    );
  }
}
