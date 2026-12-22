import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceCwdOf } from '../src/host/session-cwd.ts'
import { apply } from '../src/index.ts'
import { encodeHtmlUrl } from '../src/shared/html-route.ts'
import type { SidebarWebRoute, SidebarWebUpgradeRoute } from '../src/shared/context-types.ts'
import { removeTree } from './temp-tree.ts'

const launchExternalMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ started: true as const })))
vi.mock('../src/host/fs/open-external.ts', () => ({ launchExternal: launchExternalMock }))

interface WireResult {
  status: number
  body: string
}

const roots: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  launchExternalMock.mockClear()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const root of roots.splice(0)) removeTree(root)
})

function response(): { result: WireResult; res: Parameters<SidebarWebRoute['handler']>[1] } {
  const result: WireResult = { status: 200, body: '' }
  const res = {
    writeHead: (status: number) => { result.status = status },
    end: (chunk?: unknown) => { result.body += String(chunk ?? '') },
  }
  return { result, res: res as never }
}

async function invokeJson(route: SidebarWebRoute, method: string, payload: unknown): Promise<WireResult> {
  const body = Buffer.from(JSON.stringify(payload))
  const req = {
    method: 'POST',
    url: `/sidebar/api/${method}`,
    headers: { host: '127.0.0.1:3080' },
    [Symbol.asyncIterator]: async function* () { yield body },
  }
  const { result, res } = response()
  await route.handler(req as never, res)
  return result
}

async function invokeRoute(
  route: SidebarWebRoute,
  method: 'GET' | 'POST',
  url: string,
  body = '',
): Promise<WireResult & { reads: number }> {
  let reads = 0
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3080' },
    [Symbol.asyncIterator]: async function* () {
      reads += 1
      yield Buffer.from(body)
    },
  }
  const { result, res } = response()
  await route.handler(req as never, res)
  return { ...result, reads }
}

function errorOf(result: WireResult): { ok: boolean; error?: { code?: string; message?: string } } {
  return JSON.parse(result.body) as { ok: boolean; error?: { code?: string; message?: string } }
}

function mountRejecting(workspace: string): {
  routes: SidebarWebRoute[]
  waterfall: ReturnType<typeof vi.fn>
} {
  const routes: SidebarWebRoute[] = []
  const waterfall = vi.fn(async (event: string, request: unknown, _next: () => Promise<unknown>) => {
    expect(event).toBe('dsh-better-sidebar/workspace-access')
    expect(request).toEqual({ sessionId: 'blocked-session', cwd: workspace, workspaceRoot: workspace })
    throw new Error('workspace belongs to a remote host')
  })
  const ctx = {
    connection: { admit: () => ({ peer: null }) },
    waterfall,
    webServer: {
      register: (route: SidebarWebRoute) => { routes.push(route); return () => {} },
      registerUpgrade: (_route: SidebarWebUpgradeRoute) => () => {},
    },
    sessions: { get: () => ({ header: { cwd: workspace }, snapshotEvents: () => [] }) },
    tools: { register: () => () => {} },
    effect: (fn: () => void | (() => void | Promise<void>)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject: (deps: readonly string[], callback: (sctx: never) => void) => {
      if (deps.includes('connection.authentication')) callback({ connection: { admit: () => ({ peer: null }) } } as never)
      return () => {}
    },
    on: () => () => {},
    get: () => undefined,
  }
  apply(ctx as never)
  return { routes, waterfall }
}

describe('workspace-access authorization gate', () => {
  it('denies a listener returning true without calling next', async () => {
    const ctx = {
      sessions: { get: () => ({ header: { cwd: '/workspace' } }) },
      get: () => undefined,
      waterfall: async () => true,
    }
    await expect(workspaceCwdOf(ctx as never, 'blocked-session')).rejects.toMatchObject({
      code: 'workspace-unavailable', status: 409,
    })
  })

  it('blocks local filesystem and process surfaces before they act', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-sidebar-workspace-access-'))
    roots.push(workspace)
    const existing = join(workspace, 'existing.txt')
    writeFileSync(existing, 'unchanged')

    const { routes, waterfall } = mountRejecting(workspace)
    const route = (path: string): SidebarWebRoute => {
      const found = routes.find(candidate => candidate.path === path)
      if (found === undefined) throw new Error(`test setup: ${path} route was not registered`)
      return found
    }
    const blocked = (result: WireResult): void => {
      expect(result.status).toBe(409)
      expect(errorOf(result)).toMatchObject({
        ok: false,
        error: { code: 'workspace-unavailable', message: 'Host-local workspace actions are unavailable for this Session' },
      })
    }

    // JSON Files mutation: the gate runs before createWorkspaceFile can touch disk.
    const created = join(workspace, 'blocked.txt')
    const json = await invokeJson(route('/sidebar/api'), 'fs.createFile', {
      sessionId: 'blocked-session',
      path: workspace,
      name: 'blocked.txt',
    })
    blocked(json)
    expect(existsSync(created)).toBe(false)

    blocked(await invokeJson(route('/sidebar/api'), 'git.status', { sessionId: 'blocked-session' }))
    const uploadQuery = new URLSearchParams({ sessionId: 'blocked-session', dir: workspace, relativePath: 'blocked.txt' })
    const upload = await invokeRoute(route('/sidebar/upload'), 'POST', `/sidebar/upload?${uploadQuery}`, 'blocked')
    blocked(upload)
    expect(upload.reads).toBe(0)
    expect(existsSync(created)).toBe(false)

    // Raw editor save: authorization also precedes body consumption and writes.
    const query = new URLSearchParams({ sessionId: 'blocked-session', path: existing })
    const write = await invokeRoute(route('/sidebar/write'), 'POST', `/sidebar/write?${query}`, 'changed')
    blocked(write)
    expect(write.reads).toBe(0)
    expect(readFileSync(existing, 'utf8')).toBe('unchanged')

    blocked(await invokeRoute(route('/sidebar/archive'), 'GET', '/sidebar/archive?sessionId=blocked-session&id=blocked'))

    // Both local streaming surfaces stop before stat/open/createReadStream.
    const mediaQuery = new URLSearchParams({ sessionId: 'blocked-session', path: existing })
    blocked(await invokeRoute(route('/sidebar/file'), 'GET', `/sidebar/file?${mediaQuery}`))
    blocked(await invokeRoute(route('/sidebar/html'), 'GET', encodeHtmlUrl('blocked-session', existing)))

    // A valid reveal action would spawn an opener; rejection must win first.
    const opened = await invokeJson(route('/sidebar/api'), 'open.external', {
      sessionId: 'blocked-session',
      action: 'reveal',
      path: existing,
    })
    blocked(opened)
    expect(launchExternalMock).not.toHaveBeenCalled()

    expect(waterfall).toHaveBeenCalledTimes(8)
  })
})
