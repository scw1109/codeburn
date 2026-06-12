import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm, utimes } from 'fs/promises'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { isSqliteAvailable } from '../src/sqlite.js'
import { parseProviderSources } from '../src/parser.js'
import { emptyCache, loadCache, saveCache, type SessionCache } from '../src/session-cache.js'
import * as sqliteSessionParser from '../src/providers/sqlite-session-parser.js'

const skipUnlessSqlite = isSqliteAvailable() ? describe : describe.skip

let tmpDir: string

type TestDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): unknown }
  close(): void
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'parser-sqlite-int-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(tmpDir, { recursive: true, force: true })
})

function createTestDb(dir: string): string {
  const ocDir = join(dir, 'opencode')
  mkdirSync(ocDir, { recursive: true })
  const dbPath = join(ocDir, 'opencode.db')

  const { DatabaseSync: Database } = require('node:sqlite')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL,
      version TEXT NOT NULL, time_created INTEGER, time_updated INTEGER,
      time_archived INTEGER
    )
  `)
  db.exec(`
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE part (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL,
      session_id TEXT NOT NULL, time_created INTEGER,
      time_updated INTEGER, data TEXT NOT NULL
    )
  `)
  db.close()
  return dbPath
}

function createTestDbWithoutTimeUpdated(dir: string): string {
  const ocDir = join(dir, 'opencode')
  mkdirSync(ocDir, { recursive: true })
  const dbPath = join(ocDir, 'opencode.db')

  const { DatabaseSync: Database } = require('node:sqlite')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL,
      version TEXT NOT NULL, time_created INTEGER, time_archived INTEGER
    )
  `)
  db.exec(`
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      time_created INTEGER, data TEXT NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE part (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL,
      session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL
    )
  `)
  db.close()
  return dbPath
}

function withTestDb(dbPath: string, fn: (db: TestDb) => void): void {
  const { DatabaseSync: Database } = require('node:sqlite')
  const db = new Database(dbPath)
  fn(db)
  db.close()
}

function insertSession(db: TestDb, id: string, opts: { time_created?: number; time_updated?: number } = {}): void {
  db.prepare(`
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, time_archived, parent_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    'proj-1',
    'slug-1',
    '/home/user/myproject',
    'My Project',
    '1.0',
    opts.time_created ?? 1700000000000,
    opts.time_updated ?? opts.time_created ?? 1700000000000,
    null,
    null,
  )
}

function insertMessage(db: TestDb, id: string, sessionId: string, timeCreated: number, data: Record<string, unknown>): void {
  db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`)
    .run(id, sessionId, timeCreated, JSON.stringify(data))
}

function insertPart(db: TestDb, id: string, messageId: string, sessionId: string, data: Record<string, unknown>): void {
  db.prepare(`INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, ?, ?)`)
    .run(id, messageId, sessionId, JSON.stringify(data))
}

function getSessionIds(projects: Awaited<ReturnType<typeof parseProviderSources>>): string[] {
  return projects.flatMap(p => p.sessions.map(s => s.sessionId))
}

function getDbPath(cache: SessionCache, provider: string, sessionId: string): string | undefined {
  const files = cache.providers[provider]?.files
  if (!files) return undefined
  for (const path of Object.keys(files)) {
    if (path.endsWith(`:${sessionId}`)) return path
  }
  return undefined
}

// ── 6.6 session-level reconciliation ─────────────────────────────────

skipUnlessSqlite('session-level reconciliation', () => {
  it('one session changed, others use cache (only 1 re-parsed)', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertSession(db, 'sess-2', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      insertMessage(db, 'msg-2', 'sess-2', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
      { path: `${dbPath}:sess-2`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    const projects1 = await parseProviderSources('opencode', sources, new Set(), diskCache)
    expect(getSessionIds(projects1)).toContain('sess-1')
    expect(getSessionIds(projects1)).toContain('sess-2')

    withTestDb(dbPath, (db) => {
      db.prepare(`UPDATE session SET time_updated = ? WHERE id = ?`).run(2000, 'sess-2')
    })
    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    const sources2 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
      { path: `${dbPath}:sess-2`, project: 'myproject', timeUpdated: 2000 },
    ]

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    const projects2 = await parseProviderSources('opencode', sources2, new Set(), diskCache)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![1]).toEqual(['sess-2'])
    expect(getSessionIds(projects2)).toContain('sess-1')
    expect(getSessionIds(projects2)).toContain('sess-2')
  })

  // ── 6.7 DB fingerprint unchanged ───────────────────────────────────

  it('DB fingerprint unchanged — no sessions re-parsed', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    const projects1 = await parseProviderSources('opencode', sources, new Set(), diskCache)
    expect(getSessionIds(projects1)).toContain('sess-1')

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    const projects2 = await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(spy).not.toHaveBeenCalled()
    expect(getSessionIds(projects2)).toContain('sess-1')
  })

  // ── 6.8 new session not in index ───────────────────────────────────

  it('new session not in index — correctly detected and parsed', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources1 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    const projects1 = await parseProviderSources('opencode', sources1, new Set(), diskCache)
    expect(getSessionIds(projects1)).toContain('sess-1')

    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-2', { time_created: 2000, time_updated: 2000 })
      insertMessage(db, 'msg-2', 'sess-2', 2000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })
    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    const sources2 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
      { path: `${dbPath}:sess-2`, project: 'myproject', timeUpdated: 2000 },
    ]

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    const projects2 = await parseProviderSources('opencode', sources2, new Set(), diskCache)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![1]).toEqual(['sess-2'])
    expect(getSessionIds(projects2)).toContain('sess-1')
    expect(getSessionIds(projects2)).toContain('sess-2')
  })

  // ── 6.9 deleted session ────────────────────────────────────────────

  it('deleted session — pruned from files and sqliteSessionIndex', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertSession(db, 'sess-2', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      insertMessage(db, 'msg-2', 'sess-2', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
      { path: `${dbPath}:sess-2`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-2`]).toBeDefined()
    expect(diskCache.providers['opencode']?.sqliteSessionIndex?.[dbPath]?.['sess-2']).toBe(1000)

    withTestDb(dbPath, (db) => {
      db.prepare(`UPDATE session SET time_archived = ? WHERE id = ?`).run(1, 'sess-2')
    })
    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    const sources2 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    await parseProviderSources('opencode', sources2, new Set(), diskCache)

    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-2`]).toBeUndefined()
    expect(diskCache.providers['opencode']?.sqliteSessionIndex?.[dbPath]?.['sess-2']).toBeUndefined()
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]).toBeDefined()
    expect(diskCache.providers['opencode']?.sqliteSessionIndex?.[dbPath]?.['sess-1']).toBe(1000)
  })

  // ── 6.10 deleted DB ────────────────────────────────────────────────

  it('deleted DB — entire DB path purged from sqliteSessionIndex and all associated files removed', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]).toBeDefined()
    expect(diskCache.providers['opencode']?.sqliteSessionIndex?.[dbPath]).toBeDefined()

    await rm(dbPath)

    await parseProviderSources('opencode', [], new Set(), diskCache)

    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]).toBeUndefined()
    expect(diskCache.providers['opencode']?.sqliteSessionIndex?.[dbPath]).toBeUndefined()
  })

  // ── 6.12 timeUpdated === undefined fallback ────────────────────────

  it('timeUpdated === undefined fallback — falls back to current file-level fingerprinting', async () => {
    const dbPath = createTestDbWithoutTimeUpdated(tmpDir)
    withTestDb(dbPath, (db) => {
      db.prepare(`
        INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_archived, parent_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('sess-1', 'proj-1', 'slug-1', '/home/user/myproject', 'My Project', '1.0', 1000, null, null)
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject' },
    ]

    const diskCache = emptyCache()
    const projects = await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(getSessionIds(projects)).toContain('sess-1')
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]).toBeDefined()
  })

  // ── 6.13 failed marker with unchanged session ────────────────────────

  it('failed marker with unchanged session — preserved, not retried', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    const fp = diskCache.providers['opencode']!.files[`${dbPath}:sess-1`]!.fingerprint
    diskCache.providers['opencode']!.files[`${dbPath}:sess-1`] = {
      fingerprint: fp,
      mcpInventory: [],
      turns: [],
      failed: true,
    }

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(spy).not.toHaveBeenCalled()
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]?.failed).toBe(true)
  })

  // ── 6.14 failed marker with changed session ────────────────────────

  it('failed marker with changed session — re-parsed, marker cleared', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    const fp = diskCache.providers['opencode']!.files[`${dbPath}:sess-1`]!.fingerprint
    diskCache.providers['opencode']!.files[`${dbPath}:sess-1`] = {
      fingerprint: fp,
      mcpInventory: [],
      turns: [],
      failed: true,
    }

    withTestDb(dbPath, (db) => {
      db.prepare(`UPDATE session SET time_updated = ? WHERE id = ?`).run(2000, 'sess-1')
    })
    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    const sources2 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 2000 },
    ]

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    await parseProviderSources('opencode', sources2, new Set(), diskCache)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![1]).toEqual(['sess-1'])
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]?.failed).toBeUndefined()
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]?.turns.length).toBeGreaterThan(0)
  })

  // ── 6.16 empty changed set after fingerprint change ────────────────

  it('empty changed set after fingerprint change — no sessions re-parsed, fingerprint not updated', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    const oldFp = diskCache.providers['opencode']!.files[`${dbPath}:sess-1`]!.fingerprint

    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    delete (diskCache as { _dirty?: boolean })._dirty

    const spy = vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser')
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    expect(spy).not.toHaveBeenCalled()
    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]?.fingerprint.mtimeMs).toBe(oldFp.mtimeMs)
    expect((diskCache as { _dirty?: boolean })._dirty).toBeFalsy()
  })

  // ── 6.17 SQLite BUSY error during batch parse ──────────────────────

  it('SQLite BUSY error during batch parse — graceful failure, cache entries preserved', async () => {
    const dbPath = createTestDb(tmpDir)
    withTestDb(dbPath, (db) => {
      insertSession(db, 'sess-1', { time_created: 1000, time_updated: 1000 })
      insertMessage(db, 'msg-1', 'sess-1', 1000, {
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })

    const sources = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 1000 },
    ]

    const diskCache = emptyCache()
    await parseProviderSources('opencode', sources, new Set(), diskCache)

    const oldTurns = diskCache.providers['opencode']!.files[`${dbPath}:sess-1`]!.turns
    expect(oldTurns.length).toBeGreaterThan(0)

    withTestDb(dbPath, (db) => {
      db.prepare(`UPDATE session SET time_updated = ? WHERE id = ?`).run(2000, 'sess-1')
    })
    const now = Date.now()
    await utimes(dbPath, new Date(now + 5000), new Date(now + 5000))

    const sources2 = [
      { path: `${dbPath}:sess-1`, project: 'myproject', timeUpdated: 2000 },
    ]

    vi.spyOn(sqliteSessionParser, 'createSqliteBatchParser').mockImplementation(() => {
      return {
        async *parse() {
          const err = new Error('database is locked')
          ;(err as { code?: string }).code = 'SQLITE_BUSY'
          throw err
        },
      }
    })

    await parseProviderSources('opencode', sources2, new Set(), diskCache)

    expect(diskCache.providers['opencode']?.files[`${dbPath}:sess-1`]?.turns).toEqual(oldTurns)
  })
})

// ── 6.20 downgraded CodeBurn loads v4 cache with sqliteSessionIndex ──

describe('downgrade compatibility', () => {
  it('downgraded CodeBurn loads v4 cache with sqliteSessionIndex — field ignored, cache accepted', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'codeburn-downgrade-test-'))
    process.env['CODEBURN_CACHE_DIR'] = cacheDir

    const cache: SessionCache = {
      version: 4,
      providers: {
        opencode: {
          envFingerprint: 'abc',
          files: {},
          sqliteSessionIndex: {
            '/path/to/db.db': { 'sess-1': 1700000000000 },
          },
        },
      },
    }

    await saveCache(cache)
    const loaded = await loadCache()

    expect(loaded.version).toBe(4)
    expect(loaded.providers['opencode']?.sqliteSessionIndex).toEqual({
      '/path/to/db.db': { 'sess-1': 1700000000000 },
    })

    delete process.env['CODEBURN_CACHE_DIR']
    await rm(cacheDir, { recursive: true, force: true })
  })
})
