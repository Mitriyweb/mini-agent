import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load as parseYaml } from 'js-yaml';
import type { AuditConfig, LogLevel, LoggingConfig } from './logging.ts';
import type { CostTrackingConfig, ModelPricing } from './usage-tracker.ts';
import type { SkillsConfig } from './skills.ts';
import type { SystemPromptConfig } from './system-prompt.ts';
import type { RetryConfig, CustomProviderConfig } from '../types/llm.ts';
import { normalizeCustomProviders } from './providers/custom-config.ts';
import type { ReviewConfig } from './review-orchestrator.ts';
import { normalizeQualityGatesConfig, type QualityGatesConfig } from './quality-gates.ts';
import { resolveProfile } from './profiles.ts';
import { resolveSubagentsConfig, validateSubagentsConfig, type SubagentsConfig } from './subagents.ts';
import { PermissionMode } from '../types/permissions.ts';

export type { RetryConfig } from '../types/llm.ts';
export type { PermissionMode } from '../types/permissions.ts';

/**
 * Normalize a user-supplied permission mode. Accepts 'normal', 'bypass',
 * and the Devin-compatible aliases 'yolo' and 'dangerous' (all → 'bypass').
 * Empty/undefined resolves to 'normal'; anything else is rejected.
 */
export const normalizePermissionMode = (value: unknown): PermissionMode => {
  if (value === undefined || value === null || value === '') return PermissionMode.NORMAL;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'normal') return PermissionMode.NORMAL;
  if (normalized === 'bypass' || normalized === 'yolo' || normalized === 'dangerous') return PermissionMode.BYPASS;
  throw new Error(`permission_mode must be "normal" or "bypass" (aliases: yolo, dangerous), got: ${value}`);
};

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  enabled: true,
  maxAttempts: 3,
  initialDelayMs: 1000,
  backoffFactor: 2,
  maxDelayMs: 30000,
};

const assertOptionalBoolean = (value: unknown, field: string): void => {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${field} must be a boolean (true/false), got: ${typeof value} (${value})`);
  }
};

const assertOptionalString = (value: unknown, field: string): void => {
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`${field} must be a string, got: ${typeof value}`);
  }
};

const assertOptionalInt = (value: unknown, field: string, min: number): void => {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    const label = min === 1 ? 'a positive integer >= 1' : `a non-negative integer >= ${min}`;
    throw new Error(`${field} must be ${label}, got: ${value}`);
  }
};

const assertOptionalFiniteNumber = (value: unknown, field: string, min: number): void => {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new Error(`${field} must be a finite number >= ${min}, got: ${value}`);
  }
};

export const validateRetryConfig = (config: Partial<RetryConfig>): void => {
  assertOptionalBoolean(config.enabled, 'retry.enabled');
  assertOptionalInt(config.maxAttempts, 'retry.maxAttempts', 1);
  assertOptionalInt(config.initialDelayMs, 'retry.initialDelayMs', 0);
  assertOptionalFiniteNumber(config.backoffFactor, 'retry.backoffFactor', 1);
  assertOptionalInt(config.maxDelayMs, 'retry.maxDelayMs', 0);

  if (
    config.maxDelayMs !== undefined &&
    config.initialDelayMs !== undefined &&
    config.maxDelayMs < config.initialDelayMs
  ) {
    throw new Error(`retry.maxDelayMs (${config.maxDelayMs}) cannot be less than retry.initialDelayMs (${config.initialDelayMs})`);
  }
};

export const validateAuditConfig = (config: Partial<AuditConfig>): void => {
  assertOptionalBoolean(config.enabled, 'audit.enabled');
  assertOptionalString(config.filePath, 'audit.filePath');
};

export const validateReviewConfig = (config: Partial<ReviewConfig>): void => {
  if (config.enabled === true && !config.authorizedProvider) {
    throw new Error('review.authorizedProvider must be configured when review is enabled');
  }
  assertOptionalString(config.authorizedProvider, 'review.authorizedProvider');
  if (config.authorizedProvider && config.authorizedProvider.trim().length === 0) {
    throw new Error('review.authorizedProvider cannot be an empty string');
  }
  assertOptionalInt(config.retries?.maxAttempts, 'review.retries.maxAttempts', 1);
  assertOptionalInt(config.retries?.initialDelayMs, 'review.retries.initialDelayMs', 0);
  assertOptionalFiniteNumber(config.retries?.backoffFactor, 'review.retries.backoffFactor', 1);
};

export interface Config {
  PROVIDER?: string;
  API_KEY?: string;
  MODEL?: string;
  BASE_URL?: string;
  FALLBACK_MODELS?: string[];
}

export const getConfig = (): Config => {
  return {
    PROVIDER: process.env.PROVIDER,
    API_KEY: process.env.OPENAI_API_KEY ?? process.env.ANTHROPIC_API_KEY,
    MODEL: process.env.MODEL,
    BASE_URL: process.env.OPENAI_BASE_URL,
    FALLBACK_MODELS: [],
  };
};

export interface FileLoggingConfig {
  level?: LogLevel;
  filePath?: string;
}

export interface FileAuditConfig {
  enabled?: boolean;
  filePath?: string;
}

export interface FileCostTrackingConfig {
  enabled?: boolean;
  currency?: string;
  pricing?: ModelPricing;
  models?: Record<string, ModelPricing>;
}

export interface FileSkillsConfig {
  enabled?: boolean;
  allow?: string[];
  deny?: string[];
}

export interface FileSystemPromptConfig {
  enabled?: boolean;
  path?: string;
}

export interface FileExternalReviewConfig {
  enabled?: boolean;
  authorized_provider?: string;
  authorizedProvider?: string;
  retries?: {
    maxAttempts?: number;
    initialDelayMs?: number;
    backoffFactor?: number;
  };
}

export interface FileSubagentsConfig {
  enabled?: boolean;
  maxConcurrency?: number;
  max_concurrency?: number;
  maxSteps?: number;
  max_steps?: number;
  allowNested?: boolean;
  allow_nested?: boolean;
}

export interface FileConfigSchema {
  logging?: FileLoggingConfig;
  audit?: FileAuditConfig;
  cost_tracking?: FileCostTrackingConfig;
  costTracking?: FileCostTrackingConfig;
  skills?: FileSkillsConfig;
  system_prompt?: FileSystemPromptConfig;
  systemPrompt?: FileSystemPromptConfig;
  provider?: string;
  model?: string;
  url?: string;
  baseURL?: string;
  max_steps?: number;
  maxSteps?: number;
  auto_approve?: boolean;
  autoApprove?: boolean;
  permission_mode?: string;
  permissionMode?: string;
  quality_gates?: unknown;
  qualityGates?: unknown;
  retry?: Partial<RetryConfig>;
  external_review?: FileExternalReviewConfig;
  externalReview?: FileExternalReviewConfig;
  subagents?: FileSubagentsConfig;
  providers?: Record<string, unknown>;
}

export interface PartialAgentConfig {
  logging?: Partial<LoggingConfig>;
  audit?: Partial<AuditConfig>;
  costTracking?: Partial<CostTrackingConfig>;
  skills?: Partial<SkillsConfig>;
  systemPrompt?: Partial<SystemPromptConfig>;
  retry?: Partial<RetryConfig>;
  review?: Partial<ReviewConfig>;
  provider?: string;
  model?: string;
  baseURL?: string;
  maxSteps?: number;
  autoApprove?: boolean;
  permissionMode?: string;
  qualityGates?: QualityGatesConfig;
  subagents?: Partial<SubagentsConfig>;
  configPath?: string;
  /** Optional profile name to apply as additive preset overrides. */
  profile?: string;
}

export interface AgentResolvedConfig {
  logging: LoggingConfig;
  audit: AuditConfig;
  costTracking: CostTrackingConfig;
  skills: SkillsConfig;
  systemPrompt: SystemPromptConfig;
  retry: RetryConfig;
  review: ReviewConfig;
  provider?: string;
  model?: string;
  baseURL?: string;
  maxSteps?: number;
  autoApprove?: boolean;
  permissionMode: PermissionMode;
  qualityGates: QualityGatesConfig;
  subagents: SubagentsConfig;
  customProviders: Record<string, CustomProviderConfig>;
}

export const CONFIG_FILE_NAMES = [
  'mini-agent.config.yaml',
  'mini-agent.config.yml',
  'mini-agent.config.json',
  '.mini-agentrc.yaml',
  '.mini-agentrc.yml',
  '.mini-agentrc.json',
];

export type ConfigIssueKind = 'parse-error' | 'unrecognized-name';

export interface ConfigIssue {
  kind: ConfigIssueKind;
  /** File that triggered the warning. */
  path: string;
  /** Human-readable explanation, safe to print as-is. */
  message: string;
  /** Copy-pasteable command that fixes the problem. */
  fixCommand: string;
}

const configFixCommand = (layer: 'user' | 'workspace'): string => `mini-agent config --${layer} --force`;

const looksLikeConfigFile = (name: string): boolean =>
  /\.(ya?ml|json)$/i.test(name) && name !== 'package.json' && name !== 'tsconfig.json';

/**
 * Directory that holds the user-level config file.
 * Honors XDG_CONFIG_HOME (when absolute) and falls back to ~/.config.
 */
export const resolveUserConfigDir = (): string => {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config');
  return path.join(base, 'mini-agent');
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Deep-merge two file-config layers. Records merge recursively; arrays and
 * scalars from `override` replace the base value.
 */
export const deepMergeFileConfigs = (
  base: FileConfigSchema,
  override: FileConfigSchema,
): FileConfigSchema => {
  const mergeValues = (baseValue: unknown, overrideValue: unknown): unknown => {
    if (isPlainRecord(baseValue) && isPlainRecord(overrideValue)) {
      const merged: Record<string, unknown> = { ...baseValue };
      for (const [key, value] of Object.entries(overrideValue)) {
        merged[key] = mergeValues(baseValue[key], value);
      }
      return merged;
    }
    return overrideValue;
  };
  return mergeValues(base, override) as FileConfigSchema;
};

const detectStrayUserConfigs = (
  root: string,
  fixCommand: string,
  issues?: ConfigIssue[],
): void => {
  if (!issues) return;
  try {
    const stray = fs
      .readdirSync(root)
      .filter((name) => !CONFIG_FILE_NAMES.includes(name) && looksLikeConfigFile(name))
      .map((name) => path.join(root, name))
      .filter((file) => {
        try {
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      });

    const target = path.join(root, 'mini-agent.config.yaml');
    for (const file of stray) {
      issues.push({
        kind: 'unrecognized-name',
        path: file,
        message: `Found '${file}' but mini-agent reads only ${CONFIG_FILE_NAMES.join(', ')} in this directory. This file is not applied.`,
        fixCommand:
          stray.length === 1
            ? `mv "${file}" "${target}"`
            : `${fixCommand} (or rename '${path.basename(file)}' to 'mini-agent.config.yaml')`,
      });
    }
  } catch {
    // Missing/unreadable user config directory: nothing to diagnose.
  }
};

export const loadConfigFile = (
  workspaceRoot?: string,
  explicitPath?: string,
  issues?: ConfigIssue[],
): FileConfigSchema => {
  const root = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const isUserLayer = !explicitPath && root === path.resolve(resolveUserConfigDir());
  const fixCommand = configFixCommand(isUserLayer ? 'user' : 'workspace');

  const candidates = explicitPath
    ? [path.resolve(root, explicitPath)]
    : CONFIG_FILE_NAMES.map((name) => path.join(root, name));

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      return candidate.endsWith('.json')
        ? (JSON.parse(raw) as FileConfigSchema)
        : ((parseYaml(raw) as FileConfigSchema) || {});
    } catch (err) {
      if (explicitPath) {
        throw new Error(`Failed to parse configuration file at '${candidate}': ${err}`);
      }
      issues?.push({
        kind: 'parse-error',
        path: candidate,
        message: `Ignoring '${candidate}': failed to parse (${err instanceof Error ? err.message : String(err)}). Settings in this file are not applied.`,
        fixCommand,
      });
    }
  }

  // A user-level config with a slightly different file name is a common
  // footgun (the file exists but is never read). Point at the exact rename.
  if (isUserLayer) {
    detectStrayUserConfigs(root, fixCommand, issues);
  }

  return {};
};

type ProfileConfigOverrides = Omit<PartialAgentConfig, 'autoApprove' | 'configPath'>;

const readEnvFlagTrue = (name: string): boolean | undefined =>
  process.env[name] !== undefined ? process.env[name] === 'true' : undefined;

const readEnvFlagNotFalse = (name: string): boolean | undefined =>
  process.env[name] !== undefined
    ? process.env[name] !== 'false' && process.env[name] !== '0'
    : undefined;

const readEnvInt = (name: string): number | undefined => {
  const raw = process.env[name];
  return raw !== undefined ? parseInt(raw, 10) : undefined;
};

const resolveLoggingSection = (
  cliOverrides: PartialAgentConfig,
  profileOverrides: ProfileConfigOverrides,
  fileConfig: FileConfigSchema,
): LoggingConfig => {
  const defaultLevel: LogLevel = 'normal';
  const defaultFilePath = path.join(process.cwd(), 'mini-agent.log');
  const envLogLevel = (process.env.MINI_AGENT_LOG_LEVEL || process.env.LOG_LEVEL) as LogLevel | undefined;
  const envLogFile = (process.env.MINI_AGENT_LOG_FILE || process.env.LOG_FILE) || undefined;

  const level: LogLevel =
    cliOverrides.logging?.level ??
    envLogLevel ??
    profileOverrides.logging?.level ??
    fileConfig.logging?.level ??
    defaultLevel;

  const filePath =
    cliOverrides.logging?.filePath ??
    envLogFile ??
    profileOverrides.logging?.filePath ??
    fileConfig.logging?.filePath ??
    (level === 'off' ? undefined : defaultFilePath);

  return { level, filePath };
};

const resolveAuditSection = (
  cliOverrides: PartialAgentConfig,
  fileConfig: FileConfigSchema,
): AuditConfig => {
  const fileAudit = fileConfig.audit;
  validateAuditConfig(fileAudit ?? {});
  validateAuditConfig(cliOverrides.audit ?? {});

  // Audit trail is independent of `logging.level`; disable it explicitly with audit.enabled.
  const enabled =
    cliOverrides.audit?.enabled ??
    readEnvFlagTrue('MINI_AGENT_AUDIT_ENABLED') ??
    fileAudit?.enabled ??
    true;

  const filePath =
    cliOverrides.audit?.filePath ??
    process.env.MINI_AGENT_AUDIT_FILE ??
    fileAudit?.filePath;

  return { enabled, filePath };
};

const resolveCostTrackingSection = (
  cliOverrides: PartialAgentConfig,
  fileConfig: FileConfigSchema,
): CostTrackingConfig => {
  const fileCost = fileConfig.cost_tracking ?? fileConfig.costTracking;
  return {
    enabled:
      cliOverrides.costTracking?.enabled ??
      readEnvFlagTrue('MINI_AGENT_COST_TRACKING') ??
      fileCost?.enabled ??
      false,
    currency: cliOverrides.costTracking?.currency ?? fileCost?.currency ?? 'USD',
    pricing: cliOverrides.costTracking?.pricing ?? fileCost?.pricing,
    models: { ...(fileCost?.models ?? {}), ...(cliOverrides.costTracking?.models ?? {}) },
  };
};

const resolveSkillsSection = (
  cliOverrides: PartialAgentConfig,
  profileOverrides: ProfileConfigOverrides,
  fileConfig: FileConfigSchema,
): SkillsConfig => {
  const fileSkills = fileConfig.skills;
  return {
    enabled:
      cliOverrides.skills?.enabled ??
      readEnvFlagTrue('MINI_AGENT_SKILLS_ENABLED') ??
      profileOverrides.skills?.enabled ??
      fileSkills?.enabled ??
      true,
    allow: cliOverrides.skills?.allow ?? profileOverrides.skills?.allow ?? fileSkills?.allow ?? [],
    deny: cliOverrides.skills?.deny ?? profileOverrides.skills?.deny ?? fileSkills?.deny ?? [],
  };
};

const resolveSystemPromptSection = (
  cliOverrides: PartialAgentConfig,
  profileOverrides: ProfileConfigOverrides,
  fileConfig: FileConfigSchema,
): SystemPromptConfig => {
  const fileSysPrompt = fileConfig.system_prompt ?? fileConfig.systemPrompt;
  return {
    enabled:
      cliOverrides.systemPrompt?.enabled ??
      readEnvFlagTrue('MINI_AGENT_SYSTEM_PROMPT_ENABLED') ??
      profileOverrides.systemPrompt?.enabled ??
      fileSysPrompt?.enabled ??
      true,
    path: cliOverrides.systemPrompt?.path ?? profileOverrides.systemPrompt?.path ?? fileSysPrompt?.path,
  };
};

const resolveRetrySection = (
  cliOverrides: PartialAgentConfig,
  profileOverrides: ProfileConfigOverrides,
  fileConfig: FileConfigSchema,
): RetryConfig => {
  const envRetryEnabled = readEnvFlagNotFalse('MINI_AGENT_RETRY');
  const envRetryAttempts = readEnvInt('MINI_AGENT_RETRY_ATTEMPTS');

  const candidate: Partial<RetryConfig> = {
    ...DEFAULT_RETRY_CONFIG,
    ...(fileConfig.retry ?? {}),
    ...(profileOverrides.retry ?? {}),
    ...(envRetryEnabled !== undefined ? { enabled: envRetryEnabled } : {}),
    ...(envRetryAttempts !== undefined ? { maxAttempts: envRetryAttempts } : {}),
    ...(cliOverrides.retry ?? {}),
  };

  validateRetryConfig(candidate);
  return {
    enabled: candidate.enabled ?? DEFAULT_RETRY_CONFIG.enabled,
    maxAttempts: candidate.maxAttempts ?? DEFAULT_RETRY_CONFIG.maxAttempts,
    initialDelayMs: candidate.initialDelayMs ?? DEFAULT_RETRY_CONFIG.initialDelayMs,
    backoffFactor: candidate.backoffFactor ?? DEFAULT_RETRY_CONFIG.backoffFactor,
    maxDelayMs: candidate.maxDelayMs ?? DEFAULT_RETRY_CONFIG.maxDelayMs,
  };
};

const resolveReviewSection = (
  cliOverrides: PartialAgentConfig,
  fileConfig: FileConfigSchema,
): ReviewConfig => {
  const fileReview = fileConfig.external_review ?? fileConfig.externalReview;
  const envReviewProvider =
    process.env.MINI_AGENT_EXTERNAL_REVIEW_PROVIDER ?? process.env.EXTERNAL_REVIEW_PROVIDER;

  const candidate: Partial<ReviewConfig> = {
    enabled:
      cliOverrides.review?.enabled ??
      readEnvFlagTrue('MINI_AGENT_EXTERNAL_REVIEW') ??
      fileReview?.enabled ??
      false,
    authorizedProvider:
      cliOverrides.review?.authorizedProvider ??
      envReviewProvider ??
      fileReview?.authorizedProvider ??
      fileReview?.authorized_provider,
    retries: cliOverrides.review?.retries ?? fileReview?.retries,
  };

  validateReviewConfig(candidate);
  return {
    enabled: candidate.enabled ?? false,
    authorizedProvider: candidate.authorizedProvider,
    retries: candidate.retries,
  };
};

const resolveSubagentsSection = (
  cliOverrides: PartialAgentConfig,
  profileOverrides: ProfileConfigOverrides,
  fileConfig: FileConfigSchema,
): SubagentsConfig => {
  const fileSubagents = fileConfig.subagents;
  const candidate: Partial<SubagentsConfig> = {
    enabled:
      cliOverrides.subagents?.enabled ??
      readEnvFlagTrue('MINI_AGENT_SUBAGENTS_ENABLED') ??
      profileOverrides.subagents?.enabled ??
      fileSubagents?.enabled ??
      false,
    maxConcurrency:
      cliOverrides.subagents?.maxConcurrency ??
      readEnvInt('MINI_AGENT_SUBAGENTS_MAX_CONCURRENCY') ??
      profileOverrides.subagents?.maxConcurrency ??
      fileSubagents?.maxConcurrency ??
      fileSubagents?.max_concurrency,
    maxSteps:
      cliOverrides.subagents?.maxSteps ??
      readEnvInt('MINI_AGENT_SUBAGENTS_MAX_STEPS') ??
      profileOverrides.subagents?.maxSteps ??
      fileSubagents?.maxSteps ??
      fileSubagents?.max_steps,
    allowNested:
      cliOverrides.subagents?.allowNested ??
      readEnvFlagTrue('MINI_AGENT_SUBAGENTS_ALLOW_NESTED') ??
      profileOverrides.subagents?.allowNested ??
      fileSubagents?.allowNested ??
      fileSubagents?.allow_nested ??
      false,
  };

  validateSubagentsConfig(candidate);
  return resolveSubagentsConfig(candidate);
};

export const resolveAgentConfig = (
  cliOverrides: PartialAgentConfig = {},
  workspaceRoot?: string,
  issues?: ConfigIssue[],
): AgentResolvedConfig => {
  // Precedence: defaults < user file < workspace file < profile < env < CLI.
  const userFileConfig = loadConfigFile(resolveUserConfigDir(), undefined, issues);
  const workspaceFileConfig = loadConfigFile(workspaceRoot, cliOverrides.configPath, issues);
  const fileConfig = deepMergeFileConfigs(userFileConfig, workspaceFileConfig);

  const profileOverrides: ProfileConfigOverrides = cliOverrides.profile
    ? resolveProfile(cliOverrides.profile)
    : {};

  return {
    logging: resolveLoggingSection(cliOverrides, profileOverrides, fileConfig),
    audit: resolveAuditSection(cliOverrides, fileConfig),
    costTracking: resolveCostTrackingSection(cliOverrides, fileConfig),
    skills: resolveSkillsSection(cliOverrides, profileOverrides, fileConfig),
    systemPrompt: resolveSystemPromptSection(cliOverrides, profileOverrides, fileConfig),
    retry: resolveRetrySection(cliOverrides, profileOverrides, fileConfig),
    review: resolveReviewSection(cliOverrides, fileConfig),
    provider: cliOverrides.provider ?? process.env.PROVIDER ?? fileConfig.provider,
    model: cliOverrides.model ?? process.env.MODEL ?? fileConfig.model,
    baseURL: cliOverrides.baseURL ?? process.env.OPENAI_BASE_URL ?? fileConfig.baseURL ?? fileConfig.url,
    maxSteps:
      cliOverrides.maxSteps ??
      profileOverrides.maxSteps ??
      fileConfig.maxSteps ??
      fileConfig.max_steps,
    autoApprove:
      cliOverrides.autoApprove ??
      (process.env.AUTO_APPROVE === 'true' ? true : undefined) ??
      fileConfig.autoApprove ??
      fileConfig.auto_approve,
    permissionMode: normalizePermissionMode(
      cliOverrides.permissionMode ??
        process.env.MINI_AGENT_PERMISSION_MODE ??
        profileOverrides.permissionMode ??
        fileConfig.permission_mode ??
        fileConfig.permissionMode,
    ),
    qualityGates:
      cliOverrides.qualityGates ??
      normalizeQualityGatesConfig(fileConfig.quality_gates ?? fileConfig.qualityGates),
    subagents: resolveSubagentsSection(cliOverrides, profileOverrides, fileConfig),
    customProviders: normalizeCustomProviders(fileConfig.providers),
  };
};
