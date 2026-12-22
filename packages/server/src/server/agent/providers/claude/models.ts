import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "pino";

import type { AgentModelDefinition } from "../../agent-sdk-types.js";
import {
  buildClaudeThinkingOptions,
  CLAUDE_DEFAULT_THINKING_OPTION_ID,
  getClaudeCustomModelThinkingOptions,
  getClaudeManifestModels,
  isClaudeEffortLevel,
  normalizeClaudeManifestModelId,
  normalizeClaudeRuntimeModelId as normalizeClaudeManifestRuntimeModelId,
  supportsIndependentClaudeUltracode,
  type ClaudeEffortLevel,
} from "./model-manifest.js";

const CLAUDE_GENERIC_MODEL_ALIASES = new Set([
  "default",
  "best",
  "opus",
  "sonnet",
  "haiku",
  "mythos",
  "fable",
  "opusplan",
]);

const CLAUDE_GENERIC_DISPLAY_NAMES = new Set([
  "default",
  "default (recommended)",
  "recommended",
  "best",
  "opus",
  "sonnet",
  "haiku",
  "mythos",
  "fable",
  "opusplan",
]);

interface DiscoveredClaudeModelCapabilities {
  supportsFastMode: boolean;
  supportsUltracode: boolean;
  contextWindowMaxTokens?: number;
}

const discoveredClaudeModelCapabilities = new Map<string, DiscoveredClaudeModelCapabilities>();

export function claudeDiscoveredModelSupportsFastMode(modelId: string | null | undefined): boolean {
  const key = typeof modelId === "string" ? modelId.trim() : "";
  return key.length > 0 && discoveredClaudeModelCapabilities.get(key)?.supportsFastMode === true;
}

export function claudeDiscoveredModelSupportsUltracode(modelId: string | null | undefined): boolean {
  const key = typeof modelId === "string" ? modelId.trim() : "";
  return key.length > 0 && discoveredClaudeModelCapabilities.get(key)?.supportsUltracode === true;
}

export function resetDiscoveredClaudeModelCapabilitiesForTest(): void {
  discoveredClaudeModelCapabilities.clear();
}

function isGenericClaudeAlias(id: string): boolean {
  const base = id.toLowerCase().replace(/\[1m\]$/, "");
  return CLAUDE_GENERIC_MODEL_ALIASES.has(base);
}

function formatDiscoveredClaudeModelLabel(id: string, displayName: string | undefined): string {
  const trimmedDisplay = typeof displayName === "string" ? displayName.trim() : "";
  if (trimmedDisplay && !CLAUDE_GENERIC_DISPLAY_NAMES.has(trimmedDisplay.toLowerCase())) {
    return trimmedDisplay;
  }
  const hasOneMillion = id.toLowerCase().endsWith("[1m]");
  const withoutSuffix = hasOneMillion ? id.slice(0, -4) : id;
  const match = withoutSuffix.match(
    /^claude-(mythos|fable|opus|sonnet|haiku)-(\d+)(?:[-.](\d+))?(?:-\d{8})?$/i,
  );
  if (match) {
    const family = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
    const version = match[3] ? `${match[2]}.${match[3]}` : match[2];
    return `${family} ${version}${hasOneMillion ? " 1M" : ""}`;
  }
  return id;
}

function inferDiscoveredContextWindowMaxTokens(
  id: string,
  description: string,
): number | undefined {
  if (id.toLowerCase().endsWith("[1m]") || /\b1m\b/i.test(description)) {
    return 1_000_000;
  }
  if (/^claude-(?:mythos|fable|opus|sonnet|haiku)-(?:[5-9]|\d{2,})(?:[-.]|$)/i.test(id)) {
    return 1_000_000;
  }
  return undefined;
}

function resolveDiscoveredDefaultEffort(
  effortLevels: readonly ClaudeEffortLevel[],
): ClaudeEffortLevel {
  if (effortLevels.includes("xhigh") && effortLevels.includes("medium")) {
    return "medium";
  }
  if (effortLevels.includes(CLAUDE_DEFAULT_THINKING_OPTION_ID)) {
    return CLAUDE_DEFAULT_THINKING_OPTION_ID;
  }
  return effortLevels[0] ?? CLAUDE_DEFAULT_THINKING_OPTION_ID;
}

export function buildDiscoveredClaudeModels(
  advertisedModels: readonly ModelInfo[],
  claudeCodeVersion?: string,
): { models: AgentModelDefinition[]; defaultModelId: string | null } {
  const byId = new Map<
    string,
    {
      definition: AgentModelDefinition;
      effortCount: number;
      supportsFastMode: boolean;
      supportsUltracode: boolean;
    }
  >();
  let defaultModelId: string | null = null;

  for (const advertised of advertisedModels) {
    const rawId = (advertised.resolvedModel ?? advertised.value)?.trim() ?? "";
    if (!rawId || CLAUDE_PLACEHOLDER_MODEL_IDS.has(rawId) || isGenericClaudeAlias(rawId)) {
      continue;
    }
    // Curated manifest entries are owned by CLAUDE_MODEL_MANIFEST (including version/discovery gates).
    if (normalizeClaudeManifestRuntimeModelId(rawId) !== null) {
      continue;
    }

    if (advertised.value?.trim().toLowerCase() === "default") {
      defaultModelId = rawId;
    }

    const label = formatDiscoveredClaudeModelLabel(rawId, advertised.displayName);
    const description =
      (typeof advertised.description === "string" && advertised.description.trim()) ||
      `${label} · Discovered from Claude Code`;
    const contextWindowMaxTokens = inferDiscoveredContextWindowMaxTokens(rawId, description);

    const rawEfforts = Array.isArray(advertised.supportedEffortLevels)
      ? advertised.supportedEffortLevels.filter(isClaudeEffortLevel)
      : [];
    const uniqueEfforts = [...new Set(rawEfforts)];
    let thinkingOptions: AgentModelDefinition["thinkingOptions"];
    let defaultThinkingOptionId: string | undefined;
    if (advertised.supportsEffort === false) {
      thinkingOptions = undefined;
    } else if (uniqueEfforts.length > 0) {
      defaultThinkingOptionId = resolveDiscoveredDefaultEffort(uniqueEfforts);
      thinkingOptions = buildClaudeThinkingOptions(
        uniqueEfforts,
        false,
        resolveDiscoveredDefaultEffort(uniqueEfforts),
        supportsIndependentClaudeUltracode(claudeCodeVersion),
      );
    } else {
      thinkingOptions = getClaudeCustomModelThinkingOptions();
      defaultThinkingOptionId = CLAUDE_DEFAULT_THINKING_OPTION_ID;
    }

    const supportsFastMode = advertised.supportsFastMode === true;
    const supportsUltracode = uniqueEfforts.includes("xhigh");
    const definition: AgentModelDefinition = {
      provider: "claude",
      id: rawId,
      label,
      description,
      ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
      ...(thinkingOptions ? { thinkingOptions, defaultThinkingOptionId } : {}),
    };

    const existing = byId.get(rawId);
    if (!existing) {
      byId.set(rawId, {
        definition,
        effortCount: uniqueEfforts.length,
        supportsFastMode,
        supportsUltracode,
      });
    } else {
      const mergedSupportsFastMode = existing.supportsFastMode || supportsFastMode;
      const mergedSupportsUltracode = existing.supportsUltracode || supportsUltracode;
      const pickNew =
        uniqueEfforts.length > existing.effortCount ||
        (existing.definition.label === rawId && definition.label !== rawId);
      const chosen = pickNew ? definition : existing.definition;
      byId.set(rawId, {
        definition: {
          ...chosen,
          contextWindowMaxTokens:
            chosen.contextWindowMaxTokens ?? existing.definition.contextWindowMaxTokens,
        },
        effortCount: Math.max(existing.effortCount, uniqueEfforts.length),
        supportsFastMode: mergedSupportsFastMode,
        supportsUltracode: mergedSupportsUltracode,
      });
    }
  }

  const models: AgentModelDefinition[] = [];
  for (const [id, entry] of byId) {
    discoveredClaudeModelCapabilities.set(id, {
      supportsFastMode: entry.supportsFastMode,
      supportsUltracode: entry.supportsUltracode,
      contextWindowMaxTokens: entry.definition.contextWindowMaxTokens,
    });
    models.push(entry.definition);
  }

  return { models, defaultModelId };
}

const CLAUDE_SETTINGS_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

export function getClaudeModels(claudeCodeVersion?: string): AgentModelDefinition[] {
  return getClaudeManifestModels(claudeCodeVersion);
}

export function resolveConfiguredClaudeModel(model: AgentModelDefinition): AgentModelDefinition {
  if (model.thinkingOptions !== undefined) return model;

  const manifestModelId = normalizeClaudeManifestModelId(model.id);
  const manifestModel = manifestModelId
    ? getClaudeModels().find((candidate) => candidate.id === manifestModelId)
    : undefined;
  if (manifestModel) {
    return manifestModel.thinkingOptions
      ? { ...model, thinkingOptions: manifestModel.thinkingOptions }
      : model;
  }
  return { ...model, thinkingOptions: getClaudeCustomModelThinkingOptions() };
}

export function findClaudeModel(
  modelId: string | null | undefined,
): AgentModelDefinition | undefined {
  const normalizedModelId = normalizeClaudeRuntimeModelId(modelId);
  if (!normalizedModelId) {
    return undefined;
  }
  return getClaudeModels().find((model) => model.id === normalizedModelId);
}

export function getClaudeContextWindowMaxTokens(
  modelId: string | null | undefined,
): number | undefined {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (trimmed.toLowerCase().endsWith("[1m]")) {
    return 1_000_000;
  }
  return (
    findClaudeModel(modelId)?.contextWindowMaxTokens ??
    (trimmed ? discoveredClaudeModelCapabilities.get(trimmed)?.contextWindowMaxTokens : undefined)
  );
}

export async function getClaudeModelsWithSettings(
  logger: Logger,
  configDir: string,
  claudeCodeVersion?: string,
  discoveredModelIds: ReadonlySet<string> = new Set(),
  advertisedModels: readonly ModelInfo[] = [],
): Promise<AgentModelDefinition[]> {
  const hardcodedModels = getClaudeManifestModels(claudeCodeVersion, discoveredModelIds);
  const discovered = buildDiscoveredClaudeModels(advertisedModels, claudeCodeVersion);
  const settingsModels = await readClaudeSettingsModels(logger, configDir);

  if (discovered.models.length === 0 && settingsModels.length === 0) {
    return hardcodedModels;
  }

  const models: AgentModelDefinition[] = [];
  const seenIds = new Set<string>();
  const promoteDiscoveredDefault = discovered.defaultModelId !== null;

  for (const discoveredModel of discovered.models) {
    seenIds.add(discoveredModel.id);
    models.push(
      promoteDiscoveredDefault && discoveredModel.id === discovered.defaultModelId
        ? { ...discoveredModel, isDefault: true }
        : discoveredModel,
    );
  }

  for (const manifestModel of hardcodedModels) {
    if (seenIds.has(manifestModel.id)) continue;
    seenIds.add(manifestModel.id);
    if (promoteDiscoveredDefault && manifestModel.isDefault) {
      const { isDefault: _removed, ...rest } = manifestModel;
      models.push(rest);
    } else {
      models.push(manifestModel);
    }
  }

  for (const model of settingsModels) {
    const existingIndex = models.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex !== -1) {
      const existing = models[existingIndex];
      if (existing?.isSelectable === false) {
        models[existingIndex] = { ...existing, ...model, isSelectable: true };
      }
      continue;
    }
    const manifestModel = getClaudeModels(claudeCodeVersion).find(
      (candidate) => candidate.id === model.id,
    );
    models.push(resolveConfiguredClaudeModel({ ...manifestModel, ...model }));
  }

  return models;
}

async function readClaudeSettingsModels(
  logger: Logger,
  configDir: string,
): Promise<AgentModelDefinition[]> {
  const settingsPath = path.join(configDir, "settings.json");

  let parsed: unknown;
  try {
    const rawSettings = await fs.readFile(settingsPath, "utf8");
    parsed = JSON.parse(rawSettings);
  } catch (error) {
    logger.debug({ err: error, settingsPath }, "Failed to read Claude settings models");
    return [];
  }

  if (!isRecord(parsed)) {
    logger.debug({ settingsPath }, "Claude settings.json is not an object");
    return [];
  }

  const models: AgentModelDefinition[] = [];
  addSettingsModel(models, parsed.model, "model");

  const env = parsed.env;
  if (env === undefined) {
    return models;
  }
  if (!isRecord(env)) {
    logger.debug({ settingsPath }, "Claude settings.json env is not an object");
    return models;
  }

  for (const envKey of CLAUDE_SETTINGS_MODEL_ENV_KEYS) {
    addSettingsModel(models, env[envKey], `env.${envKey}`);
  }

  return models;
}

function addSettingsModel(
  models: AgentModelDefinition[],
  value: unknown,
  settingsKey: string,
): void {
  if (typeof value !== "string") {
    return;
  }

  const id = value.trim();
  if (id.length === 0 || models.some((model) => model.id === id)) {
    return;
  }

  models.push({
    provider: "claude",
    id,
    label: id,
    description: `From Claude settings.json ${settingsKey}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a runtime model string (from SDK init message) to a known model ID.
 * Handles the `[1m]` suffix that the SDK appends for 1M context sessions.
 */
export function normalizeClaudeRuntimeModelId(value: string | null | undefined): string | null {
  return normalizeClaudeManifestRuntimeModelId(value);
}

/**
 * Placeholder model values Claude Code writes on frames with no real inference behind them.
 * These are not models and must never be displayed.
 */
const CLAUDE_PLACEHOLDER_MODEL_IDS = new Set(["<synthetic>"]);

/**
 * Resolve a model id observed on a Claude assistant frame, for display.
 *
 * Prefers the manifest-normalized id so equivalent spellings collapse (a dated alias and a
 * gateway prefix are the same model), but falls back to the raw string when the manifest does
 * not know it. The fallback matters: Claude Code is an Anthropic-compatible client, so subagents
 * routinely report models that are not Anthropic's — Z.AI GLM ids via `ANTHROPIC_BASE_URL`
 * (docs/custom-providers.md) among them. Manifest-only resolution would blank the model for
 * exactly those users.
 *
 * A `[1m]` suffix is preserved where it names its own manifest entry. Models such as Fable 5
 * that only have a 1M entry normalize the retired suffixed spelling to the canonical ID.
 *
 * Returns null for placeholders and empty values, meaning "not observed".
 */
export function resolveObservedClaudeModelId(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || CLAUDE_PLACEHOLDER_MODEL_IDS.has(trimmed)) {
    return null;
  }
  return normalizeClaudeManifestRuntimeModelId(trimmed) ?? trimmed;
}
