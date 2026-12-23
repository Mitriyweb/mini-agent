import fs from 'node:fs';
import path from 'node:path';
import concolor from 'concolor';
import { runAgent } from '../agent.ts';
import { formatQualityGateResults, hasRequiredGateFailure, type QualityGateResult } from '../quality-gates.ts';
import { DurableRun } from '../run-state.ts';
import type { AgentEvent, AgentOptions } from '../../types/agent.ts';
import {
  loadOpenSpecChange,
  markTaskCompleteInFile,
  type OpenSpecChangeContext,
} from './openspec-parser.ts';
import { buildExecutionPlan, type PlannedTask } from './task-planner.ts';
import { selectNextTask, diagnosePlan } from './task-selector.ts';
import { buildTaskPrompt } from './task-context.ts';

const color = (concolor as any)({
  info: 'b,blue',
  warn: 'b,yellow',
  error: 'b,red',
  success: 'b,green',
  cyan: 'b,cyan',
  dim: 'gray',
});

export interface OrchestratorOptions {
  workspace: AgentOptions['workspace'];
  changeName: string;
  provider: AgentOptions['provider'];
  permissions: AgentOptions['permissions'];
  maxRetries?: number;
  maxStepsPerTask?: number;
  onEvent?: AgentOptions['onEvent'];
  workflows?: AgentOptions['workflows'];
  skills?: AgentOptions['skills'];
  logging?: AgentOptions['logging'];
  audit?: AgentOptions['audit'];
  costTracking?: AgentOptions['costTracking'];
  skillsConfig?: AgentOptions['skillsConfig'];
  systemPromptConfig?: AgentOptions['systemPromptConfig'];
  logger?: AgentOptions['logger'];
  usageTracker?: AgentOptions['usageTracker'];
  qualityGates?: AgentOptions['qualityGates'];
  review?: AgentOptions['review'];
  subagents?: AgentOptions['subagents'];
  permissionMode?: AgentOptions['permissionMode'];
  signal?: AbortSignal;
  /** Optional runner override for tests/mocks */
  agentRunner?: (options: AgentOptions) => Promise<any>;
}

export interface TaskExecutionResult {
  taskId: string;
  success: boolean;
  attempts: number;
  error?: string;
  qualityGateResults?: QualityGateResult[];
}

export interface OrchestrationResult {
  changeName: string;
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  success: boolean;
  results: TaskExecutionResult[];
}

const prepareTaskDurableRun = (
  workspaceRoot: string,
  changeName: string,
  task: PlannedTask,
  audit: OrchestratorOptions['audit'],
): { durableRun?: DurableRun; taskRunRecordFile: string } => {
  const taskRunRecordFile = path.join(
    workspaceRoot,
    '.mini-agent',
    'orchestrator',
    changeName,
    `${task.id}.runid`,
  );

  try {
    if (fs.existsSync(taskRunRecordFile)) {
      const recordedRunId = fs.readFileSync(taskRunRecordFile, 'utf8').trim();
      try {
        const candidate = DurableRun.load(workspaceRoot, recordedRunId, audit);
        if (candidate.state.status === 'interrupted' || candidate.state.status === 'running') {
          candidate.resume();
          console.log(color.cyan(`Resuming interrupted durable run: ${candidate.state.id}`));
          return { durableRun: candidate, taskRunRecordFile };
        }
      } catch {
        // Could not resume candidate, fallback to creating a new durable run.
      }
    }

    const durableRun = DurableRun.create(
      workspaceRoot,
      `[OpenSpec ${changeName}] [${task.id}] ${task.description}`,
      audit,
    );
    fs.mkdirSync(path.dirname(taskRunRecordFile), { recursive: true });
    fs.writeFileSync(taskRunRecordFile, durableRun.state.id, 'utf8');
    return { durableRun, taskRunRecordFile };
  } catch {
    return { durableRun: undefined, taskRunRecordFile };
  }
};

const evaluateTaskAttempt = (
  agentResult: any,
  agentError: unknown,
  durableRun?: DurableRun,
): {
  passed: boolean;
  errorText?: string;
  gateFailuresText?: string;
  qualityGateResults: QualityGateResult[];
} => {
  const qualityGateResults: QualityGateResult[] =
    agentResult?.qualityGateResults ?? durableRun?.state.qualityGateResults ?? [];
  const gatesFailed = hasRequiredGateFailure(qualityGateResults);
  const gateFailuresText = gatesFailed ? formatQualityGateResults(qualityGateResults) : undefined;

  if (!agentError) {
    if (gatesFailed) {
      console.log(color.error(`Tests / Quality Gates: FAIL`));
    } else if (qualityGateResults.length > 0) {
      const allSkipped = qualityGateResults.every((r) => r.status === 'skipped');
      console.log(
        allSkipped
          ? color.warn('Tests / Quality Gates: SKIPPED (bypass mode)')
          : color.success('Tests / Quality Gates: PASS'),
      );
    }
  } else {
    const msg = agentError instanceof Error ? agentError.message : String(agentError);
    console.log(color.error(`Agent execution failed: ${msg}`));
  }

  const reviewOutcome = agentResult?.reviewOutcome;
  let errorText = agentError ? (agentError instanceof Error ? agentError.message : String(agentError)) : undefined;
  const reviewFailed = Boolean(reviewOutcome && reviewOutcome.verdict !== 'pass');
  if (reviewFailed) {
    console.log(color.error(`Review verdict: ${reviewOutcome.verdict}`));
    console.log(color.error(reviewOutcome.findings));
    errorText = `Review verdict: ${reviewOutcome.verdict} - ${reviewOutcome.findings}`;
  }

  return {
    passed: !agentError && !gatesFailed && !reviewFailed,
    errorText,
    gateFailuresText,
    qualityGateResults,
  };
};

export class OpenSpecOrchestrator {
  private options: OrchestratorOptions;
  private maxRetries: number;
  private maxStepsPerTask: number;
  private interrupted = false;

  private abortListener?: () => void;

  constructor(options: OrchestratorOptions) {
    this.options = options;
    if (options.maxRetries !== undefined && (!Number.isInteger(options.maxRetries) || options.maxRetries < 0)) {
      throw new Error(`maxRetries must be a non-negative integer, got ${options.maxRetries}`);
    }
    this.maxRetries = options.maxRetries ?? 3;
    this.maxStepsPerTask = options.maxStepsPerTask ?? 30;

    if (options.signal) {
      if (options.signal.aborted) {
        this.interrupted = true;
      } else {
        this.abortListener = () => {
          this.interrupted = true;
        };
        options.signal.addEventListener('abort', this.abortListener, { once: true });
      }
    }
  }

  public cancel(): void {
    this.interrupted = true;
  }

  private async runTaskWithRetries(
    task: PlannedTask,
    changeContext: OpenSpecChangeContext,
    allTasks: PlannedTask[],
    runAgentFn: (options: AgentOptions) => Promise<any>,
  ): Promise<TaskExecutionResult> {
    const { workspace, changeName, logger } = this.options;
    console.log(color.info(`[${task.index}/${task.total}] ${task.description}`));
    logger?.logNormal(`Starting task ${task.id}: ${task.description}`);

    const maxAttempts = this.maxRetries + 1;
    let attempt = 1;
    let lastError: string | undefined;
    let lastGateResults: QualityGateResult[] | undefined;
    let gateFailuresText: string | undefined;

    while (attempt <= maxAttempts && !this.interrupted) {
      console.log(color.cyan(`Agent execution... (Attempt ${attempt}/${maxAttempts})`));

      const taskPrompt = buildTaskPrompt({
        changeContext,
        currentTask: task,
        allTasks,
        attempt,
        maxAttempts,
        lastError,
        gateFailures: gateFailuresText,
      });

      const { durableRun, taskRunRecordFile } = prepareTaskDurableRun(
        workspace.root,
        changeName,
        task,
        this.options.audit,
      );

      let agentError: unknown;
      let agentResult: any;
      try {
        agentResult = await runAgentFn({
          task: taskPrompt,
          provider: this.options.provider,
          permissions: this.options.permissions,
          workspace: this.options.workspace,
          maxSteps: this.maxStepsPerTask,
          onEvent: this.options.onEvent,
          workflows: this.options.workflows,
          skills: this.options.skills,
          logging: this.options.logging,
          audit: this.options.audit,
          costTracking: this.options.costTracking,
          skillsConfig: this.options.skillsConfig,
          systemPromptConfig: this.options.systemPromptConfig,
          logger: this.options.logger,
          usageTracker: this.options.usageTracker,
          durableRun,
          qualityGates: this.options.qualityGates,
          review: this.options.review,
          subagents: this.options.subagents,
          permissionMode: this.options.permissionMode,
          signal: this.options.signal,
        });
      } catch (err) {
        agentError = err;
      }

      const evaluation = evaluateTaskAttempt(agentResult, agentError, durableRun);
      lastGateResults = evaluation.qualityGateResults;
      if (evaluation.gateFailuresText) gateFailuresText = evaluation.gateFailuresText;
      if (evaluation.errorText) lastError = evaluation.errorText;

      if (evaluation.passed) {
        console.log(color.success(`Task completed\n`));
        await markTaskCompleteInFile(changeContext.tasksFilePath, task.id, true);
        task.completed = true;
        try {
          if (fs.existsSync(taskRunRecordFile)) fs.unlinkSync(taskRunRecordFile);
        } catch {
          // ignore cleanup failure
        }
        return {
          taskId: task.id,
          success: true,
          attempts: attempt,
          qualityGateResults: lastGateResults,
        };
      }

      if (this.interrupted) {
        durableRun?.interrupt();
        return {
          taskId: task.id,
          success: false,
          attempts: attempt,
          error: lastError || gateFailuresText,
          qualityGateResults: lastGateResults,
        };
      }

      attempt++;
      if (attempt <= maxAttempts && !this.interrupted) {
        console.log(color.warn(`Retry ${attempt - 1}/${this.maxRetries}...`));
      }
    }

    return {
      taskId: task.id,
      success: false,
      attempts: this.interrupted ? attempt : maxAttempts,
      error: lastError || gateFailuresText,
      qualityGateResults: lastGateResults,
    };
  }

  public async run(): Promise<OrchestrationResult> {
    const { workspace, changeName } = this.options;
    const changeContext = await loadOpenSpecChange(workspace.root, changeName);
    let plan = buildExecutionPlan(changeContext.tasks);

    if (plan.totalTasks === 0) {
      throw new Error(`OpenSpec change "${changeName}" contains no executable tasks in tasks.md.`);
    }

    console.log(color.info(`\nOpenSpec Change: ${changeName}`));
    console.log(`Found ${plan.totalTasks} total tasks (${plan.completedTasks} already completed, ${plan.pendingTasks} remaining).\n`);

    const executionResults: TaskExecutionResult[] = [];
    const runAgentFn = this.options.agentRunner ?? runAgent;

    while (!this.interrupted) {
      const nextTask = selectNextTask(plan.tasks);
      if (!nextTask) {
        const incompleteCount = plan.tasks.filter((t) => !t.completed).length;
        if (incompleteCount > 0) {
          const diagnostic = diagnosePlan(plan.tasks);
          const blockReason = diagnostic.reason ?? 'Remaining tasks are blocked by unsatisfied dependencies.';
          console.log(color.error(`\nExecution blocked: ${blockReason}\n`));
          executionResults.push({
            taskId: 'plan-dependency-error',
            success: false,
            attempts: 0,
            error: blockReason,
          });
        }
        break;
      }

      const taskResult = await this.runTaskWithRetries(nextTask, changeContext, plan.tasks, runAgentFn);
      executionResults.push(taskResult);

      if (!taskResult.success) {
        if (this.interrupted) {
          console.log(color.warn(`\nExecution stopped due to interruption.`));
        } else {
          console.log(color.error(`\nTask ${nextTask.id} failed after ${this.maxRetries + 1} attempts (${this.maxRetries} retries). Stopping execution.\n`));
        }
        break;
      }

      plan = buildExecutionPlan(plan.tasks);
    }

    const completedCount = plan.tasks.filter((t) => t.completed).length;
    const failedCount = plan.tasks.length - completedCount;
    const overallSuccess = completedCount === plan.totalTasks && !this.interrupted;

    if (overallSuccess) {
      console.log(color.success(`All ${plan.totalTasks} tasks completed successfully for change "${changeName}".`));
    } else {
      console.log(color.warn(`Execution ended: ${completedCount}/${plan.totalTasks} tasks complete.`));
    }

    if (this.options.signal && this.abortListener) {
      this.options.signal.removeEventListener('abort', this.abortListener);
    }

    return {
      changeName,
      totalTasks: plan.totalTasks,
      completedTasks: completedCount,
      failedTasks: failedCount,
      success: overallSuccess,
      results: executionResults,
    };
  }
}
