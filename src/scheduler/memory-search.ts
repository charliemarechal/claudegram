/**
 * Memory Search -- FTS5 keyword search over conversation history and memory files.
 *
 * Indexes two sources:
 *   1. JSONL conversation history (~/.claudegram/history/*.jsonl)
 *   2. MEMORY.md files (~/.claude/projects/*/memory/MEMORY.md)
 *
 * Uses SQLite FTS5 with BM25 ranking (no vector embeddings, no OpenAI cost).
 * Chunks text into ~1600 char segments with 320 char overlap (Jeeves pattern).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  clearMemoryChunks,
  insertMemoryChunk,
  searchMemory,
  getMemoryChunkCount,
  type MemoryChunkRow,
} from './db.js';
import { listHistoryFiles, readHistoryFile } from './history-log.js';

// ── Constants ─────────────────────────────────────────────────────────

const CHUNK_SIZE = 1600;
const CHUNK_OVERLAP = 320;
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// ── Chunking ──────────────────────────────────────────────────────────

/**
 * Split text into overlapping chunks for FTS indexing.
 */
function chunkText(text: string, chunkSize: number = CHUNK_SIZE, overlap: number = CHUNK_OVERLAP): string[] {
  if (text.length <= chunkSize) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start += chunkSize - overlap;
  }
  return chunks;
}

// ── Indexing ──────────────────────────────────────────────────────────

/**
 * Index all JSONL history files into FTS5.
 * Clears existing history chunks and re-indexes everything.
 */
function indexHistoryFiles(): number {
  const files = listHistoryFiles();
  let totalChunks = 0;

  for (const file of files) {
    const entries = readHistoryFile(file);
    const source = `history:${path.basename(file)}`;

    // Clear previous chunks for this source
    clearMemoryChunks(source);

    // Build combined text per conversation entry for context
    const texts = entries.map(e => {
      const prefix = e.dir === 'user' ? 'User' : 'Assistant';
      const toolInfo = e.tools && e.tools.length > 0 ? ` [tools: ${e.tools.join(', ')}]` : '';
      return `[${e.ts}] ${prefix} (chat ${e.chat})${toolInfo}: ${e.text}`;
    });

    // Chunk all entries from this file together
    const combined = texts.join('\n\n');
    const chunks = chunkText(combined);

    for (let i = 0; i < chunks.length; i++) {
      insertMemoryChunk(source, i, chunks[i]);
      totalChunks++;
    }
  }

  return totalChunks;
}

/**
 * Find and index all MEMORY.md files from Claude projects.
 */
function indexMemoryFiles(): number {
  let totalChunks = 0;

  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) return 0;

  try {
    const projectDirs = fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory());

    for (const dir of projectDirs) {
      const memoryPath = path.join(CLAUDE_PROJECTS_DIR, dir.name, 'memory', 'MEMORY.md');
      if (!fs.existsSync(memoryPath)) continue;

      const source = `memory:${dir.name}`;
      clearMemoryChunks(source);

      try {
        const content = fs.readFileSync(memoryPath, 'utf-8');
        const chunks = chunkText(content);

        for (let i = 0; i < chunks.length; i++) {
          insertMemoryChunk(source, i, chunks[i]);
          totalChunks++;
        }
      } catch (err) {
        console.error(`[MemorySearch] Failed to index ${memoryPath}:`, err);
      }
    }
  } catch (err) {
    console.error('[MemorySearch] Failed to scan project directories:', err);
  }

  return totalChunks;
}

/**
 * Full reindex: clear everything and rebuild from all sources.
 */
export function reindexAll(): { historyChunks: number; memoryChunks: number; total: number } {
  console.log('[MemorySearch] Starting full reindex...');
  const historyChunks = indexHistoryFiles();
  const memoryChunks = indexMemoryFiles();
  const total = historyChunks + memoryChunks;
  console.log(`[MemorySearch] Indexed ${total} chunks (${historyChunks} history, ${memoryChunks} memory)`);
  return { historyChunks, memoryChunks, total };
}

/**
 * Incremental index: only re-index today's history file and memory files.
 * Faster than full reindex for post-conversation updates.
 */
export function indexIncremental(): void {
  const files = listHistoryFiles();
  if (files.length === 0) return;

  // Only re-index the most recent file (today's)
  const todayFile = files[0];
  const source = `history:${path.basename(todayFile)}`;
  clearMemoryChunks(source);

  const entries = readHistoryFile(todayFile);
  const texts = entries.map(e => {
    const prefix = e.dir === 'user' ? 'User' : 'Assistant';
    return `[${e.ts}] ${prefix} (chat ${e.chat}): ${e.text}`;
  });

  const combined = texts.join('\n\n');
  const chunks = chunkText(combined);
  for (let i = 0; i < chunks.length; i++) {
    insertMemoryChunk(source, i, chunks[i]);
  }

  // Also re-index memory files (they're small, this is fast)
  indexMemoryFiles();
}

/**
 * Search the memory index.
 */
export function search(queryText: string, limit: number = 10): MemoryChunkRow[] {
  // Sanitize query for FTS5: escape special chars
  const sanitized = queryText
    .replace(/['"]/g, '')  // Strip quotes that confuse FTS5
    .trim();

  if (!sanitized) return [];

  try {
    return searchMemory(sanitized, limit);
  } catch (err) {
    console.error('[MemorySearch] Search error:', err);
    return [];
  }
}

/**
 * Get index statistics.
 */
export function getStats(): { totalChunks: number } {
  return { totalChunks: getMemoryChunkCount() };
}
