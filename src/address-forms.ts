

export const ADDRESS_BY_RESOURCE: Readonly<Record<string, string>> = {
  agent: "the agent's name in this workspace, or its 26-char id (`agent list`)",
  automation: "the automation's name, or its 26-char id (`automation list`)",
  chat: "the chat's title or its 26-char id (`chat list`)",
  computer: "the computer's name, or its 26-char id (`computer list`)",

  connections:
    "a CREDENTIAL id or name from `credential list`: there is no `connections list`",
  container: "the container's name, slug or 26-char id (`container list`)",
  credential: "the credential's name or its 26-char id (`credential list`)",
  "credential-binding": "the binding's 26-char id (`credential-binding list`)",
  "custom-models": "the model's 26-char id (`custom-models list`)",
  drive:
    "a workspace-relative path such as 'Documents/report.md', or the file's 26-char id",
  "help-center": "the article's slug, as printed by `help-center list`",
  hook: "the hook's name or its 26-char id (`hook list`)",
  knowledge: "the note's exact title (unique per workspace), or its 26-char id",
  models:
    "the catalog model id, e.g. 'anthropic/claude-sonnet-4' (`models list`)",
  notification: "the notification's 26-char id (`notification list`)",
  operation:
    "the operation id (`op_…`) returned by the call that started the work",
  "provider-endpoint": "the endpoint's 26-char id (`provider-endpoint list`)",
  service: "the service's slug, e.g. 'github' or 'api.github.com'",
  skill: "the skill's name or its 26-char id (`skill list`)",
  "skill-pack": "the pack's name or its 26-char id (`skill-pack list`)",
  team: "the member's 26-char id (`team list`)",
};

export const ADDRESS_BY_PARAM: Readonly<Record<string, string>> = {
  "automation.runId": "the run's 26-char id (`automation runs`)",
  "computer.ollama_id": "an Ollama model id, e.g. 'llama3.2:3b'",
  "computer.operation_id":
    "an operation id (`op_…`) from a local-inference install",
  "computer.username": "the Linux username inside the computer",
  "knowledge.folderId": "the folder's 26-char id (`knowledge folder-list`)",
  "knowledge.title": "the note's exact title",
};

export function addressFormFor(
  resource: string | undefined,
  param: string,
): string {
  const byParam = resource
    ? ADDRESS_BY_PARAM[`${resource}.${param}`]
    : undefined;
  if (byParam) return byParam;

  const byResource = resource ? ADDRESS_BY_RESOURCE[resource] : undefined;
  if (byResource) return byResource;
  return "its 26-char id (every `list` verb prints it)";
}
