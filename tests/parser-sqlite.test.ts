import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import {
  type SessionCache,
  type ProviderSection,
  type CachedFile,
  emptyCache,
  loadCache,
  saveCache,
} from '../src/session-cache.js'
import { extractDbPath, extractSessionId } from '../src/parser.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'parser-sqlite-test-'))
  process.env['CODEBURN_CACHE_DIR'] = tmpDir
})

afterEach(async () => {
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(tmpDir, { recursive: true, force: true })
})

function makeCachedFile(overrides: Partial<CachedFile> = {}): CachedFile {
  return {
    fingerprint: { dev: 1, ino: 100, mtimeMs: 1000, sizeBytes: 5000 },
    mcpInventory: [],
    turns: [],
    ...overrides,
  }
}

// ── extractDbPath / extractSessionId ───────────────────────────────────

describe('extractDbPath', () => {
  it('returns DB path from compound path', () => {
    expect(extractDbPath('/home/user/.local/share/opencode/opencode.db:sess-1')).toBe('/home/user/.local/share/opencode/opencode.db')
  })

  it('returns original path for non-compound paths', () => {
    expect(extractDbPath('/home/user/session.jsonl')).toBe('/home/user/session.jsonl')
  })

  it('handles Windows compound paths', () => {
    expect(extractDbPath('C:\\Users\\foo\\opencode.db:sess-1')).toBe('C:\\Users\\foo\\opencode.db')
  })

  it('handles multiple .db: occurrences by using lastIndexOf', () => {
    expect(extractDbPath('/path/to/my.db:backup:session-1')).toBe('/path/to/my.db')
    expect(extractSessionId('/path/to/my.db:backup:session-1')).toBe('backup:session-1')
  })
})

describe('extractSessionId', () => {
  it('returns session ID from compound path', () => {
    expect(extractSessionId('/home/user/opencode.db:sess-1')).toBe('sess-1')
  })

  it('returns original path for non-compound paths', () => {
    expect(extractSessionId('/home/user/session.jsonl')).toBe('/home/user/session.jsonl')
  })

  it('handles Windows compound paths', () => {
    expect(extractSessionId('C:\\Users\\foo\\opencode.db:sess-1')).toBe('sess-1')
  })
})

// ── sqliteSessionIndex round-trip ──────────────────────────────────────

describe('sqliteSessionIndex cache round-trip', () => {
  it('preserves index through save and load', async () => {
    const cache: SessionCache = {
      version: 4,
      providers: {
        opencode: {
          envFingerprint: 'abc',
          files: {
            '/path/db.db:sess-1': makeCachedFile(),
          },
          sqliteSessionIndex: {
            '/path/db.db': { 'sess-1': 1700000000000 },
          },
        },
      },
    }

    await saveCache(cache)
    const loaded = await loadCache()
    expect(loaded.providers['opencode']?.sqliteSessionIndex).toEqual({
      '/path/db.db': { 'sess-1': 1700000000000 },
    })
  })

  it('accepts v4 cache without sqliteSessionIndex', async () => {
    const cache: SessionCache = {
      version: 4,
      providers: {
        opencode: {
          envFingerprint: 'abc',
          files: {},
        },
      },
    }

    await saveCache(cache)
    const loaded = await loadCache()
    expect(loaded.providers['opencode']?.sqliteSessionIndex).toBeUndefined()
  })
})
