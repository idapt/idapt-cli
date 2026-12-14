

import { reconcileToV1 } from "@idapt/api-contracts/v1/agent-grammar";

export {
  reconcileToV1,
  VERB_OVERRIDES,
} from "@idapt/api-contracts/v1/agent-grammar";

export const COLLAPSED_OPS: Record<string, string> = {
  "computer terminal-list": "list",
  "computer terminal-run": "run",
  "computer terminal-capture": "capture",
  "computer terminal-send-keys": "send",
  "computer terminal-kill": "kill",
  "computer terminal-rename": "rename",
  "computer file-read": "read",
  "computer file-write": "write",
  "computer file-edit": "edit",
  "computer file-delete": "delete",
  "computer file-mkdir": "mkdir",
  "computer file-move": "move",
  "computer file-list": "list",
  "computer file-stat": "stat",
  "computer file-grep": "grep",
  "computer file-find": "find",
};

export const ARG_ALIASES: Record<string, string[]> = {

  agent: ["agent_id"],
  q: ["query", "search", "term"],
  content: ["text", "body", "message"],
  compose_text: ["compose"],
};

export const PATH_PARAM_ALIASES: Record<string, string[]> = {
  id: [
    "id",
    "resource_id",
    "file_id",
    "computer_id",
    "agent_id",
    "chat_id",
    "workspace_id",
    "trigger_id",
    "hook_id",
    "notification_id",

    "operation_id",

    "name",
    "path",

    "computer",
  ],
  app_id: ["app_id", "app_name", "app"],
  username: ["username", "user"],
  credential_id: ["credential_id", "credential"],

  folderId: ["folder_id", "folderId", "folder", "name"],
};

const ARG_RENAMES: Record<string, Record<string, string>> = {

  "search query": { query: "q" },

  "inference image": {
    path: "output_path",
    image_references: "reference_image_paths",
  },
  "inference video": {
    path: "output_path",
    image_references: "reference_image_paths",
    video_reference: "video_reference_path",
  },

  "inference speech": {
    path: "output_path",
  },

  "inference music": {
    path: "output_path",
  },

  "drive update": {
    new_name: "name",
  },

  "agent update": {
    new_name: "name",
  },
  "computer update": {
    new_name: "name",
  },

  "computer upload": {
    file_path: "path",
    source_path: "drive_source",
  },
  "computer download-to-drive": {
    file_path: "path",
    destination_path: "drive_destination",
  },

  "inference embed": {
    inputs: "input",
  },
  "hook history": {
    agent_id: "agent",
  },
  "container logs": {
    tail: "lines",
  },
  "service search": {
    query: "q",
  },
};

const RESOLVED_FIELD_TO_V1: Record<string, string> = {
  resolved_file_id: "id",
  resolved_folder_id: "id",
  resolved_computer: "id",
  resolved_agent: "id",
  resolved_script: "id",
  resolved_source_id: "source_id",
  resolved_credential_ids: "credentials",
  resolved_parent_id: "parent_id",

  resolved_new_parent_id: "parent_id",
  resolved_workspace_id: "workspace_id",
};

function base64ToUtf8(b64: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(b64, "base64").toString("utf-8");
  }
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function toSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

export function mapArgsToV1(
  path: string,
  pathParams: readonly string[],
  args: Record<string, unknown>,

  declaredKeys?: Iterable<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[toSnake(k)] = v;

  const declared = declaredKeys ? new Set(declaredKeys) : undefined;

  const reconciled = reconcileToV1(path);

  if (reconciled === "drive update" || reconciled === "drive upload") {
    if (typeof out.content_b64 === "string" && out.content === undefined) {
      out.content = base64ToUtf8(out.content_b64);
    }
    delete out.content_b64;
  }

  const op = COLLAPSED_OPS[path];
  if (op && out.op === undefined) out.op = op;

  if (reconciled === "notification update" && path === "notification read") {
    if (out.is_read === undefined) out.is_read = true;
  }

  if (
    path === "drive create" &&
    out.file === undefined &&
    out.content !== undefined &&
    out.content !== null
  ) {

    const target = String(out.path ?? out.name ?? "untitled.txt");
    const filename = target.split("/").pop() || target;
    const body =
      typeof out.content === "string"
        ? out.content
        : JSON.stringify(out.content, null, 2);
    out.file = new File([body], filename, { type: "text/plain" });
    delete out.content;
    delete out.path;
  }

  if (
    path === "drive create-folder" &&
    out.name === undefined &&
    typeof out.path === "string"
  ) {
    const target = out.path;
    out.name = target.split("/").pop() || target;
    delete out.path;
  }

  const resolvedParent = out.resolved_parent_id;
  for (const [from, to] of Object.entries(RESOLVED_FIELD_TO_V1)) {
    const val = out[from];
    if (val === undefined) continue;
    delete out[from];

    if (to === "workspace_id" && resolvedParent != null) continue;
    if (val !== null && out[to] === undefined) out[to] = val;
  }

  for (const key of Object.keys(out)) {
    if (key.toLowerCase().startsWith("resolved_")) delete out[key];
  }

  for (const param of pathParams) {
    if (out[param] !== undefined) continue;

    let aliases = PATH_PARAM_ALIASES[param] ?? [param, toSnake(param)];

    if (param === "id" && !path.startsWith("workspace ")) {
      aliases = aliases.filter((a) => a !== "workspace_id");
    }
    for (const alias of aliases) {
      if (out[alias] !== undefined) {
        out[param] = out[alias];

        if (alias !== param && !declared?.has(alias)) delete out[alias];
        break;
      }
    }
  }

  const renames = ARG_RENAMES[reconciled];
  if (renames) {
    for (const [from, to] of Object.entries(renames)) {
      if (out[from] !== undefined && out[to] === undefined) {
        out[to] = out[from];
        delete out[from];
      }
    }
  }
  return out;
}
