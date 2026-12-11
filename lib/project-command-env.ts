import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type AgentToolResult,
  type BashOperations,
  type ExtensionToolContext,
  type InlineExtension,
  type LoadExtensionsResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import {
  commandNeedsSudo,
  createSudoAskpass,
  SUDO_AUTH_FAILURE_PATTERN,
  sudoShellPrefix,
} from "./sudo-prompt";

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
// Its own extension, so a user's `powershell` or `bash` replaces only the tool it names.
const POWERSHELL_HOST_EXTENSION_NAME = "pi-web-project-command-powershell";
const POWERSHELL_HOST_EXTENSION_PATH = `<inline:${POWERSHELL_HOST_EXTENSION_NAME}>`;
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// A definition carries the tag once decorated, so a second pass over the same
// extension (a resource reload) cannot stack a second prefix on the command.
const SUDO_WRAPPED_BASH = Symbol.for("pi-web.sudoWrappedBash");

/**
 * Operator-supplied sudo password plumbing, wired to the session wrapper.
 *
 * Pi Web owns both halves: the prompt is a browser dialog, and the value goes
 * straight into an askpass helper. It is never part of the tool call, so the
 * model cannot read it out of its own transcript.
 */
export type SudoPasswordSource = {
  /** Ask the operator; `undefined` means "run the command without a password". */
  requestPassword(command: string, signal?: AbortSignal): Promise<string | undefined>;
  /** The command reported an authentication failure, so the cached value is wrong. */
  forgetPassword(): void;
};

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return comparableName === "PORT"
    || comparableName === "NODE_ENV"
    || comparableName.startsWith("NEXT_")
    // The browser login password guards this server; commands run on behalf of
    // a project (and the model reading their output) have no use for it.
    || comparableName === "PI_WEB_PASSWORD";
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }
  return environment;
}

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withAgentBinDirectory(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        agentBinDir,
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        env: environment,
        // Callers finalize their output once the command is released; a
        // survivor must not append to it afterwards.
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      // Pi rejects any other timeout before it starts the command.
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // On Stop or a timeout, pi kills the shell's process tree but then keeps
      // reading until every inherited stdout/stderr handle falls idle. A
      // descendant the kill cannot reach (its own session on POSIX, an orphan
      // `taskkill /T` misses on Windows) can keep writing and hold the tool
      // call, and with it Stop and any steering, until the script ends on its
      // own (#647). The errors are pi's own, so the bash tool reports them as
      // "Command aborted" and "Command timed out".
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/** Keep the configured prefix first; the sudo function has to win over it. */
export function composeCommandPrefix(
  configured: string | undefined,
  extra: string | undefined,
): string | undefined {
  const parts = [configured, extra].filter((part): part is string => Boolean(part?.trim()));
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Watch the tail of a command's output so a rejected password is not reused.
 *
 * Only the suffix is kept: sudo's message is the last thing it writes before
 * giving up, and buffering a build log to search it would be wasteful.
 */
export function withSudoFailureDetection(
  operations: BashOperations,
  forgetPassword: () => void,
  pattern: RegExp = SUDO_AUTH_FAILURE_PATTERN,
): BashOperations {
  return {
    async exec(command, cwd, executionOptions) {
      let tail = "";
      const result = await operations.exec(command, cwd, {
        ...executionOptions,
        onData: (data) => {
          tail = `${tail}${data.toString("utf8")}`.slice(-4096);
          executionOptions.onData(data);
        },
      });
      if (pattern.test(tail)) forgetPassword();
      return result;
    },
  };
}

/**
 * A tool definition seen through the bash-shaped slice {@link withSudoPasswordPrompt}
 * decorates. `ToolDefinition`'s default schema parameter types `params` as
 * `unknown`, and `RegisteredTool.definition` carries whatever schema its own
 * extension chose, so the definition is cast at this boundary and every use
 * below narrows instead.
 */
type BashShapedToolDefinition = {
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((update: AgentToolResult<unknown>) => void) | undefined,
    context: ExtensionToolContext,
  ): Promise<AgentToolResult<unknown>>;
};

function isShellCommandParams(params: unknown): params is Record<string, unknown> & { command: string } {
  return typeof params === "object"
    && params !== null
    && typeof (params as { command?: unknown }).command === "string";
}

/**
 * Every place a bash result can carry sudo's rejection message.
 *
 * `content[]` is truncated to the last 100 lines / 50 KB while
 * `structuredContent.output` keeps the whole run, so a rejected password that
 * scrolled past the truncation point (`sudo foo; seq 1 200`) is only visible in
 * the second one.
 */
function sudoFailureTexts(result: AgentToolResult<unknown>): string[] {
  const texts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const structured = result.structuredContent;
  if (typeof structured === "object" && structured !== null && "output" in structured) {
    const output = structured.output;
    if (typeof output === "string") texts.push(output);
  }
  return texts;
}

/**
 * Give a user extension's own `bash` the browser sudo prompt without taking the
 * tool away from it.
 *
 * A user extension that registers `bash` wins over pi-web's stand-in
 * ({@link preferUserBashExtension}), which also means it does not get the
 * sanitized environment of ADR 0001 by design. The password prompt is different:
 * without it every `sudo` in that session dies with "a terminal is required to
 * authenticate" and no dialog ever opens. So this decorates `execute` only — the
 * command is prefixed exactly the way pi applies `commandPrefix`, and the
 * rejection check runs on the returned result because there is no output stream
 * this layer can watch.
 */
export function withSudoPasswordPrompt(
  definition: ToolDefinition,
  sudoPasswords: SudoPasswordSource,
): ToolDefinition {
  if (Reflect.get(definition, SUDO_WRAPPED_BASH) === true) return definition;
  const original = definition as unknown as BashShapedToolDefinition;

  const wrapped: ToolDefinition = {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, context) {
      // A tool merely named `bash` need not take a shell command; leave those be.
      if (!isShellCommandParams(params) || !commandNeedsSudo(params.command) || signal?.aborted) {
        return original.execute(toolCallId, params, signal, onUpdate, context);
      }
      const password = await sudoPasswords.requestPassword(params.command, signal);
      if (!password) return original.execute(toolCallId, params, signal, onUpdate, context);

      const askpass = createSudoAskpass(password);
      try {
        const result = await original.execute(
          toolCallId,
          { ...params, command: `${sudoShellPrefix(askpass.scriptPath)}\n${params.command}` },
          signal,
          onUpdate,
          context,
        );
        if (sudoFailureTexts(result).some((text) => SUDO_AUTH_FAILURE_PATTERN.test(text))) {
          sudoPasswords.forgetPassword();
        }
        return result;
      } catch (error) {
        // sudo's own message is part of the thrown detail a tool may append.
        if (error instanceof Error && SUDO_AUTH_FAILURE_PATTERN.test(error.message)) {
          sudoPasswords.forgetPassword();
        }
        throw error;
      } finally {
        try {
          askpass.dispose();
        } catch {
          // Cleanup must never replace the command's own result or error.
        }
      }
    },
  };
  Object.defineProperty(wrapped, SUDO_WRAPPED_BASH, { value: true });
  return wrapped;
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
  sudoPasswords?: SudoPasswordSource;
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const displayDefinition = createBashToolDefinition(options.cwd);
      pi.registerTool({
        ...displayDefinition,
        // This stands in for pi's built-in bash, so like it, it is active only when named:
        // by `defaultTools` (pi's default list names it), a preset or `set_tools`. Otherwise
        // pi turns it on at every start and reload, as it does any extension tool, whatever
        // `defaultTools` leaves out (#1235).
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, context) {
          const sudoPasswords = options.sudoPasswords;
          const needsPassword = sudoPasswords !== undefined
            && commandNeedsSudo(params.command)
            && !signal?.aborted;
          const password = needsPassword
            ? await sudoPasswords.requestPassword(params.command, signal)
            : undefined;
          let askpass: ReturnType<typeof createSudoAskpass> | undefined;
          try {
            askpass = password ? createSudoAskpass(password) : undefined;
            const operations = createProjectCommandBashOperations({
              shellPath: options.settings.getShellPath(),
            });
            const executionDefinition = createBashToolDefinition(options.cwd, {
              commandPrefix: composeCommandPrefix(
                options.settings.getShellCommandPrefix(),
                askpass ? sudoShellPrefix(askpass.scriptPath) : undefined,
              ),
              operations: askpass
                ? withSudoFailureDetection(operations, () => sudoPasswords?.forgetPassword())
                : operations,
            });
            return await executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
          } finally {
            // Deleted in the tool's own frame: a later `ps`/read cannot reach it,
            // and a failed command cannot leave the password on disk.
            try {
              askpass?.dispose();
            } catch {
              // Cleanup must never replace the command's own result or error.
            }
          }
        },
      });
    },
  };
}

/**
 * pi's built-in `powershell` runs commands with the server's whole environment, as its
 * `bash` does; this stands in for it with the same sanitized operations (ADR 0001). pi
 * registers `powershell` on every platform and resolves the PowerShell executable only
 * when a command runs, so this needs no platform check either.
 */
export function createProjectCommandPowerShellExtension(options: { cwd: string }): InlineExtension {
  return {
    name: POWERSHELL_HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.registerTool({
        ...createPowerShellToolDefinition(options.cwd),
        // Active only when named (`defaultTools`, the PowerShell switch, a preset), as pi's own is (#1235).
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createPowerShellToolDefinition(options.cwd, {
            operations: createProjectCommandBashOperations({
              localOperations: createLocalPowerShellOperations(),
            }),
          });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

/** Drop a host extension when a user extension loaded before it already owns its tool. */
function preferUserToolExtension(base: LoadExtensionsResult, hostPath: string, toolName: string): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === hostPath);
  if (hostExtensionIndex < 0) return base;

  const userToolOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has(toolName));
  if (!userToolOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === hostPath
      && error.error === `Tool "${toolName}" conflicts with ${userToolOwner.path}`
    )),
  };
}

/**
 * Drop the host `bash` stand-in when a user extension owns the tool, and give
 * that user tool the sudo prompt the dropped extension would have provided.
 *
 * Subagent and Chat-only sessions pass no `sudoPasswords`: nothing prompts
 * there, so the result is returned untouched.
 */
export function preferUserBashExtension(
  base: LoadExtensionsResult,
  sudoPasswords?: SudoPasswordSource,
): LoadExtensionsResult {
  const result = preferUserToolExtension(base, HOST_EXTENSION_PATH, "bash");
  if (!sudoPasswords) return result;

  const owner = result.extensions.find((extension) => extension.tools.has("bash"));
  // No owner, or the host extension still owns it: that one wires sudo itself.
  if (!owner || owner.path === HOST_EXTENSION_PATH) return result;
  const registered = owner.tools.get("bash");
  if (!registered) return result;

  owner.tools.set("bash", {
    ...registered,
    definition: withSudoPasswordPrompt(registered.definition, sudoPasswords),
  });
  return result;
}

export function preferUserPowerShellExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, POWERSHELL_HOST_EXTENSION_PATH, "powershell");
}
