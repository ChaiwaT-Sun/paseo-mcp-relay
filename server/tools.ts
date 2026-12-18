import type { PaseoAgent, PaseoApi, PaseoWorkspace } from "@getpaseo/client";
import { z } from "zod";

/**
 * Everything a tool may touch. `cancelAgent` comes from the daemon client because the
 * high-level PaseoApi has no cancel method.
 */
export interface ToolBackend {
  paseo: PaseoApi;
  cancelAgent(agentId: string): Promise<void>;
}

export interface ToolContext {
  machineId: string;
  backend: ToolBackend;
  signal: AbortSignal;
}

/** A tool failure with a stable code for the relay. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_LIST_ITEMS = 500;
const MAX_TEXT = 4000;

const id = z.string().trim().min(1);
const prompt = z.string().min(1).max(100_000);

// ---------- argument schemas (strict: unknown keys are rejected) ----------

const profileFields = {
  name: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).optional(),
  mode_id: z.string().trim().min(1).optional(),
  thinking_option_id: z.string().trim().min(1).optional(),
  system_prompt: z.string().max(100_000).optional(),
  notes: z.string().max(10_000).optional(),
  icon: z.string().trim().min(1).optional(),
  color: z.string().trim().min(1).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
};

const argSchemas = {
  list_workspaces: z.object({}).strict(),
  list_agents: z
    .object({ workspace_id: id.optional(), include_archived: z.boolean().optional() })
    .strict(),
  get_agent_status: z.object({ agent_id: id }).strict(),
  get_agent_activity: z
    .object({ agent_id: id, limit: z.number().int().min(1).max(200).optional() })
    .strict(),
  list_profiles: z.object({}).strict(),
  create_agent: z
    .object({
      workspace: id,
      prompt,
      profile: id.optional(),
      title: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
  send_agent_prompt: z
    .object({
      agent_id: id,
      prompt,
      active_turn_behavior: z.enum(["queue", "interrupt", "steer"]).optional(),
    })
    .strict(),
  cancel_agent: z.object({ agent_id: id }).strict(),
  // Relay contract: create_profile {profile: object}; update_profile {profile_id, patch: object}.
  create_profile: z
    .object({
      profile: z.preprocess(
        normalizeProfileKeys,
        z
          .object({
            id: z
              .string()
              .trim()
              .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
              .optional(),
            ...profileFields,
          })
          .strict(),
      ),
    })
    .strict(),
  update_profile: z
    .object({
      profile_id: id,
      patch: z.preprocess(
        normalizeProfileKeys,
        z
          .object({
            name: profileFields.name.optional(),
            provider: profileFields.provider.optional(),
            // null clears an optional field.
            model: profileFields.model.nullable(),
            mode_id: profileFields.mode_id.nullable(),
            thinking_option_id: profileFields.thinking_option_id.nullable(),
            system_prompt: profileFields.system_prompt.nullable(),
            notes: profileFields.notes.nullable(),
            icon: profileFields.icon.nullable(),
            color: profileFields.color.nullable(),
            options: profileFields.options.nullable(),
          })
          .strict(),
      ),
    })
    .strict(),
} as const;

/** Accepts Paseo's camelCase profile field names as aliases of the snake_case ones. */
function normalizeProfileKeys(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const aliases: Record<string, string> = {
    modeId: "mode_id",
    thinkingOptionId: "thinking_option_id",
    systemPrompt: "system_prompt",
  };
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [aliases[key] ?? key, v]));
}

export type ToolName = keyof typeof argSchemas;

/** The only tools this plugin will ever run. Anything else is rejected. */
export const ALLOWED_TOOLS = Object.keys(argSchemas) as ToolName[];

export function isAllowedTool(tool: string): tool is ToolName {
  return Object.prototype.hasOwnProperty.call(argSchemas, tool);
}

// ---------- projections (every item carries machine_id) ----------

function workspaceItem(machineId: string, ws: PaseoWorkspace) {
  return {
    machine_id: machineId,
    id: ws.id,
    name: ws.name ?? null,
    title: ws.title ?? null,
    directory: ws.workspaceDirectory ?? null,
    project: ws.projectDisplayName ?? null,
    project_root: ws.projectRootPath ?? null,
    kind: ws.workspaceKind ?? null,
    branch: ws.branch ?? null,
    status: ws.status ?? null,
    activity_at: ws.activityAt ?? null,
    created_at: ws.createdAt ?? null,
    updated_at: ws.updatedAt ?? null,
  };
}

function agentItem(machineId: string, agent: PaseoAgent) {
  return {
    machine_id: machineId,
    id: agent.id,
    title: agent.title ?? null,
    workspace_id: agent.workspaceId ?? null,
    cwd: agent.cwd ?? null,
    provider: agent.provider,
    model: agent.model ?? null,
    mode_id: agent.currentModeId ?? null,
    status: agent.status,
    running_turn: agent.activeTurn != null,
    pending_permissions: agent.pendingPermissions?.length ?? 0,
    requires_attention: agent.requiresAttention ?? false,
    attention_reason: agent.attentionReason ?? null,
    last_error: agent.lastError ?? null,
    archived: agent.archivedAt != null,
    created_at: agent.createdAt ?? null,
    updated_at: agent.updatedAt ?? null,
    last_user_message_at: agent.lastUserMessageAt ?? null,
  };
}

type Profile = {
  id: string;
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  notes?: string;
  icon?: string;
  color?: string;
  options?: Record<string, unknown>;
  featureValues?: Record<string, unknown>;
  [key: string]: unknown;
};

function profileItem(machineId: string, p: Profile) {
  return {
    machine_id: machineId,
    id: p.id,
    name: p.name,
    provider: p.provider,
    model: p.model ?? null,
    mode_id: p.modeId ?? null,
    thinking_option_id: p.thinkingOptionId ?? null,
    system_prompt: p.systemPrompt ?? null,
    notes: p.notes ?? null,
    icon: p.icon ?? null,
    color: p.color ?? null,
    options: p.options ?? null,
  };
}

function truncate(text: unknown): string | null {
  if (typeof text !== "string") return null;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…[truncated ${text.length - MAX_TEXT} chars]` : text;
}

function activityItem(machineId: string, entry: { item: Record<string, unknown>; timestamp?: string; turnId?: string }) {
  const item = entry.item;
  const type = String(item.type ?? "unknown");
  const out: Record<string, unknown> = {
    machine_id: machineId,
    type,
    timestamp: entry.timestamp ?? null,
    turn_id: entry.turnId ?? null,
  };
  switch (type) {
    case "user_message":
    case "assistant_message":
      out.text = truncate(item.text);
      break;
    case "reasoning":
      break; // Type only; reasoning text is noisy and large.
    case "tool_call":
      out.tool = item.name ?? item.toolName ?? null;
      out.status = item.status ?? null;
      break;
    case "error":
    case "notification":
      out.text = truncate(item.message);
      break;
    case "todo":
      out.items = Array.isArray(item.items) ? item.items : null;
      break;
    default:
      if (typeof item.status === "string") out.status = item.status;
  }
  return out;
}

// ---------- helpers ----------

async function listAllWorkspaces(paseo: PaseoApi): Promise<PaseoWorkspace[]> {
  const all: PaseoWorkspace[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    all.push(...page.entries);
    cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor && all.length < MAX_LIST_ITEMS);
  return all.slice(0, MAX_LIST_ITEMS);
}

async function readProfiles(paseo: PaseoApi): Promise<Profile[]> {
  const { config } = await paseo.config.get();
  return ((config.agentProfiles ?? []) as Profile[]).slice();
}

function findProfile(profiles: Profile[], ref: string): Profile {
  const byId = profiles.find((p) => p.id === ref);
  if (byId) return byId;
  const byName = profiles.filter((p) => p.name.toLowerCase() === ref.toLowerCase());
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new ToolError("ambiguous_profile", `More than one profile is named "${ref}"; use its id`);
  throw new ToolError("profile_not_found", `No profile with id or name "${ref}"`);
}

async function findWorkspace(paseo: PaseoApi, ref: string): Promise<PaseoWorkspace> {
  const all = await listAllWorkspaces(paseo);
  const byId = all.find((w) => w.id === ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const matches = all.filter(
    (w) => w.name?.toLowerCase() === lower || w.title?.toLowerCase() === lower || w.workspaceDirectory === ref,
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new ToolError("ambiguous_workspace", `More than one workspace matches "${ref}"; use its id`);
  throw new ToolError("workspace_not_found", `No workspace with id, name, or directory "${ref}"`);
}

async function requireAgent(paseo: PaseoApi, agentId: string) {
  const handle = paseo.agents.ref(agentId);
  const refreshed = await handle.refresh().catch(() => null);
  const agent = refreshed?.agent ?? handle.current();
  if (!agent) throw new ToolError("agent_not_found", `No agent with id "${agentId}"`);
  return { handle, agent };
}

async function defaultModel(paseo: PaseoApi, provider: string): Promise<string> {
  const result = await paseo.providers.listModels(provider as never);
  const models = result.models ?? [];
  const chosen = models.find((m) => m.isDefault) ?? models[0];
  if (!chosen) throw new ToolError("no_model", `Provider "${provider}" has no models available`);
  return chosen.id;
}

function newProfileId(name: string, existing: Profile[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "profile";
  let candidate = base;
  for (let n = 2; existing.some((p) => p.id === candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

/** Applies snake_case update fields onto a profile; null removes the field. */
function applyProfilePatch(target: Profile, patch: Record<string, unknown>): Profile {
  const map: Record<string, keyof Profile> = {
    name: "name",
    provider: "provider",
    model: "model",
    mode_id: "modeId",
    thinking_option_id: "thinkingOptionId",
    system_prompt: "systemPrompt",
    notes: "notes",
    icon: "icon",
    color: "color",
    options: "options",
  };
  const next: Profile = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const field = map[key];
    if (!field || value === undefined) continue;
    if (value === null) delete next[field];
    else (next as Record<string, unknown>)[field as string] = value;
  }
  return next;
}

// ---------- tool implementations ----------

type Handlers = { [K in ToolName]: (args: z.infer<(typeof argSchemas)[K]>, ctx: ToolContext) => Promise<unknown> };

const handlers: Handlers = {
  async list_workspaces(_args, { machineId, backend }) {
    const items = (await listAllWorkspaces(backend.paseo)).map((w) => workspaceItem(machineId, w));
    return { machine_id: machineId, workspaces: items };
  },

  async list_agents(args, { machineId, backend }) {
    const all: PaseoAgent[] = [];
    let cursor: string | undefined;
    do {
      const page = await backend.paseo.agents.list({
        filter: {
          ...(args.workspace_id ? { workspaceId: args.workspace_id } : {}),
          ...(args.include_archived ? { includeArchived: true } : {}),
        },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      all.push(...page.entries.map((e) => e.agent));
      cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
    } while (cursor && all.length < MAX_LIST_ITEMS);
    return { machine_id: machineId, agents: all.slice(0, MAX_LIST_ITEMS).map((a) => agentItem(machineId, a)) };
  },

  async get_agent_status(args, { machineId, backend }) {
    const { agent } = await requireAgent(backend.paseo, args.agent_id);
    return { machine_id: machineId, agent: agentItem(machineId, agent) };
  },

  async get_agent_activity(args, { machineId, backend }) {
    await requireAgent(backend.paseo, args.agent_id);
    const page = await backend.paseo.agents
      .ref(args.agent_id)
      .timeline.refetch({ direction: "tail", limit: args.limit ?? 20 });
    if (page.error) throw new ToolError("timeline_error", page.error);
    const entries = (page.entries ?? []) as Array<{ item: Record<string, unknown>; timestamp?: string; turnId?: string }>;
    return {
      machine_id: machineId,
      agent_id: args.agent_id,
      has_older: page.hasOlder ?? false,
      items: entries.map((e) => activityItem(machineId, e)),
    };
  },

  async list_profiles(_args, { machineId, backend }) {
    const profiles = await readProfiles(backend.paseo);
    return { machine_id: machineId, profiles: profiles.map((p) => profileItem(machineId, p)) };
  },

  async create_agent(args, { machineId, backend }) {
    const paseo = backend.paseo;
    const workspace = await findWorkspace(paseo, args.workspace);
    let provider = "claude";
    let model: string | undefined;
    let extra: { modeId?: string; thinkingOptionId?: string; options?: Record<string, unknown>; systemPrompt?: string } = {};
    if (args.profile) {
      const profile = findProfile(await readProfiles(paseo), args.profile);
      provider = profile.provider;
      model = profile.model;
      extra = {
        ...(profile.modeId ? { modeId: profile.modeId } : {}),
        ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
        ...(profile.options || profile.featureValues
          ? { options: { ...(profile.featureValues ?? {}), ...(profile.options ?? {}) } }
          : {}),
        ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      };
    }
    model ??= await defaultModel(paseo, provider);
    const handle = await paseo.workspaces.ref(workspace).agents.create({
      config: { provider: `${provider}/${model}`, ...extra } as never,
      prompt: args.prompt,
      ...(args.title ? { title: args.title } : {}),
    });
    const snapshot = handle.current();
    return {
      machine_id: machineId,
      agent: snapshot
        ? agentItem(machineId, snapshot)
        : { machine_id: machineId, id: handle.id, workspace_id: workspace.id, provider, model },
    };
  },

  async send_agent_prompt(args, { machineId, backend }) {
    const { handle } = await requireAgent(backend.paseo, args.agent_id);
    const behavior = args.active_turn_behavior ?? "queue";
    await handle.send(args.prompt, { activeTurnBehavior: behavior });
    return { machine_id: machineId, agent_id: args.agent_id, accepted: true, active_turn_behavior: behavior };
  },

  async cancel_agent(args, { machineId, backend }) {
    await requireAgent(backend.paseo, args.agent_id);
    await backend.cancelAgent(args.agent_id);
    return { machine_id: machineId, agent_id: args.agent_id, canceled: true };
  },

  async create_profile(args, { machineId, backend }) {
    const paseo = backend.paseo;
    const profiles = await readProfiles(paseo);
    const input = args.profile;
    if (input.id && profiles.some((p) => p.id === input.id)) {
      throw new ToolError("profile_exists", `A profile with id "${input.id}" already exists; use update_profile`);
    }
    const { id: requestedId, ...fields } = input;
    const profile = applyProfilePatch(
      { id: requestedId ?? newProfileId(input.name, profiles), name: input.name, provider: input.provider },
      fields,
    );
    const { config } = await paseo.config.patch({ agentProfiles: [...profiles, profile] as never });
    const saved = ((config.agentProfiles ?? []) as Profile[]).find((p) => p.id === profile.id);
    if (!saved) throw new ToolError("profile_not_saved", "The daemon did not persist the new profile");
    return { machine_id: machineId, profile: profileItem(machineId, saved) };
  },

  async update_profile(args, { machineId, backend }) {
    const paseo = backend.paseo;
    const profiles = await readProfiles(paseo);
    const current = findProfile(profiles, args.profile_id);
    const patch = args.patch;
    if (Object.values(patch).every((v) => v === undefined)) {
      throw new ToolError("invalid_args", "update_profile needs at least one field to change");
    }
    const updated = applyProfilePatch(current, patch);
    const next = profiles.map((p) => (p.id === current.id ? updated : p));
    const { config } = await paseo.config.patch({ agentProfiles: next as never });
    const saved = ((config.agentProfiles ?? []) as Profile[]).find((p) => p.id === current.id);
    if (!saved) throw new ToolError("profile_not_saved", "The daemon did not persist the profile update");
    return { machine_id: machineId, profile: profileItem(machineId, saved) };
  },
};

/** Validates and runs one allowed tool. Throws ToolError on any failure. */
export async function runTool(tool: string, rawArgs: unknown, ctx: ToolContext): Promise<unknown> {
  if (!isAllowedTool(tool)) throw new ToolError("tool_not_allowed", `Tool "${tool}" is not allowed on this machine`);
  // The relay strips `machine` before queueing; drop it here too in case an older relay sends it.
  const { machine: _machine, ...args } = (rawArgs ?? {}) as Record<string, unknown>;
  const parsed = argSchemas[tool].safeParse(args);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(args)"}: ${i.message}`).join("; ");
    throw new ToolError("invalid_args", issues);
  }
  const handler = handlers[tool] as (args: unknown, ctx: ToolContext) => Promise<unknown>;
  try {
    return await handler(parsed.data, ctx);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("paseo_error", error instanceof Error ? error.message : String(error));
  }
}

const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  list_workspaces: "List the Paseo workspaces (projects/directories) on this machine.",
  list_agents: "List agents on this machine, optionally only in one workspace and optionally including archived agents.",
  get_agent_status: "Get one agent's current status, provider, model, title and workspace.",
  get_agent_activity:
    "Get an agent's latest timeline items (messages and tool calls), newest last. Message text is cut at 4,000 characters; reasoning is left out.",
  list_profiles: "List the agent profiles (provider, model, mode, system prompt) saved on this machine.",
  create_agent:
    "Start a new agent in a workspace (id, name or directory) with a first prompt. Optional profile (id or name) and title; without a profile it uses Claude with its default model.",
  send_agent_prompt:
    "Send a prompt to an existing agent. active_turn_behavior decides what happens if it is busy: queue (default), interrupt or steer.",
  cancel_agent: "Cancel the agent's running turn. Does not delete or archive the agent.",
  create_profile: "Create an agent profile. The id is derived from the name if omitted.",
  update_profile: "Update an agent profile by id or name. In patch, null clears an optional field. There is no delete.",
};

/** MCP tool definitions sent to the relay on every poll, so Claude sees exactly what this plugin accepts. */
export function toolDefinitions(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return ALLOWED_TOOLS.map((name) => {
    const schema = z.toJSONSchema(argSchemas[name], { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete schema.$schema;
    return { name, description: TOOL_DESCRIPTIONS[name], inputSchema: schema };
  });
}
