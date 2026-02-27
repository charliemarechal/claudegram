/**
 * SQLite persistence for scheduled jobs and memory search index.
 *
 * Uses better-sqlite3 (synchronous) for simplicity. The database lives at
 * ~/.claudegram/scheduler.db by default, configurable via SCHEDULER_DB_PATH.
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const DEFAULT_DB_DIR = path.join(os.homedir(), '.claudegram');
const DEFAULT_DB_PATH = path.join(DEFAULT_DB_DIR, 'scheduler.db');

let db: Database.Database | null = null;

export interface JobRow {
  id: number;
  chat_id: string;
  name: string;
  job_type: 'reminder' | 'claude';
  prompt: string;
  schedule_type: 'once' | 'cron' | 'interval';
  schedule_data: string;
  active: number; // SQLite boolean: 0 or 1
  auto_remove: number;
  notify_on_check: number;
  created_at: string;
  last_run_at: string | null;
}

export interface MemoryChunkRow {
  rowid: number;
  source: string;
  chunk_index: number;
  content: string;
  indexed_at: string;
}

export function getDb(dbPath?: string): Database.Database {
  if (db) return db;

  const resolvedPath = dbPath || DEFAULT_DB_PATH;
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  db = new Database(resolvedPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');

  initSchema(db);
  return db;
}

function initSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      name TEXT NOT NULL,
      job_type TEXT NOT NULL CHECK(job_type IN ('reminder', 'claude')),
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL CHECK(schedule_type IN ('once', 'cron', 'interval')),
      schedule_data TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      auto_remove INTEGER NOT NULL DEFAULT 0,
      notify_on_check INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_run_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_chat_id ON jobs(chat_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_active ON jobs(active);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks USING fts5(
      source,
      chunk_index UNINDEXED,
      content,
      indexed_at UNINDEXED,
      tokenize='porter unicode61'
    );
  `);
}

// ── Job CRUD ──────────────────────────────────────────────────────────

export function insertJob(
  chatId: string,
  name: string,
  jobType: 'reminder' | 'claude',
  prompt: string,
  scheduleType: 'once' | 'cron' | 'interval',
  scheduleData: string,
  autoRemove: boolean,
  notifyOnCheck: boolean,
): number {
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO jobs (chat_id, name, job_type, prompt, schedule_type, schedule_data, auto_remove, notify_on_check, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  const result = stmt.run(chatId, name, jobType, prompt, scheduleType, scheduleData, autoRemove ? 1 : 0, notifyOnCheck ? 1 : 0);
  return result.lastInsertRowid as number;
}

export function getActiveJobs(): JobRow[] {
  const database = getDb();
  return database.prepare('SELECT * FROM jobs WHERE active = 1').all() as JobRow[];
}

export function getJobsForChat(chatId: string): JobRow[] {
  const database = getDb();
  return database.prepare('SELECT * FROM jobs WHERE chat_id = ? AND active = 1 ORDER BY created_at DESC').all(chatId) as JobRow[];
}

export function getJobById(id: number): JobRow | undefined {
  const database = getDb();
  return database.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
}

export function deactivateJob(id: number): boolean {
  const database = getDb();
  const result = database.prepare('UPDATE jobs SET active = 0 WHERE id = ?').run(id);
  return result.changes > 0;
}

export function updateLastRun(id: number): void {
  const database = getDb();
  database.prepare("UPDATE jobs SET last_run_at = datetime('now') WHERE id = ?").run(id);
}

// ── Memory Search ─────────────────────────────────────────────────────

export function clearMemoryChunks(source?: string): void {
  const database = getDb();
  if (source) {
    database.prepare("DELETE FROM memory_chunks WHERE source = ?").run(source);
  } else {
    database.prepare("DELETE FROM memory_chunks").run();
  }
}

export function insertMemoryChunk(source: string, chunkIndex: number, content: string): void {
  const database = getDb();
  database.prepare(`
    INSERT INTO memory_chunks (source, chunk_index, content, indexed_at)
    VALUES (?, ?, ?, datetime('now'))
  `).run(source, chunkIndex, content);
}

export function searchMemory(queryText: string, limit: number = 20): MemoryChunkRow[] {
  const database = getDb();
  // FTS5 match with BM25 ranking
  const stmt = database.prepare(`
    SELECT source, chunk_index, content, indexed_at, rank
    FROM memory_chunks
    WHERE memory_chunks MATCH ?
    ORDER BY rank
    LIMIT ?
  `);
  return stmt.all(queryText, limit) as MemoryChunkRow[];
}

export function getMemoryChunkCount(): number {
  const database = getDb();
  const row = database.prepare('SELECT COUNT(*) as count FROM memory_chunks').get() as { count: number };
  return row.count;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
