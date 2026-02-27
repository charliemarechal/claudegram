/**
 * MCP Tools — In-process MCP server factory for Claudegram.
 *
 * Wraps existing standalone functions (reddit, medium, extract, telegraph,
 * project management) as MCP tools so Claude can invoke them automatically
 * based on conversation context instead of requiring explicit /commands.
 */

import { z } from 'zod';
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { InputFile, type Context } from 'grammy';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { sessionManager } from './session-manager.js';
import { getWorkspaceRoot, isPathWithinRoot } from '../utils/workspace-guard.js';

// Lazy imports for scheduler (isolated -- Telegram Rule)
async function importScheduler() {
  return import('../scheduler/scheduler.js');
}

async function importMemorySearch() {
  return import('../scheduler/memory-search.js');
}

// Lazy imports to avoid circular deps and unnecessary module loading
async function importReddit() {
  return import('../reddit/redditfetch.js');
}

async function importMedium() {
  return import('../medium/freedium.js');
}

async function importExtract() {
  return import('../media/extract.js');
}

async function importTelegraph() {
  return import('../telegram/telegraph.js');
}

// ── Types ────────────────────────────────────────────────────────────

export interface McpToolsContext {
  telegramCtx: Context;
  sessionKey: string;
}

// ── Constants ────────────────────────────────────────────────────────

const REDDIT_MAX_CHARS = 50_000;

// ── Factory ──────────────────────────────────────────────────────────

export function createClaudegramMcpServer(
  toolsCtx: McpToolsContext
): McpSdkServerConfigWithInstance {
  const tools = buildToolList(toolsCtx);

  return createSdkMcpServer({
    name: 'claudegram-tools',
    version: '1.0.0',
    tools,
  });
}

function buildToolList(toolsCtx: McpToolsContext) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: SdkMcpToolDefinition<any>[] = [
    listProjectsTool(toolsCtx),
    switchProjectTool(toolsCtx),
  ];

  if (config.REDDIT_ENABLED) {
    // tools.push(fetchRedditTool(toolsCtx));
  }

  if (config.MEDIUM_ENABLED) {
    // tools.push(fetchMediumTool(toolsCtx));
  }

  if (config.EXTRACT_ENABLED) {
    // tools.push(extractMediaTool(toolsCtx));
  }

  if (config.TELEGRAPH_ENABLED) {
    // tools.push(publishTelegraphTool(toolsCtx));
  }

  if (config.SCHEDULER_ENABLED) {
    tools.push(scheduleJobTool(toolsCtx));
    tools.push(listJobsTool(toolsCtx));
    tools.push(cancelJobTool(toolsCtx));
  }

  if (config.MEMORY_SEARCH_ENABLED) {
    tools.push(memorySearchTool(toolsCtx));
  }

  return tools;
}

// ── Tool Definitions ─────────────────────────────────────────────────

function listProjectsTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_list_projects',
    'List all available projects in the workspace directory. Use this to see what projects the user can switch to.',
    {},
    async () => {
      try {
        const workspaceRoot = getWorkspaceRoot();
        const entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
        const projects = entries
          .filter(e => e.isDirectory() && !e.name.startsWith('.'))
          .map(e => e.name);

        return {
          content: [{
            type: 'text' as const,
            text: `Projects in ${workspaceRoot}:\n${projects.join('\n')}`,
          }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error listing projects: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function switchProjectTool(toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_switch_project',
    'Switch the working directory to a different project. The change takes effect on the next query. Use claudegram_list_projects first to see available projects.',
    { project_name: z.string().describe('Name of the project directory to switch to') },
    async ({ project_name }) => {
      try {
        const workspaceRoot = getWorkspaceRoot();
        const targetPath = path.resolve(workspaceRoot, project_name);

        if (!isPathWithinRoot(workspaceRoot, targetPath)) {
          return {
            content: [{ type: 'text' as const, text: `Error: Path must be within workspace root: ${workspaceRoot}` }],
            isError: true,
          };
        }

        if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
          return {
            content: [{ type: 'text' as const, text: `Error: Project not found: ${project_name}` }],
            isError: true,
          };
        }

        sessionManager.setWorkingDirectory(toolsCtx.sessionKey, targetPath);

        return {
          content: [{
            type: 'text' as const,
            text: `Switched to project: ${project_name} (${targetPath}). The new working directory will take effect on the next query.`,
          }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error switching project: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function fetchRedditTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_fetch_reddit',
    'Fetch Reddit content: subreddit listings, post threads with comments, or user profiles. Supports sort/time filters for subreddits. Returns markdown-formatted results.',
    {
      target: z.string().describe('Reddit target: r/<subreddit>, u/<username>, post URL, post ID, or share link'),
      sort: z.enum(['hot', 'new', 'top', 'rising']).optional().describe('Sort order (default: hot). Semantic mappings: "trending"→hot, "latest"→new, "best"→top'),
      limit: z.number().optional().describe('Number of posts to fetch (default: 10)'),
      time_filter: z.enum(['day', 'week', 'month', 'year', 'all']).optional().describe('Time filter for top sort. Semantic: "today"→day, "this week"→week'),
      depth: z.number().optional().describe('Comment depth for post threads (default: 5)'),
    },
    async ({ target, sort, limit, time_filter, depth }) => {
      try {
        const { redditFetch } = await importReddit();
        const result = await redditFetch([target], {
          format: 'markdown',
          sort: sort || 'hot',
          limit: limit || config.REDDITFETCH_DEFAULT_LIMIT,
          depth: depth || config.REDDITFETCH_DEFAULT_DEPTH,
          timeFilter: time_filter,
        });

        const truncated = result.length > REDDIT_MAX_CHARS
          ? result.substring(0, REDDIT_MAX_CHARS) + '\n\n[... truncated — content exceeded 50k chars]'
          : result;

        return {
          content: [{ type: 'text' as const, text: truncated }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Reddit fetch error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function fetchMediumTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_fetch_medium',
    'Fetch a Medium article via Freedium (bypasses paywall). Returns the article title, author, and full markdown content.',
    {
      url: z.string().describe('Medium article URL (medium.com, towardsdatascience.com, etc.)'),
    },
    async ({ url }) => {
      try {
        const { fetchMediumArticle, isMediumUrl } = await importMedium();

        if (!isMediumUrl(url)) {
          return {
            content: [{ type: 'text' as const, text: 'Error: URL does not appear to be a Medium article.' }],
            isError: true,
          };
        }

        const article = await fetchMediumArticle(url);

        return {
          content: [{
            type: 'text' as const,
            text: `# ${article.title}\n**By ${article.author}**\n\n${article.markdown}`,
          }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Medium fetch error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function extractMediaTool(toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_extract_media',
    'Extract text transcripts, audio, or video from YouTube, Instagram, and TikTok URLs. Audio/video files are sent directly to the user via Telegram. Transcripts are returned as text.',
    {
      url: z.string().describe('URL of the video (YouTube, Instagram, or TikTok)'),
      mode: z.enum(['text', 'audio', 'video', 'all']).describe('What to extract: "text" for transcript, "audio" for MP3, "video" for MP4, "all" for everything'),
    },
    async ({ url, mode }) => {
      const { extractMedia, cleanupExtractResult } = await importExtract();
      let result: Awaited<ReturnType<typeof extractMedia>> | undefined;

      try {
        result = await extractMedia({ url, mode });

        const ctx = toolsCtx.telegramCtx;
        const parts: string[] = [];

        // Send media files to user via Telegram
        if (result.videoPath) {
          try {
            await ctx.replyWithVideo(new InputFile(result.videoPath), {
              caption: `📹 ${result.title}`,
            });
            parts.push('Video sent to user.');
          } catch (err) {
            parts.push(`Video send failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (result.audioPath && (mode === 'audio' || mode === 'all')) {
          try {
            await ctx.replyWithAudio(new InputFile(result.audioPath), {
              caption: `🎵 ${result.title}`,
            });
            parts.push('Audio sent to user.');
          } catch (err) {
            parts.push(`Audio send failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (result.transcript) {
          parts.push(`Transcript:\n\n${result.transcript}`);
        }

        if (result.warnings.length > 0) {
          parts.push(`Warnings: ${result.warnings.join('; ')}`);
        }

        if (parts.length === 0) {
          parts.push('Extraction completed but no content was produced.');
        }

        return {
          content: [{ type: 'text' as const, text: parts.join('\n\n') }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Media extraction error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      } finally {
        if (result) {
          cleanupExtractResult(result);
        }
      }
    }
  );
}

// ── Scheduler Tools ───────────────────────────────────────────────────

function scheduleJobTool(toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_schedule_job',
    'Schedule a reminder or Claude agent task. Reminders send text at the scheduled time. Claude jobs run a prompt through the agent. Supports one-time, cron, and interval schedules.',
    {
      name: z.string().describe('Short name for the job (e.g. "morning briefing")'),
      job_type: z.enum(['reminder', 'claude']).describe('"reminder" sends text directly, "claude" runs prompt through the agent'),
      prompt: z.string().describe('Text to send (reminder) or prompt to execute (claude)'),
      schedule_type: z.enum(['once', 'cron', 'interval']).describe('Schedule type'),
      schedule_data: z.string().describe('JSON: once={"runAt":"ISO"}, cron={"cron":"0 9 * * *"}, interval={"seconds":300}'),
      auto_remove: z.boolean().optional().describe('For claude jobs: remove when response contains CONDITION_MET'),
      notify_on_check: z.boolean().optional().describe('Send a message when scheduled check runs (default: true)'),
    },
    async ({ name, job_type, prompt, schedule_type, schedule_data, auto_remove, notify_on_check }) => {
      try {
        const { createJob } = await importScheduler();
        const jobId = createJob({
          chatId: toolsCtx.sessionKey,
          name,
          jobType: job_type,
          prompt,
          scheduleType: schedule_type,
          scheduleData: schedule_data,
          autoRemove: auto_remove,
          notifyOnCheck: notify_on_check,
        });
        return {
          content: [{ type: 'text' as const, text: `Job #${jobId} "${name}" scheduled (${schedule_type}).` }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Schedule error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function listJobsTool(toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_list_jobs',
    'List all active scheduled jobs for this chat.',
    {},
    async () => {
      try {
        const { listJobs, formatJob } = await importScheduler();
        const jobs = listJobs(toolsCtx.sessionKey);
        if (jobs.length === 0) {
          return { content: [{ type: 'text' as const, text: 'No active scheduled jobs.' }] };
        }
        const formatted = jobs.map(j => formatJob(j)).join('\n');
        return { content: [{ type: 'text' as const, text: formatted }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `List jobs error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

function cancelJobTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_cancel_job',
    'Cancel a scheduled job by its ID. Use claudegram_list_jobs first to find the job ID.',
    {
      job_id: z.number().describe('The job ID to cancel'),
    },
    async ({ job_id }) => {
      try {
        const { cancelJob } = await importScheduler();
        const success = cancelJob(job_id);
        if (success) {
          return { content: [{ type: 'text' as const, text: `Job #${job_id} cancelled.` }] };
        }
        return {
          content: [{ type: 'text' as const, text: `Job #${job_id} not found or already inactive.` }],
          isError: true,
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Cancel error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

// ── Memory Search Tool ────────────────────────────────────────────────

function memorySearchTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_memory_search',
    'Search conversation history and memory files using keyword search (FTS5/BM25). Returns relevant chunks from past conversations and MEMORY.md files.',
    {
      query: z.string().describe('Search query (keywords work best)'),
      limit: z.number().optional().describe('Max results to return (default: 10)'),
    },
    async ({ query, limit }) => {
      try {
        const { search, getStats } = await importMemorySearch();
        const results = search(query, limit || 10);
        const stats = getStats();

        if (results.length === 0) {
          return {
            content: [{ type: 'text' as const, text: `No results for "${query}" (${stats.totalChunks} chunks indexed).` }],
          };
        }

        const formatted = results.map((r, i) =>
          `--- Result ${i + 1} [${r.source}] ---\n${r.chunk_text}`
        ).join('\n\n');

        return {
          content: [{ type: 'text' as const, text: `${results.length} results for "${query}":\n\n${formatted}` }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Memory search error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

// ── Content Tools ─────────────────────────────────────────────────────

function publishTelegraphTool(_toolsCtx: McpToolsContext) {
  return tool(
    'claudegram_publish_telegraph',
    'Publish markdown content as a Telegraph (telegra.ph) Instant View page. Returns the URL. Useful for sharing long-form content as a readable link.',
    {
      title: z.string().describe('Page title'),
      markdown: z.string().describe('Markdown content for the page'),
    },
    async ({ title, markdown }) => {
      try {
        const { createTelegraphPage } = await importTelegraph();
        const url = await createTelegraphPage(title, markdown);

        if (!url) {
          return {
            content: [{ type: 'text' as const, text: 'Failed to create Telegraph page.' }],
            isError: true,
          };
        }

        return {
          content: [{ type: 'text' as const, text: `Telegraph page created: ${url}` }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Telegraph error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}

