/**
 * Smoke test for dsh-workspace-relocator — no DSH process required.
 * Mirrors the real registry contract that matters for route A:
 *   - workspace.path is the canonical directory;
 *   - attachSession validates realpath(header.cwd) === workspace.path;
 *   - sessionIds are filtered by the canonical cwd index;
 *   - create/delete/insertBefore maintain durable order.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { apply, relocate, scan, startupPass, syncMarkers } from '../lib/index.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class MockWorkspace {
  constructor(registry, record) {
    this.registry = registry
    this.id = record.id
    this.title = record.title
    this.sessionIdsRaw = [...record.sessionIds]
  }

  get path() {
    const record = this.registry.records.get(this.id)
    assert.ok(record, `mock registry lost record '${this.id}' (keys: ${[...this.registry.records.keys()].join(',')})`)
    return record.path
  }

  get sessionIds() {
    return this.sessionIdsRaw.filter((id) => {
      const header = this.registry.headers.get(id)
      if (header === undefined) return false
      try {
        return this.registry.realpathSync(header.cwd) === this.path
      } catch {
        return true // ENOENT keeps membership until the path resolves again
      }
    })
  }

  async status() {
    try {
      return (await fsp.stat(this.path)).isDirectory() ? 'ok' : 'missing-dir'
    } catch {
      return 'missing-dir'
    }
  }

  async attachSession(id) {
    const header = this.registry.headers.get(id)
    assert.ok(header, `missing header ${id}`)
    const resolved = await fsp.realpath(header.cwd)
    if (resolved !== this.path) {
      throw new Error(`cwd resolves to '${resolved}', not '${this.path}'`)
    }
    // The real registry remembers the resolved cwd on attach; the mock must
    // mirror that or its membership filter would drop the new sessions.
    await this.registry.remember(header.cwd)
    if (!this.sessionIdsRaw.includes(id)) this.sessionIdsRaw.unshift(id)
    await this.registry.persist()
  }
}

class MockRegistry {
  constructor() {
    this.records = new Map()
    this.order = []
    this.headers = new Map()
    this.entities = new Map()
  }

  realpathSync(path) {
    // Test-only synchronous realpath: resolve junctions via fs.statSync? Use
    // the async value cached by the last realpath call for comparisons.
    return this.realpathCache?.get(path.toLowerCase()) ?? path
  }

  async remember(path) {
    const resolved = await fsp.realpath(path)
    this.realpathCache ??= new Map()
    this.realpathCache.set(path.toLowerCase(), resolved)
    return resolved
  }

  async persist() {}

  list() {
    return this.order.map(id => this.entities.get(id))
  }

  get(id) {
    return this.entities.get(id)
  }

  async seed(record) {
    this.records.set(record.id, { ...record })
    this.entities.set(record.id, new MockWorkspace(this, record))
    this.order.unshift(record.id)
    await this.remember(record.path)
  }

  async create(path, title) {
    const canonical = await fsp.realpath(path)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    const id = `ws-${this.entities.size + 1}-${Date.now()}`
    const record = { id, path: canonical, title: title ?? 'ws', sessionIds: [] }
    this.records.set(id, record)
    const entity = new MockWorkspace(this, record)
    this.entities.set(id, entity)
    this.order.unshift(id)
    return entity
  }

  async delete(id) {
    if (!this.entities.has(id)) return false
    this.entities.delete(id)
    this.records.delete(id)
    this.order = this.order.filter(entry => entry !== id)
    return true
  }

  async insertBefore(id, beforeId) {
    assert.ok(this.order.includes(id))
    assert.ok(beforeId === undefined || this.order.includes(beforeId))
    const without = this.order.filter(entry => entry !== id)
    const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
    this.order = [...without.slice(0, at), id, ...without.slice(at)]
    return this.order
  }

  async resolveByPath(path) {
    const canonical = await fsp.realpath(path)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    return undefined
  }
}

const ctx = {
  workspaceRegistry: undefined,
  tools: { register: (def) => { registered.push(def) } },
  logger: { info() {}, warn() {}, error() {} },
  effect: (cb) => { cb() },
}
const registered = []

const config = {
  markerName: '.dsh-workspace.json',
  writeMarkers: true,
  autoRelocate: true,
  maxDepth: 3,
  scanTimeoutMs: 20000,
}

async function scenarioRenameInPlace() {
  const base = await fsp.mkdtemp(join(os.tmpdir(), 'wsr-'))
  const docs = join(base, 'docs')
  const oldPath = join(docs, 'proj')
  const movedPath = join(docs, 'proj-renamed')
  await fsp.mkdir(oldPath, { recursive: true })
  await fsp.writeFile(join(oldPath, 'a.txt'), 'hello')
  const registry = new MockRegistry()
  registry.headers.set('s1', { cwd: oldPath })
  registry.headers.set('s2', { cwd: oldPath })
  await registry.seed({ id: 'ws-old', path: oldPath, title: 'proj', sessionIds: ['s2', 's1'] })
  await fsp.writeFile(join(oldPath, '.dsh-workspace.json'), JSON.stringify({ version: 1, id: 'ws-old', path: oldPath }))

  // The user renames the folder: old path disappears.
  await fsp.rename(oldPath, movedPath)

  await startupPass(ctx, registry, config)

  const list = registry.list()
  assert.equal(list.length, 1, 'stale registration replaced by exactly one workspace')
  const ws = list[0]
  assert.notEqual(ws.id, 'ws-old', 'new workspace id')
  assert.equal(ws.path, await fsp.realpath(movedPath), 'workspace points at moved canonical path')
  assert.deepEqual([...ws.sessionIds].sort(), ['s1', 's2'], 'both sessions re-attached')
  assert.equal((await fsp.realpath(oldPath)), ws.path, 'old path is a junction to the moved dir')
  const marker = JSON.parse(await fsp.readFile(join(movedPath, '.dsh-workspace.json'), 'utf8'))
  assert.equal(marker.id, ws.id, 'marker rewritten with the new id')

  // Re-running the pass must be a no-op (nothing missing any more).
  await startupPass(ctx, registry, config)
  assert.equal(registry.list().length, 1)

  await fsp.rm(oldPath, { force: true })
  await fsp.rm(base, { recursive: true, force: true })
}

async function scenarioExplicitRelocateAndScan() {
  const base = await fsp.mkdtemp(join(os.tmpdir(), 'wsr-'))
  const oldPath = join(base, 'work', 'repo')
  const movedPath = join(base, 'elsewhere', 'repo2')
  await fsp.mkdir(oldPath, { recursive: true })
  await fsp.mkdir(join(base, 'elsewhere'), { recursive: true })
  const registry = new MockRegistry()
  registry.headers.set('s1', { cwd: oldPath })
  await registry.seed({ id: 'ws-1', path: oldPath, title: 'repo', sessionIds: ['s1'] })
  await fsp.writeFile(join(oldPath, '.dsh-workspace.json'), JSON.stringify({ version: 1, id: 'ws-1', path: oldPath }))
  await fsp.rename(oldPath, movedPath)

  const dry = await relocate(ctx, registry, { workspace_id: 'ws-1', new_path: movedPath, dry_run: true }, config)
  assert.equal(dry.dryRun, true)
  assert.equal(registry.list().length, 1, 'dry run does not mutate')
  assert.equal(registry.list()[0].id, 'ws-1')

  const scanResult = await scan(ctx, registry, { roots: [base] }, config)
  assert.equal(scanResult.candidates.length, 1)
  assert.equal(await fsp.realpath(scanResult.candidates[0].foundAt), await fsp.realpath(movedPath))

  const repairResult = await scan(ctx, registry, { roots: [base], repair: true }, config)
  if (repairResult.repaired.length !== 1) console.error('repair detail:', JSON.stringify(repairResult, null, 2))
  assert.equal(repairResult.repaired.length, 1)
  assert.equal(registry.list().length, 1)
  assert.equal(registry.list()[0].path, await fsp.realpath(movedPath))
  assert.equal(await fsp.realpath(oldPath), await fsp.realpath(movedPath))

  await fsp.rm(oldPath, { force: true })
  await fsp.rm(base, { recursive: true, force: true })
}

async function scenarioGapRejection() {
  const base = await fsp.mkdtemp(join(os.tmpdir(), 'wsr-'))
  const oldPath = join(base, 'proj')
  const occupied = join(base, 'occupied')
  const movedPath = join(base, 'moved')
  await fsp.mkdir(oldPath, { recursive: true })
  await fsp.mkdir(occupied, { recursive: true })
  await fsp.mkdir(movedPath, { recursive: true })
  const registry = new MockRegistry()
  await registry.seed({ id: 'ws-1', path: oldPath, title: 'proj', sessionIds: [] })

  await assert.rejects(
    relocate(ctx, registry, { workspace_id: 'ws-1', new_path: movedPath }, config),
    /still exists/,
  )
  await fsp.rm(base, { recursive: true, force: true })
}

async function scenarioLateWorkspaceMarker() {
  const base = await fsp.mkdtemp(join(os.tmpdir(), 'wsr-'))
  const live = join(base, 'late')
  const moved = join(base, 'late-moved')
  await fsp.mkdir(live, { recursive: true })
  const registry = new MockRegistry()
  registry.headers.set('s1', { cwd: live })
  await registry.seed({ id: 'ws-late', path: live, title: 'late', sessionIds: ['s1'] })

  // Added after startup: no marker yet. The periodic pass must write one
  // while the directory is still there, otherwise a later rename is lost.
  assert.equal(await syncMarkers(ctx, registry, config), 1)
  const marker = JSON.parse(await fsp.readFile(join(live, '.dsh-workspace.json'), 'utf8'))
  assert.equal(marker.id, 'ws-late')
  assert.equal(await syncMarkers(ctx, registry, config), 0, 'second sync is a no-op')

  await fsp.rename(live, moved)
  const report = await scan(ctx, registry, { roots: [base], repair: true }, config)
  if (report.repaired.length !== 1) console.error('late marker repair detail:', JSON.stringify(report, null, 2))
  assert.equal(report.repaired.length, 1, 'scan repair finds the late workspace through its marker')
  assert.equal(await fsp.realpath(live), await fsp.realpath(moved))

  await fsp.rm(live, { force: true })
  await fsp.rm(base, { recursive: true, force: true })
}

async function scenarioToolRegistration() {
  const registry = new MockRegistry()
  const tools = []
  const fakeCtx = {
    workspaceRegistry: registry,
    tools: { register: (def) => tools.push(def) },
    logger: { info() {}, warn() {}, error() {} },
    effect: (cb) => { cb() },
  }
  apply(fakeCtx, { autoRelocate: false, writeMarkers: false })
  await sleep(10)
  assert.deepEqual(tools.map(t => t.name).sort(), ['workspace_relocate_apply', 'workspace_relocate_scan'])
  for (const tool of tools) {
    assert.ok(tool.execute !== undefined, `${tool.name} has execute`)
    assert.ok(tool.parameters !== undefined, `${tool.name} has parameters`)
    assert.equal(tool.output?.schema?.type, 'object', `${tool.name} output schema is an object`)
    assert.ok(Array.isArray(tool.output.schema.properties) === false)
    assert.equal(typeof tool.output.render, 'function', `${tool.name} output has render`)
    const blocks = tool.output.render({}, { missing: [], candidates: [], repaired: [], errors: [] })
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${tool.name} render returns content blocks`)
  }
  const applyTool = tools.find(tool => tool.name === 'workspace_relocate_apply')
  const scanTool = tools.find(tool => tool.name === 'workspace_relocate_scan')
  assert.deepEqual(applyTool.parameters.required, ['workspace_id', 'new_path'])
  assert.equal(scanTool.parameters.additionalProperties, false)
}

await scenarioRenameInPlace()
await scenarioExplicitRelocateAndScan()
await scenarioGapRejection()
await scenarioLateWorkspaceMarker()
await scenarioToolRegistration()
console.log('smoke test passed')
