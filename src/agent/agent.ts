import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { INSTRUCTIONS } from './instructions.ts';
import { formatCustomizationsPrompt } from './customizations.ts';
import { Workspace } from './workspace.ts';
import { createBashTool } from '../tools/bash.ts';
import { createCheckTool } from '../tools/check.ts';
import { createDeleteTool } from '../tools/delete.ts';
import { createEditTool } from '../tools/edit.ts';
import { createFetchTool } from '../tools/fetch.ts';
import { createGlobTool } from '../tools/glob.ts';
import { createGrepTool } from '../tools/grep.ts';
import { createPatchTool } from '../tools/patch.ts';
import { createReadTool } from '../tools/read.ts';
import { createTodoTool } from '../tools/todo.ts';
import { createOpenspecTool } from '../tools/openspec.ts';
import { createWriteTool } from '../tools/write.ts';
import { createClaudeReviewTool, createCodexReviewTool } from '../tools/cli-review.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { AgentResultStatus, type AgentEvent, type AgentOptions, type AgentResult } from '../types/agent.ts';
import { PermissionMode, type Permissions } from '../types/permissions.ts';
import type { ToolEnvironment } from '../types/tools.ts';
import { Logger, type LogLevel, type LoggingConfig, AuditLogger } from './logging.ts';
import { UsageTracker, type CostTrackingConfig } from './usage-tracker.ts';
import { filterSkills } from './skills.ts';
import { resolveSystemPrompt } from './system-prompt.ts';
import { executeQualityGates, formatQualityGateResults, hasRequiredGateFailure, skippedQualityGateResults, type QualityGateResult } from './quality-gates.ts';
import { ReviewOrchestrator, type ReviewConfig } from './review-orchestrator.ts';
import { executeReview, MalformedReviewResponseError } from './review-provider.ts';
import { createProvider } from './llm.ts';
import { defaultProviderRegistry } from './providers/registry.ts';
import { ReviewVerdict, ReviewResultStatus, BaselineType, ExecutionStatus } from './review-types.ts';
import {
  createDelegateTool,
  createReadOnlyRegistry,
  serializeApprovals,
  MAX_SUBAGENT_DEPTH,
  type ChildRunner,
} from './subagents.ts';

const MAX_RESULT_CHARS = 60_000;
const LOG_RESULT_CHARS = 4_000;
const EMPTY_REPLY = '(Agent finished without a text response.)';

export const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error === null || error === undefined) return '';
  return `${error}`;
};

export const renderToolResult = (value: unknown, maxChars = MAX_RESULT_CHARS): string => {
  const isText = typeof value === 'string';
  const serialized = isText ? (value as string) : JSON.stringify(value, null, 2);
  if (serialized.length <= maxChars) return serialized;
  const truncated = serialized.slice(0, maxChars);
  return `${truncated}\n...[tool result truncated by harness]`;
};

export const partText = (part: any): string => {
  if (typeof part === 'string') return part;
  return part?.text ?? '';
};

export const messageText = (message: any): string => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.map(partText);
  return parts.join('');
};

export const resultStatus = (rendered: string): AgentResultStatus => {
  if (rendered.startsWith('ERROR:')) return AgentResultStatus.ERROR;
  if (rendered.startsWith('DENIED:')) return AgentResultStatus.DENIED;
  return AgentResultStatus.OK;
};

export const parseToolArgs = (argsText: string): Record<string, any> | null => {
  try {
    const args = JSON.parse(argsText);
    if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
      return args;
    }
    return null;
  } catch {
    return null;
  }
};

export const createBuiltInRegistry = (env: ToolEnvironment): ToolRegistry => {
  const registry = new ToolRegistry();
  registry.register(createReadTool(env));
  registry.register(createWriteTool(env));
  registry.register(createEditTool(env));
  registry.register(createPatchTool(env));
  registry.register(createDeleteTool(env));
  registry.register(createGlobTool(env));
  registry.register(createGrepTool(env));
  registry.register(createBashTool(env));
  registry.register(createCheckTool(env));
  registry.register(createFetchTool());
  registry.register(createTodoTool());
  registry.register(createOpenspecTool(env));
  registry.register(createClaudeReviewTool(env));
  registry.register(createCodexReviewTool(env));
  return registry;
};

export interface ToolCallContext {
  permissions: Permissions;
  emit: (type: AgentEvent['type'], data?: Record<string, any>) => Promise<void>;
  registry: ToolRegistry;
  logger: Logger;
}

export const runToolCall = async (
  call: any,
  context: ToolCallContext,
): Promise<ChatCompletionMessageParam> => {
  const name = call.function?.name;
  const argsText = call.function?.arguments ?? '{}';
  const tool = context.registry.get(name);
  const args = parseToolArgs(argsText);

  await context.emit('tool', { name, args, argsText });

  let result: unknown;
  try {
    if (!tool) throw new Error(`Unknown tool requested: ${name}`);
    if (!args) throw new Error('Invalid tool arguments.');
    const approved = await context.permissions.approve(tool, args);
    if (!approved) result = 'DENIED: User did not approve this tool call.';
    else result = await tool.execute(args);
  } catch (error) {
    result = `ERROR: ${errorText(error)}`;
  }

  const rendered = renderToolResult(result);
  const preview = rendered.slice(0, LOG_RESULT_CHARS);
  const status = resultStatus(rendered);
  await context.emit('result', { name, args, status, preview });

  return {
    role: 'tool',
    content: rendered,
    tool_call_id: call.id,
  };
};

export const initialMessages = (
  task: string,
  instructions: string,
  priorMessages?: ChatCompletionMessageParam[] | null,
): ChatCompletionMessageParam[] => {
  if (priorMessages && priorMessages.length > 0) {
    return [...priorMessages, { role: 'user', content: task }];
  }
  const messages: ChatCompletionMessageParam[] = [];
  if (instructions.trim().length > 0) {
    messages.push({ role: 'system', content: instructions });
  }
  messages.push({ role: 'user', content: task });
  return messages;
};

type ReviewBaselineSnapshot = { type: BaselineType; ref?: string; timestamp: string };

const resolveAgentLogger = (options: AgentOptions): Logger => {
  if (options.logger) return options.logger;
  if (options.logging instanceof Logger) return options.logging;
  if (typeof options.logging === 'string') return new Logger({ level: options.logging as LogLevel });
  return new Logger({ level: options.logging?.level });
};

const resolveUsageTracker = (options: AgentOptions): UsageTracker => {
  if (options.usageTracker) return options.usageTracker;
  if (options.costTracking instanceof UsageTracker) return options.costTracking;
  if (typeof options.costTracking === 'boolean') return new UsageTracker({ enabled: options.costTracking });
  return new UsageTracker(options.costTracking);
};

const resolveBaseInstructions = async (options: AgentOptions, workspaceRoot: string): Promise<string> => {
  if (options.systemPromptConfig) {
    return resolveSystemPrompt(options.systemPromptConfig, workspaceRoot);
  }
  if (options.instructions !== undefined) {
    return options.instructions;
  }
  return resolveSystemPrompt({ enabled: true }, workspaceRoot);
};

const createChildRunner = (
  options: AgentOptions,
  logger: Logger,
  serializedPermissions: Permissions,
  subagentsConfig: NonNullable<AgentOptions['subagents']>,
  skillsConfig: NonNullable<AgentOptions['skillsConfig']>,
  subagentDepth: number,
): ChildRunner => {
  const { provider, permissions, workspace, workflows = [] } = options;
  const childCostTracking =
    options.costTracking instanceof UsageTracker
      ? { enabled: options.costTracking.isEnabled() }
      : options.costTracking;

  return async ({ task: childTask, access, maxSteps: childMaxSteps, signal: childSignal }) => {
    const childReadOnly = access === 'read-only';
    try {
      const childResult = await runAgent({
        task: `Delegated ${access} subtask. Complete only this task and report your findings:\n\n${childTask}`,
        provider,
        permissions: childReadOnly ? permissions : serializedPermissions,
        workspace,
        maxSteps: childMaxSteps ?? subagentsConfig.maxSteps,
        onEvent: undefined,
        priorMessages: null,
        workflows,
        skills: options.skills,
        logging: options.logging,
        costTracking: childCostTracking,
        skillsConfig,
        systemPromptConfig: options.systemPromptConfig,
        instructions: options.instructions,
        logger,
        durableRun: undefined,
        qualityGates: { enabled: false, gates: [] },
        review: { enabled: false },
        signal: childSignal,
        subagents: subagentsConfig,
        subagentDepth: subagentDepth + 1,
        forceReadOnlyTools: childReadOnly,
        customProviders: options.customProviders,
        permissionMode: options.permissionMode,
        audit: options.audit,
      });
      return { status: 'completed', text: childResult.text, usageSummary: childResult.usageSummary };
    } catch (error) {
      if (childSignal.aborted) {
        return { status: 'interrupted', error: errorText(error) };
      }
      return { status: 'failed', error: errorText(error) };
    }
  };
};

interface ExternalReviewStepParams {
  options: AgentOptions;
  logger: Logger;
  emit: (type: AgentEvent['type'], data?: Record<string, any>) => Promise<void>;
  registry: ToolRegistry;
  runId: string;
  task: string;
  step: number;
  messageCount: number;
  reviewBaseline?: ReviewBaselineSnapshot;
  durableRun?: AgentOptions['durableRun'];
}

const runExternalReviewStep = async (
  params: ExternalReviewStepParams,
): Promise<{
  outcome?: AgentResult['reviewOutcome'];
  baseline?: ReviewBaselineSnapshot;
}> => {
  const { options, logger, emit, registry, runId, task, step, messageCount, durableRun } = params;
  const reviewConfig = options.review ?? { enabled: false };
  if (!reviewConfig.enabled || !reviewConfig.authorizedProvider) {
    return { baseline: params.reviewBaseline };
  }

  let currentBaseline = params.reviewBaseline;

  const recordFailedReview = async (
    findings: string,
    status: ReviewResultStatus,
    baselineSnapshot: ReviewBaselineSnapshot,
  ) => {
    const failedReview = {
      verdict: ReviewVerdict.HUMAN_REVIEW_NEEDED,
      findings,
      executedAt: new Date().toISOString(),
      baselineSnapshot,
      status,
    };
    if (durableRun) {
      durableRun.state.review = failedReview;
    }
    await emit('review-complete', {
      verdict: failedReview.verdict,
      findings: failedReview.findings,
    });
    return {
      outcome: { verdict: failedReview.verdict, findings: failedReview.findings, status: failedReview.status },
      baseline: currentBaseline,
    };
  };

  try {
    const orchestrator = new ReviewOrchestrator(options.workspace, reviewConfig);
    const reviewProviderId = reviewConfig.authorizedProvider.trim();
    orchestrator.validateAuthorization(options.provider.providerId, {
      has: (id) =>
        defaultProviderRegistry.has(id) ||
        id.toLowerCase() === options.provider.providerId.toLowerCase(),
    });

    currentBaseline = currentBaseline ?? orchestrator.captureBaseline();
    const reviewRequest = orchestrator.buildReviewRequest(runId, task, currentBaseline, {
      status: ExecutionStatus.COMPLETED,
      stepsCompleted: step,
      toolsUsed: registry.definitions().map((t) => t.function.name),
      messageCount,
      updatedAt: new Date().toISOString(),
    });

    if (reviewRequest.evidenceInconclusive || reviewRequest.diffTruncated) {
      const reason = reviewRequest.evidenceInconclusive
        ? 'External review evidence is incomplete or unavailable; failing closed.'
        : 'External review diff was truncated; failing closed.';
      return await recordFailedReview(
        reason,
        ReviewResultStatus.INCOMPLETE_EVIDENCE,
        currentBaseline ?? { type: BaselineType.CREATION_STATE, timestamp: new Date().toISOString() },
      );
    }

    await emit('review-start', { runId });
    const reviewProvider = createProvider({
      provider: reviewProviderId,
      retry: reviewConfig.retries,
      customProviders: options.customProviders,
    });
    const reviewResponse = await executeReview(reviewProvider, reviewRequest, options.signal);
    const reviewResult = orchestrator.resultFromResponse(reviewResponse, currentBaseline);
    reviewResult.status = ReviewResultStatus.SUCCESS;

    if (durableRun) {
      durableRun.state.review = reviewResult;
    }
    await emit('review-complete', {
      verdict: reviewResult.verdict,
      findings: reviewResult.findings,
    });

    return {
      outcome: { verdict: reviewResult.verdict, findings: reviewResult.findings, status: reviewResult.status },
      baseline: currentBaseline,
    };
  } catch (error) {
    logger.logError('Review execution failed', error);
    const message = error instanceof Error ? error.message : String(error);
    const isMalformed = error instanceof MalformedReviewResponseError;
    return recordFailedReview(
      `Review execution error (${isMalformed ? 'malformed response' : 'provider failure'}): ${message}`,
      isMalformed ? ReviewResultStatus.MALFORMED_RESPONSE : ReviewResultStatus.PROVIDER_FAILURE,
      currentBaseline ?? { type: BaselineType.CREATION_STATE, timestamp: new Date().toISOString() },
    );
  }
};

export const runAgent = async (options: AgentOptions): Promise<AgentResult> => {
  const { task, provider, permissions, workspace, signal, durableRun } = options;
  const { maxSteps = 30, workflows = [], skills = [], onEvent, priorMessages } = options;

  if (signal?.aborted) {
    durableRun?.interrupt();
    throw new Error('Agent execution aborted.');
  }

  const logger = resolveAgentLogger(options);
  const usageTracker = resolveUsageTracker(options);

  const skillsConfig = options.skillsConfig ?? { enabled: true };
  const filteredSkills = filterSkills(skills, skillsConfig);
  logger.logVerbose('Skills resolution:', {
    config: skillsConfig,
    availableSkills: skills.map((s) => s.name),
    activeSkills: filteredSkills.map((s) => s.name),
  });

  const baseInstructions = await resolveBaseInstructions(options, workspace.root);
  const customizationsPrompt = formatCustomizationsPrompt({ workflows, skills: filteredSkills });
  const effectiveInstructions = [baseInstructions.trim(), customizationsPrompt.trim()]
    .filter(Boolean)
    .join('\n\n');
  logger.logVerbose('Effective System Instructions:', effectiveInstructions);

  const runId = durableRun?.state.id ?? randomUUID();
  const auditLogger = new AuditLogger(workspace.root, {
    enabled: options.audit?.enabled,
    filePath: options.audit?.filePath,
  });

  let reviewBaseline: ReviewBaselineSnapshot | undefined;
  if (options.review?.enabled && options.review.authorizedProvider) {
    reviewBaseline = new ReviewOrchestrator(workspace, options.review).captureBaseline();
  }

  // Baseline captured at run start so CLI reviewer tools can build a redacted
  // review bundle covering the whole run, not just changes since the last call.
  const cliReviewBaseline = new ReviewOrchestrator(workspace, { enabled: false }).captureBaseline();

  const emit = async (type: AgentEvent['type'], data = {}) => {
    if (type === 'tool') {
      auditLogger.logEvent(runId, 'tool_call', data);
    } else if (type === 'result') {
      auditLogger.logEvent(runId, 'tool_result', data);
    } else if (type === 'quality-gates') {
      auditLogger.logEvent(runId, 'gate_execution', data);
    }
    await onEvent?.({ type, ...data } as AgentEvent);
  };

  const messages = durableRun?.state.messages.length
    ? [...durableRun.state.messages]
    : initialMessages(task, effectiveInstructions, priorMessages);
  let lastQualityGateResults: QualityGateResult[] | undefined;

  const subagentsConfig = options.subagents;
  const subagentDepth = options.subagentDepth ?? 0;
  const readOnlyTools = options.forceReadOnlyTools === true;
  const registry = readOnlyTools
    ? createReadOnlyRegistry({ workspace })
    : createBuiltInRegistry({
        workspace,
        reviewContext: { runId, task, baseline: cliReviewBaseline },
        signal,
      });
  const toolContext: ToolCallContext = { permissions, emit, registry, logger };

  const canDelegate =
    !readOnlyTools &&
    subagentsConfig?.enabled === true &&
    (subagentDepth === 0 || (subagentsConfig.allowNested && subagentDepth < MAX_SUBAGENT_DEPTH));

  if (canDelegate && subagentsConfig) {
    const runChild = createChildRunner(
      options,
      logger,
      serializeApprovals(permissions),
      subagentsConfig,
      skillsConfig,
      subagentDepth,
    );
    registry.register(createDelegateTool({ config: subagentsConfig, runChild, emit, signal }));
  }

  try {
    const firstStep = durableRun?.state.messages.length ? durableRun.state.currentStep + 1 : 1;
    for (let step = firstStep; step <= maxSteps; step += 1) {
      if (signal?.aborted) {
        durableRun?.interrupt();
        throw new Error('Agent execution aborted.');
      }

      const model = provider.model;
      await emit('step', { step, maxSteps, model });
      durableRun?.update(step, messages);

      const tools = registry.definitions();
      logger.logVerbose(`LLM Request Start [Step ${step}/${maxSteps}]`, {
        model,
        messageCount: messages.length,
        toolsCount: tools.length,
        lastMessage: messages[messages.length - 1],
      });

      const startTime = Date.now();
      let response: any;
      try {
        response = await provider.respond({ messages, tools, signal });
      } catch (err) {
        logger.logError(`LLM Request failed at step ${step}`, err);
        throw err;
      }
      const durationMs = Date.now() - startTime;
      const usageRecord = usageTracker.recordRequest(model, response?.usage, durationMs);
      logger.logVerbose(`LLM Request End [Step ${step}/${maxSteps}]`, {
        durationMs,
        usage: usageRecord,
        responseChoiceCount: response.choices?.length,
      });

      const message = response.choices?.[0]?.message;
      if (!message) throw new Error('Model returned no message.');
      messages.push(message);

      const text = messageText(message);
      const calls = message.tool_calls ?? [];

      if (calls.length === 0) {
        const finalText = text || EMPTY_REPLY;
        await emit('assistant', { text: finalText });

        const effectivePermissionMode =
          permissions.getPermissionMode?.() ?? options.permissionMode ?? PermissionMode.NORMAL;
        const gatesConfig = options.qualityGates ?? { enabled: false, gates: [] };
        const qualityGateResults =
          effectivePermissionMode === PermissionMode.BYPASS
            ? skippedQualityGateResults(gatesConfig, workspace)
            : await executeQualityGates({ config: gatesConfig, workspace, permissions });
        lastQualityGateResults = qualityGateResults;

        if (qualityGateResults.length > 0) {
          await emit('quality-gates', { results: qualityGateResults });
        }
        if (hasRequiredGateFailure(qualityGateResults)) {
          messages.push({
            role: 'user',
            content: `Required quality gates failed. Do not report success until they pass:\n${formatQualityGateResults(qualityGateResults)}`,
          });
          continue;
        }

        const reviewStep = await runExternalReviewStep({
          options,
          logger,
          emit,
          registry,
          runId,
          task,
          step,
          messageCount: messages.length,
          reviewBaseline,
          durableRun,
        });
        reviewBaseline = reviewStep.baseline;
        const reviewOutcome = reviewStep.outcome;

        const isSuccess = !reviewOutcome || reviewOutcome.verdict === ReviewVerdict.PASS;
        if (isSuccess) {
          durableRun?.complete(messages, {
            qualityGateResults,
            usageSummary: usageTracker.getSummary(),
            reviewResult: durableRun?.state.review,
          });
        } else {
          const errorMsg = `Review verdict: ${reviewOutcome.verdict} - ${reviewOutcome.findings}`;
          durableRun?.fail(new Error(errorMsg), messages, {
            qualityGateResults,
            usageSummary: usageTracker.getSummary(),
            reviewResult: durableRun?.state.review,
          });
        }

        return {
          text: finalText,
          messages,
          usageSummary: usageTracker.getSummary(),
          usageTracker,
          qualityGateResults,
          reviewOutcome,
        };
      }

      if (text) await emit('assistant', { text });

      for (const call of calls) {
        if (signal?.aborted) {
          durableRun?.interrupt();
          throw new Error('Agent execution aborted.');
        }
        const persistedOutput = durableRun?.completedToolOutput(call.id);
        const output =
          persistedOutput === undefined
            ? await runToolCall(call, toolContext)
            : { role: 'tool' as const, content: persistedOutput, tool_call_id: call.id };
        messages.push(output);
        if (persistedOutput === undefined) {
          durableRun?.recordToolResult(call.id, output.content as string);
        }
        durableRun?.update(step, messages);
      }
    }

    throw new Error(`Agent exceeded the maximum of ${maxSteps} steps.`);
  } catch (error) {
    durableRun?.fail(error, messages, {
      qualityGateResults: lastQualityGateResults,
      usageSummary: usageTracker.getSummary(),
      reviewResult: durableRun?.state.review,
    });
    throw error;
  }
};
