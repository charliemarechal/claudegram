/**
 * Job Scheduler -- runs scheduled tasks via croner.
 *
 * Jobs are persisted in SQLite and restored on startup. Each job gets a
 * croner Cron instance that fires at the scheduled time/interval.
 *
 * Two job types:
 *   - 'reminder': sends prompt text directly to the chat via Telegram
 *   - 'claude': runs prompt through the Claude agent and sends the response
 *
 * Claude jobs support auto-remove: if the agent response contains
 * CONDITION_MET, the job is deactivated and removed. If CONDITION_NOT_MET,
 * it stays active (optionally notifying the user).
 */

import { Cron } from 'croner';
import type { Bot, Context } from 'grammy';
import {
  getActiveJobs,
  getJobById,
  insertJob,
  deactivateJob,
  updateLastRun,
  getJobsForChat,
  type JobRow,
} from './db.js';
import { parseSessionKey } from '../utils/session-key.js';

// ── Types ─────────────────────────────────────────────────────────────

interface ScheduleDataOnce {
  runAt: string; // ISO datetime
}

interface ScheduleDataCron {
  cron: string; // cron expression e.g. "0 9 * * *"
}

interface ScheduleDataInterval {
  seconds: number;
}

type ScheduleData = ScheduleDataOnce | ScheduleDataCron | ScheduleDataInterval;

export interface CreateJobParams {
  chatId: string;
  name: string;
  jobType: 'reminder' | 'claude';
  prompt: string;
  scheduleType: 'once' | 'cron' | 'interval';
  scheduleData: string; // JSON string matching ScheduleData
  autoRemove?: boolean;
  notifyOnCheck?: boolean;
}

// Callback for executing Claude agent queries from scheduled jobs
export type AgentExecutor = (chatId: string, prompt: string) => Promise<string>;

// ── Scheduler ─────────────────────────────────────────────────────────

const activeCrons: Map<number, Cron> = new Map();
let botInstance: Bot | null = null;
let agentExecutor: AgentExecutor | null = null;

export function initScheduler(bot: Bot, executor: AgentExecutor): void {
  botInstance = bot;
  agentExecutor = executor;
  restoreJobs();
  console.log('[Scheduler] Initialized');
}

export function stopScheduler(): void {
  for (const [id, cron] of activeCrons) {
    cron.stop();
    activeCrons.delete(id);
  }
  console.log('[Scheduler] Stopped all jobs');
}

/**
 * Create a new scheduled job, persist it, and start the cron.
 */
export function createJob(params: CreateJobParams): number {
  const {
    chatId,
    name,
    jobType,
    prompt,
    scheduleType,
    scheduleData,
    autoRemove = false,
    notifyOnCheck = true,
  } = params;

  // Validate schedule data before persisting
  validateScheduleData(scheduleType, scheduleData);

  const id = insertJob(chatId, name, jobType, prompt, scheduleType, scheduleData, autoRemove, notifyOnCheck);
  const job = getJobById(id);
  if (job) {
    startJobCron(job);
  }

  console.log(`[Scheduler] Created job #${id}: "${name}" (${scheduleType}) for chat ${chatId}`);
  return id;
}

/**
 * Cancel (deactivate) a job and stop its cron.
 */
export function cancelJob(jobId: number): boolean {
  const cron = activeCrons.get(jobId);
  if (cron) {
    cron.stop();
    activeCrons.delete(jobId);
  }
  const success = deactivateJob(jobId);
  if (success) {
    console.log(`[Scheduler] Cancelled job #${jobId}`);
  }
  return success;
}

/**
 * List active jobs for a chat.
 */
export function listJobs(chatId: string): JobRow[] {
  return getJobsForChat(chatId);
}

/**
 * Restore all active jobs from the database and start their crons.
 * Called on bot startup.
 */
function restoreJobs(): void {
  const jobs = getActiveJobs();
  let restored = 0;
  let skipped = 0;

  for (const job of jobs) {
    // Skip one-time jobs whose run time has passed
    if (job.schedule_type === 'once') {
      try {
        const data = JSON.parse(job.schedule_data) as ScheduleDataOnce;
        if (new Date(data.runAt) < new Date()) {
          deactivateJob(job.id);
          skipped++;
          continue;
        }
      } catch {
        deactivateJob(job.id);
        skipped++;
        continue;
      }
    }

    try {
      startJobCron(job);
      restored++;
    } catch (err) {
      console.error(`[Scheduler] Failed to restore job #${job.id}:`, err);
      skipped++;
    }
  }

  if (restored > 0 || skipped > 0) {
    console.log(`[Scheduler] Restored ${restored} jobs, skipped ${skipped}`);
  }
}

/**
 * Start a croner instance for a job based on its schedule type.
 */
function startJobCron(job: JobRow): void {
  const data = JSON.parse(job.schedule_data) as ScheduleData;
  let cron: Cron;

  if (job.schedule_type === 'once') {
    const onceData = data as ScheduleDataOnce;
    const runAt = new Date(onceData.runAt);
    cron = new Cron(runAt, () => executeJob(job));
  } else if (job.schedule_type === 'cron') {
    const cronData = data as ScheduleDataCron;
    cron = new Cron(cronData.cron, () => executeJob(job));
  } else {
    // interval
    const intervalData = data as ScheduleDataInterval;
    // Croner supports interval via pattern string with startAt
    // Use a simpler approach: schedule with setInterval-like behavior
    const cronPattern = `*/${Math.max(1, Math.floor(intervalData.seconds / 60))} * * * *`;
    if (intervalData.seconds < 60) {
      // For sub-minute intervals, use seconds-level cron
      cron = new Cron(`*/${intervalData.seconds} * * * * *`, () => executeJob(job));
    } else {
      cron = new Cron(cronPattern, () => executeJob(job));
    }
  }

  activeCrons.set(job.id, cron);
}

/**
 * Execute a job: send message or run Claude agent.
 */
async function executeJob(job: JobRow): Promise<void> {
  if (!botInstance) {
    console.error(`[Scheduler] Bot not initialized, cannot execute job #${job.id}`);
    return;
  }

  const { chatId } = parseSessionKey(job.chat_id);

  try {
    updateLastRun(job.id);

    if (job.job_type === 'reminder') {
      await botInstance.api.sendMessage(chatId, `${job.prompt}`);
    } else if (job.job_type === 'claude') {
      if (!agentExecutor) {
        console.error(`[Scheduler] Agent executor not set, cannot run claude job #${job.id}`);
        return;
      }

      // Notify user the scheduled check is running (if configured)
      if (job.notify_on_check) {
        await botInstance.api.sendMessage(chatId, `Running scheduled task: ${job.name}...`);
      }

      const response = await agentExecutor(job.chat_id, job.prompt);

      // Check for CONDITION_MET / CONDITION_NOT_MET protocol
      if (job.auto_remove && response.includes('CONDITION_MET')) {
        await botInstance.api.sendMessage(chatId, `Scheduled task "${job.name}" completed:\n\n${response.replace(/CONDITION_MET/g, '').trim()}`);
        cancelJob(job.id);
        return;
      }

      if (response.includes('CONDITION_NOT_MET')) {
        if (job.notify_on_check) {
          await botInstance.api.sendMessage(chatId, `Scheduled check "${job.name}": condition not yet met.`);
        }
        return;
      }

      // Normal response
      await botInstance.api.sendMessage(chatId, response.substring(0, 4096));
    }

    // Auto-deactivate one-time jobs after execution
    if (job.schedule_type === 'once') {
      cancelJob(job.id);
    }
  } catch (err) {
    console.error(`[Scheduler] Error executing job #${job.id}:`, err);
    try {
      await botInstance.api.sendMessage(chatId, `Scheduled task "${job.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // Can't even notify the user, just log it
    }
  }
}

/**
 * Validate schedule data JSON before persisting.
 */
function validateScheduleData(scheduleType: string, scheduleData: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scheduleData);
  } catch {
    throw new Error(`Invalid schedule_data JSON: ${scheduleData}`);
  }

  if (scheduleType === 'once') {
    const data = parsed as ScheduleDataOnce;
    if (!data.runAt || isNaN(new Date(data.runAt).getTime())) {
      throw new Error('once schedule requires valid runAt ISO datetime');
    }
  } else if (scheduleType === 'cron') {
    const data = parsed as ScheduleDataCron;
    if (!data.cron || typeof data.cron !== 'string') {
      throw new Error('cron schedule requires valid cron expression string');
    }
    // Let croner validate the expression
    try {
      new Cron(data.cron);
    } catch (e) {
      throw new Error(`Invalid cron expression "${data.cron}": ${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (scheduleType === 'interval') {
    const data = parsed as ScheduleDataInterval;
    if (!data.seconds || typeof data.seconds !== 'number' || data.seconds < 10) {
      throw new Error('interval schedule requires seconds >= 10');
    }
  } else {
    throw new Error(`Unknown schedule type: ${scheduleType}`);
  }
}

/**
 * Format a job for display.
 */
export function formatJob(job: JobRow): string {
  const typeIcon = job.job_type === 'reminder' ? 'bell' : 'robot';
  const icon = typeIcon === 'bell' ? '\u{1F514}' : '\u{1F916}';
  let schedule = '';

  try {
    const data = JSON.parse(job.schedule_data) as ScheduleData;
    if (job.schedule_type === 'once') {
      const d = data as ScheduleDataOnce;
      schedule = `once at ${new Date(d.runAt).toLocaleString()}`;
    } else if (job.schedule_type === 'cron') {
      const d = data as ScheduleDataCron;
      schedule = `cron: ${d.cron}`;
    } else {
      const d = data as ScheduleDataInterval;
      schedule = `every ${d.seconds}s`;
    }
  } catch {
    schedule = job.schedule_data;
  }

  const lastRun = job.last_run_at ? `, last run: ${new Date(job.last_run_at).toLocaleString()}` : '';
  const flags: string[] = [];
  if (job.auto_remove) flags.push('auto-remove');
  if (!job.notify_on_check) flags.push('silent');
  const flagStr = flags.length > 0 ? ` [${flags.join(', ')}]` : '';

  return `${icon} #${job.id} "${job.name}" -- ${schedule}${lastRun}${flagStr}`;
}
