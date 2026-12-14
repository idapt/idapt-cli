

import { randomUUID } from "node:crypto";
import {
  type V1CommandSpec,
  workspaceScopeOf,
} from "@idapt/api-contracts/v1/contracts";
import {
  COMMAND_BINDINGS,
  type CommandBinding,
  IdaptError,
  NetworkError,
  awaitOperation as sdkAwaitOperation,
  executeCommand as sdkExecuteCommand,
} from "@idapt/sdk";
import { findCommand, resolveCommandForCli } from "./catalog";
import {
  applyFilters,
  applySort,
  filterField,
  keepActiveComputers,
  type RenderMode,
  type RenderOptions,
  render,
  sortField,
} from "./format";
import { missingArgMessage, renderHelp, renderInstructions } from "./help";
import { parseInvocation, toSnakeKey } from "./parser";
import {
  ARG_ALIASES,
  mapArgsToV1,
  PATH_PARAM_ALIASES,
  reconcileToV1,
} from "./reconcile";
import type { AgentToolsTransport } from "./transport";

export interface ExecuteOptions {
  readonly transport: AgentToolsTransport;

  readonly full?: boolean;

  readonly mode?: RenderMode;

  readonly displayCommand?: string;
  readonly signal?: AbortSignal;

  readonly background?: boolean;

  readonly pollIntervalMs?: number;

  readonly maxPollAttempts?: number;

  readonly sleep?: (ms: number) => Promise<void>;

  readonly defaultWorkspaceRef?: string;

  readonly defaultAgentRef?: string;

  readonly destinationWorkspaceRef?: string;

  readonly fetchAllPages?: boolean;

  readonly columns?: readonly string[];

  readonly filters?: readonly string[];

  readonly sort?: string;

  readonly color?: boolean;

  readonly filePart?: File;
}

function hasWorkspaceArg(args: Record<string, unknown>): boolean {
  return args.workspace_id !== undefined || args.workspace !== undefined;
}

function hasAgentArg(args: Record<string, unknown>): boolean {
  return args.agent_id !== undefined || args.agent !== undefined;
}

const AGENT_SUBJECT_COMMANDS = new Set(["hook list", "hook override"]);

export type ExecuteFailure =

  | "user"

  | "packaging";

export interface ExecuteResult {
  readonly ok: boolean;
  readonly command: string;
  readonly status: number;

  readonly failure?: ExecuteFailure;

  readonly data: unknown;

  readonly pagination?: { has_more: boolean; next_cursor: string | null };

  readonly rendered: string;

  readonly error?: string;

  readonly cause?: unknown;

  readonly pageHint?: string;

  readonly operationId?: string;

  readonly pending?: boolean;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

function isOperationHandle(
  data: unknown,
): data is { id: string; status: string; result?: unknown; error?: unknown } {
  return (
    typeof data === "object" &&
    data !== null &&
    typeof (data as { id?: unknown }).id === "string" &&
    typeof (data as { status?: unknown }).status === "string"
  );
}

function err(
  command: string,
  status: number,
  message: string,
  cause?: unknown,
  failure?: ExecuteFailure,
): ExecuteResult {
  return {
    ok: false,
    command,
    status,
    data: null,
    rendered: message,
    error: message,
    ...(cause === undefined ? {} : { cause }),

    ...(status === 0 ? { failure: failure ?? "user" } : {}),
  };
}

function bindPath(
  spec: V1CommandSpec,
  positionals: readonly string[],
  args: Record<string, unknown>,
  displayCommand?: string,
):
  | { pathValues: Record<string, string>; rest: Record<string, unknown> }
  | { error: string } {
  const rest = { ...args };
  const pos = [...positionals];
  const pathValues: Record<string, string> = {};

  const aliasBound: Record<string, string> = {};

  const shape = (spec.request as { shape?: Record<string, unknown> }).shape;
  if (shape) {
    for (const [canonical, aliases] of Object.entries(ARG_ALIASES)) {
      if (!(canonical in shape) || rest[canonical] !== undefined) continue;
      for (const alias of aliases) {
        if (alias in shape) continue;
        if (rest[alias] === undefined) continue;
        rest[canonical] = rest[alias];
        delete rest[alias];
        break;
      }
    }
  }
  for (const param of spec.pathParams) {

    let aliases = PATH_PARAM_ALIASES[param] ?? [param, toSnakeKey(param)];

    if (param === "id" && !spec.command.startsWith("workspace ")) {
      aliases = aliases.filter((a) => a !== "workspace_id");
    }
    let value: unknown;

    let boundAlias: string | undefined;
    for (const alias of aliases) {
      if (rest[alias] !== undefined) {
        value = rest[alias];
        boundAlias = alias;
        delete rest[alias];
        break;
      }
    }
    if (value === undefined) value = pos.shift();
    if (boundAlias !== undefined) aliasBound[param] = boundAlias;
    if (value === undefined || value === null || value === "") {

      return {
        error: missingArgMessage(spec, param, {
          isPathParam: true,
          ...(displayCommand ? { command: displayCommand } : {}),
        }),
      };
    }
    pathValues[param] = String(value);
  }

  if (
    pos.length > 0 &&
    spec.primaryArg &&
    rest[spec.primaryArg] === undefined
  ) {
    rest[spec.primaryArg] = pos.shift();
  }

  if (pos.length > 0) {
    for (const param of spec.pathParams) {
      const aliasKey = aliasBound[param];
      const positional = pos[0];
      if (!aliasKey || positional === undefined) continue;
      pos.shift();
      rest[aliasKey] = pathValues[param];
      pathValues[param] = positional;
      break;
    }
  }

  if (pos.length > 0) {

    const hint = spec.primaryArg
      ? ` Did you mean --${spec.primaryArg.replace(/_/g, "-")}?`
      : "";
    return {
      error: `unexpected extra arguments: ${pos.join(" ")}.${hint}`,
    };
  }
  return { pathValues, rest };
}

function availableColumnNames(data: unknown): string[] {
  const sample = Array.isArray(data) ? data[0] : data;
  if (!sample || typeof sample !== "object") return [];
  return Object.keys(sample as Record<string, unknown>).sort();
}

function unknownColumnNames(
  data: unknown,
  columns: readonly string[] | undefined,
): string[] {
  if (!columns?.length) return [];
  const rows = (Array.isArray(data) ? data : [data]).filter(
    (r): r is Record<string, unknown> => !!r && typeof r === "object",
  );
  if (rows.length === 0) return [];
  const known = new Set(rows.flatMap((r) => Object.keys(r)));
  return columns.filter((c) => !known.has(c.split(".")[0] as string));
}

function requestDeclares(spec: V1CommandSpec, field: string): boolean {
  const shape = (spec.request as { shape?: Record<string, unknown> }).shape;
  return !!shape && field in shape;
}

function acceptsIdempotencyKey(spec: V1CommandSpec): boolean {
  return requestDeclares(spec, "idempotency_key");
}

function backgroundMeansWaitFalse(spec: V1CommandSpec): boolean {
  return requestDeclares(spec, "wait");
}

export function commandIsRunnable(command: string): boolean {
  return command in COMMAND_BINDINGS;
}

export function runnableCommands(): string[] {
  return Object.keys(COMMAND_BINDINGS).sort();
}

export async function execute(
  cmd: string,
  opts: ExecuteOptions,
): Promise<ExecuteResult> {
  const mode = opts.mode ?? "json";
  const parsed = parseInvocation(cmd);
  if (!parsed.ok) return err(cmd, 0, parsed.message);
  const inv = parsed.invocation;

  const resolved = resolveCommandForCli(inv.pathTokens);
  if (!resolved) {
    return err(
      inv.pathTokens.join(" "),
      0,
      `unknown command: ${inv.pathTokens.join(" ")} (try \`idapt help\`)`,
    );
  }
  const { spec, rest: positionals } = resolved;

  const agentPath = inv.pathTokens
    .slice(0, spec.command.split(" ").length)
    .join(" ");
  const mappedArgs: Record<string, unknown> = {
    ...resolved.impliedArgs,
    ...(reconcileToV1(agentPath) !== agentPath
      ? mapArgsToV1(agentPath, spec.pathParams, inv.args, declaredKeysOf(spec))
      : inv.args),
  };

  if (inv.help) {
    return {
      ok: true,
      command: spec.command,
      status: 0,
      data: null,
      rendered: renderHelp(spec),
    };
  }
  if (inv.instructions) {
    return {
      ok: true,
      command: spec.command,
      status: 0,
      data: null,
      rendered: renderInstructions(spec.resource),
    };
  }

  const scopeKind = workspaceScopeOf(spec);
  const mergedArgs =
    opts.defaultWorkspaceRef &&
    scopeKind === "scope" &&
    !hasWorkspaceArg(mappedArgs)
      ? { ...mappedArgs, workspace_id: opts.defaultWorkspaceRef }
      : opts.destinationWorkspaceRef && scopeKind === "target"
        ? { ...mappedArgs, workspace_id: opts.destinationWorkspaceRef }
        : mappedArgs;

  let scopedArgs = mergedArgs;
  if (
    opts.defaultAgentRef &&
    (spec.command === "chat create" ||
      AGENT_SUBJECT_COMMANDS.has(spec.command)) &&
    !hasAgentArg(scopedArgs)
  ) {
    scopedArgs = { ...scopedArgs, agent_id: opts.defaultAgentRef };
  }

  const fullArgs =
    opts.full &&
    declaredKeysOf(spec).includes("full") &&
    scopedArgs.full === undefined
      ? { ...scopedArgs, full: true }
      : scopedArgs;

  return runSpec(
    spec,
    positionals,
    fullArgs,
    opts,
    mode,
    opts.background ?? inv.background,
    agentPath,
  );
}

export async function executeCommand(
  commandName: string,
  args: Record<string, unknown>,
  opts: ExecuteOptions,
): Promise<ExecuteResult> {
  const mode = opts.mode ?? "json";
  const spec = findCommand(commandName);
  if (!spec) {
    return err(commandName, 0, `unknown command: ${commandName}`);
  }
  return runSpec(
    spec,
    [],
    args,
    opts,
    mode,
    opts.background ?? false,
    opts.displayCommand ?? commandName,
  );
}

const ARG_MISMAP_HINTS: Record<string, string> = {
  compose_text:
    "Compose documents belong to `container compose-up` (or `container compose-set`), not create.",

  path: "This verb addresses a resource by `id`, not by path. Resolve the path first with a verb that accepts one (`drive glob`, `drive grep`, `drive list`), then retry with the resolved `id`.",
  workspace_id:
    "This verb is resource-addressed and takes no workspace scope: scope verbs fill `workspace_id` from the ambient workspace (`idapt workspace use <ref>`). Check `idapt help <command>` for what this verb addresses.",
};

function normalizeArgKey(key: string): string {
  return key.replace(/[-_]/g, "").toLowerCase();
}

function declaredKeysOf(spec: V1CommandSpec): string[] {
  const shape = (spec.request as { shape?: Record<string, unknown> }).shape;
  return shape ? Object.keys(shape) : [];
}

function renameArgsToDeclaredKeys(
  spec: V1CommandSpec,
  rest: Record<string, unknown>,
): void {
  const shape = (spec.request as { shape?: Record<string, unknown> }).shape;
  if (!shape) return;
  const declared = new Map<string, string>();
  for (const key of Object.keys(shape)) declared.set(normalizeArgKey(key), key);
  for (const key of Object.keys(rest)) {
    if (key in shape) continue;
    const target = declared.get(normalizeArgKey(key));
    if (!target || target in rest) continue;
    rest[target] = rest[key];
    delete rest[key];
  }
}

function unknownArgsIn(
  spec: V1CommandSpec,
  rest: Record<string, unknown>,
): string[] {
  const shape = (spec.request as { shape?: Record<string, unknown> }).shape;
  if (!shape) return [];
  return Object.keys(rest).filter((key) => {
    if (key in shape) return false;

    if (rest[key] instanceof Blob) return false;
    const snake = toSnakeKey(key);
    if (snake in shape) return false;

    if (
      spec.pathParams.some(
        (param) => normalizeArgKey(param) === normalizeArgKey(key),
      )
    ) {
      return false;
    }
    return true;
  });
}

async function runSpec(
  spec: V1CommandSpec,
  positionals: readonly string[],
  args: Record<string, unknown>,
  opts: ExecuteOptions,
  mode: RenderMode,
  background: boolean,
  displayCommand?: string,
): Promise<ExecuteResult> {
  const bound = bindPath(spec, positionals, args, displayCommand);
  if ("error" in bound) return err(spec.command, 0, bound.error);

  const shown = displayCommand ?? spec.command;

  renameArgsToDeclaredKeys(spec, bound.rest);

  const unknownArgs = unknownArgsIn(spec, bound.rest);
  if (unknownArgs.length > 0) {
    const hints = unknownArgs
      .map((key) => {
        const hint = ARG_MISMAP_HINTS[toSnakeKey(key)];
        return hint ? `unknown argument \`${toSnakeKey(key)}\`: ${hint}` : null;
      })
      .filter((h): h is string => h !== null);
    return err(
      spec.command,
      0,
      `invalid arguments for \`${shown}\`: unknown argument${unknownArgs.length > 1 ? "s" : ""} ${unknownArgs
        .map((key) => `\`${toSnakeKey(key)}\``)
        .join(
          ", ",
        )}. ${hints.join(" ")} Run \`idapt help ${shown}\` for the contract.`,
    );
  }

  const validated = spec.request.safeParse(bound.rest);
  if (!validated.success) {
    const msg = validated.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");

    return err(
      spec.command,
      0,
      `invalid arguments for \`${shown}\`: ${msg}. Run \`idapt help ${shown}\` for the contract.`,
    );
  }
  const payload: Record<string, unknown> = {
    ...(validated.data as Record<string, unknown>),
  };

  if (payload.idempotency_key === undefined && acceptsIdempotencyKey(spec)) {
    payload.idempotency_key = randomUUID();
  }

  if (
    background &&
    backgroundMeansWaitFalse(spec) &&
    bound.rest.wait === undefined
  ) {
    payload.wait = false;
  }

  if (spec.argLocation === "multipart") {
    for (const [k, v] of Object.entries(bound.rest)) {
      if (v instanceof Blob && payload[k] === undefined) payload[k] = v;
    }

    if (opts.filePart) payload.file = opts.filePart;
  }

  const binding: CommandBinding | undefined = COMMAND_BINDINGS[spec.command];
  const ctx = opts.transport.ctx;
  if (!binding || !ctx) {

    return err(
      spec.command,
      0,
      binding
        ? `\`${spec.command}\` was given a transport with no request context.`
        : `\`${spec.command}\` is missing from this build and cannot run. ` +
            `This is a packaging defect in idapt itself, not something you did. ` +
            `Please report it with the output of \`idapt version\`.`,
      undefined,
      "packaging",
    );
  }

  const sdkArgs = { ...bound.pathValues, ...payload };

  try {

    const raw = await sdkExecuteCommand<unknown>(binding, sdkArgs, ctx, {
      wait: false,
      bufferBinary: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (spec.async && isOperationHandle(raw) && !TERMINAL.has(raw.status)) {
      if (background) {
        return {
          ok: true,
          command: spec.command,
          status: 202,
          data: raw,
          rendered: render(raw, spec, mode),
          operationId: raw.id,
          pending: true,
        };
      }
      try {
        const result = await sdkAwaitOperation<unknown>(binding, raw.id, ctx, {
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.sleep ? { sleep: opts.sleep } : {}),
          ...(opts.pollIntervalMs !== undefined
            ? { pollIntervalMs: opts.pollIntervalMs }
            : {}),
          ...(opts.maxPollAttempts !== undefined
            ? { maxPollAttempts: opts.maxPollAttempts }
            : {}),
        });
        return {
          ok: true,
          command: spec.command,
          status: 200,
          data: result,
          rendered: render(result, spec, mode),
          operationId: raw.id,
        };
      } catch (e) {

        if (e instanceof NetworkError) throw e;
        if (e instanceof IdaptError) {
          return {
            ...err(spec.command, e.status, e.message, e),
            operationId: raw.id,
          };
        }
        throw e;
      }
    }

    let data: unknown = raw;
    let pagination: ExecuteResult["pagination"];

    let shapingSample: unknown;

    let shaped = false;
    if (spec.responseKind === "binary" && raw instanceof Blob) {

      const text = await raw.text();
      const looksBinary =
        text.includes(String.fromCharCode(0)) ||
        text.includes(String.fromCharCode(0xfffd));
      data = looksBinary ? raw : text;
    } else if (spec.responseKind === "list") {
      const env = raw as
        | { data?: unknown[]; pagination?: ExecuteResult["pagination"] }
        | undefined;
      data = env?.data ?? [];
      pagination = env?.pagination;

      const defaultComputerFilter =
        spec.resource === "computer" &&
        spec.verb === "list" &&
        !opts.fetchAllPages &&
        !opts.filters?.length;
      const shapes =
        Boolean(opts.filters?.length) ||
        Boolean(opts.sort) ||
        defaultComputerFilter;
      const explicitlyPaged =
        bound.rest.limit !== undefined || bound.rest.cursor !== undefined;
      const walkEveryPage = opts.fetchAllPages || (shapes && !explicitlyPaged);

      if (walkEveryPage && pagination?.has_more && pagination.next_cursor) {
        let cursor = pagination.next_cursor;
        const collected = [...(data as unknown[])];
        for (let page = 0; page < MAX_PAGES && cursor; page++) {
          const next = (await sdkExecuteCommand<unknown>(
            binding,
            { ...sdkArgs, cursor },
            ctx,
            {
              wait: false,
              bufferBinary: true,
              ...(opts.signal ? { signal: opts.signal } : {}),
            },
          )) as { data?: unknown[]; pagination?: ExecuteResult["pagination"] };
          collected.push(...(next?.data ?? []));
          pagination = next?.pagination;
          cursor = pagination?.has_more ? (pagination.next_cursor ?? "") : "";
        }
        data = collected;
      }

      shapingSample = data;
      const unknownShapeFields = [
        ...(opts.filters ?? []).map(filterField),
        ...(opts.sort ? [sortField(opts.sort)] : []),
      ].filter((field) => unknownColumnNames(data, [field]).length > 0);
      if (unknownShapeFields.length > 0) {
        return err(
          spec.command,
          0,
          `unknown ${unknownShapeFields.length === 1 ? "field" : "fields"} ` +
            `${unknownShapeFields.map((f) => `\`${f}\``).join(", ")} ` +
            `in --filter/--sort. Available: ${availableColumnNames(data).join(", ")}`,
        );
      }

      if (Array.isArray(data)) {
        if (opts.filters?.length) data = applyFilters(data, opts.filters);
        if (defaultComputerFilter) {
          data = keepActiveComputers(data as unknown[], Date.now());
        }
        if (opts.sort) data = applySort(data as unknown[], opts.sort);
        shaped = shapes;
      }
    }

    const unknownColumns = unknownColumnNames(
      shapingSample ?? data,
      opts.columns,
    );
    if (unknownColumns.length > 0) {
      return err(
        spec.command,
        0,
        `unknown ${unknownColumns.length === 1 ? "column" : "columns"} ` +
          `${unknownColumns.map((c) => `\`${c}\``).join(", ")}. ` +
          `Available: ${availableColumnNames(shapingSample ?? data).join(", ")}`,
      );
    }

    const renderOptions: RenderOptions = {
      ...(opts.columns ? { columns: opts.columns } : {}),
      ...(opts.color !== undefined ? { color: opts.color } : {}),
    };
    return {
      ok: true,
      command: spec.command,
      status: spec.responseKind === "created" ? 201 : 200,
      data,
      ...(pagination ? { pagination } : {}),
      ...(pageHintFor(pagination, opts, shaped)
        ? { pageHint: pageHintFor(pagination, opts, shaped) as string }
        : {}),
      rendered: render(data, spec, mode, renderOptions),
    };
  } catch (e) {

    if (e instanceof IdaptError && e.status >= 400) {
      return err(spec.command, e.status, e.message, e);
    }
    throw e;
  }
}

const MAX_PAGES = 200;

function pageHintFor(
  pagination: ExecuteResult["pagination"],
  opts: ExecuteOptions,
  shaped = false,
): string | undefined {
  if (!pagination?.has_more || !pagination.next_cursor) return undefined;
  if (opts.fetchAllPages) return undefined;

  if (shaped) {
    return (
      "Filtered and sorted within this page only, because --limit or --cursor " +
      "bounded the query. Drop them (or pass --all) to shape the whole list."
    );
  }
  return `More results available. Next page: --cursor ${pagination.next_cursor}  (or --all)`;
}
