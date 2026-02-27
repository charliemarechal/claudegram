/**
 * JSONL conversation logger -- append-only log of every message exchange.
 *
 * Writes one line per event to ~/.claudegram/history/YYYY-MM-DD.jsonl.
 * Each line is a JSON object with timestamp, direction, chat ID, text,
 * and (for assistant messages) which tools were used.
 *
 * This log is the source data for the memory search FTS5 index.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const HISTORY_DIR = path.join(os.homedir(), '.claudegram', 'history');

interface HistoryEntry {
  ts: string;
  dir: 'user' | 'assistant';
  chat: string;
  text: string;
  media: string | null;
  tools?: string[];
}

function ensureDir(): void {
  if (!fs.existsSync(HISTORY_DIR)) {
    fs.mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
  }
}

function getLogPath(): string {
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return path.join(HISTORY_DIR, `${date}.jsonl`);
}

/**
 * Append a single entry to today's JSONL log file.
 */
function appendEntry(entry: HistoryEntry): void {
  try {
    ensureDir();
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(getLogPath(), line, { mode: 0o600 });
  } catch (err) {
    console.error('[HistoryLog] Failed to write entry:', err);
  }
}

/**
 * Log a user message.
 */
export function logUserMessage(chatId: string, text: string, media?: string): void {
  appendEntry({
    ts: new Date().toISOString(),
    dir: 'user',
    chat: chatId,
    text,
    media: media || null,
  });
}

/**
 * Log an assistant response.
 */
export function logAssistantMessage(chatId: string, text: string, tools?: string[]): void {
  appendEntry({
    ts: new Date().toISOString(),
    dir: 'assistant',
    chat: chatId,
    text,
    media: null,
    tools: tools && tools.length > 0 ? tools : undefined,
  });
}

/**
 * Get the history directory path (for indexing).
 */
export function getHistoryDir(): string {
  return HISTORY_DIR;
}

/**
 * List all JSONL history files, sorted newest first.
 */
export function listHistoryFiles(): string[] {
  try {
    ensureDir();
    return fs.readdirSync(HISTORY_DIR)
      .filter(f => f.endsWith('.jsonl'))
      .sort()
      .reverse()
      .map(f => path.join(HISTORY_DIR, f));
  } catch {
    return [];
  }
}

/**
 * Read and parse all entries from a JSONL file.
 */
export function readHistoryFile(filePath: string): HistoryEntry[] {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return content
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => {
        try {
          return JSON.parse(line) as HistoryEntry;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is HistoryEntry => entry !== null);
  } catch {
    return [];
  }
}
