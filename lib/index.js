/**
 * dsh-workspace-relocator — keep DSH workspace registrations attached to
 * directories that are renamed or moved.
 *
 * Why this exists: the workspace registry stores the `fs.realpath` of the
 * directory as its identity and never rewrites it. Sessions are grouped by the
 * canonical `header.cwd` of their stored header, and a new session may only be
 * created while the workspace path exists. Renaming or moving the folder
 * therefore turns the workspace into a permanent "missing-dir" ghost.
 *
 * Strategy (route A):
 *   1. Put the workspace root's marker file `.dsh-workspace.json` (id + path)
 *      beside the project files, so a moved folder can be recognized later.
 *   2. On startup / on demand, look for a marker whose id belongs to a missing
 *      workspace under the old location's parent (or caller-supplied roots).
 *   3. Repair without touching session logs: recreate the OLD path as a
 *      directory junction to the NEW path, register the new canonical path as
 *      a fresh workspace, re-attach every session (attach validates
 *      realpath(header.cwd) against the new path, which the junction
 *      satisfies), delete the stale registration and restore list order.
 *   4. Keep the junction permanently: every old session still resolves
 *      through it, and re-attaching or future moves stay valid.
 *
 * The plugin deliberately imports nothing from `@deepseek-ai/*`: a profile
 * `link:` package resolves bare specifiers from its own location, so the
 * plugin must be dependency-free at runtime.
 */

import { promises as fsp } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const name = 'workspace-relocator'

/** Cordis service dependency: the durable workspace registry. */
export const inject = ['workspaceRegistry', 'tools']

const VERSION = 1
const DEFAULT_MARKER = '.dsh-workspace.json'
const VOLUME_ROOT = /^(?:[a-zA-Z]:[\\/]?|\\\\[^\\/]+[\\/][^\\/]+[\\/]?)$/
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '$RECYCLE.BIN',
  'System Volume Information',
  'Windows',
  'Windows.old',
  'Recovery',
  '%SystemDrive%',
])

/** Fully materialized plugin configuration. */
function resolveConfig(raw) {
  const cfg = raw === null || typeof raw !== 'object' ? {} : raw
  return {
    markerName: typeof cfg.markerName === 'string' && cfg.markerName.length > 0 ? cfg.markerName : DEFAULT_MARKER,
    writeMarkers: cfg.writeMarkers !== false,
    autoRelocate: cfg.autoRelocate !== false,
    maxDepth: Number.isInteger(cfg.maxDepth) && cfg.maxDepth >= 0 && cfg.maxDepth <= 8 ? cfg.maxDepth : 3,
    scanTimeoutMs: Number.isInteger(cfg.scanTimeoutMs) && cfg.scanTimeoutMs >= 1000 ? cfg.scanTimeoutMs : 20000,
    markerSyncMs: Number.isInteger(cfg.markerSyncMs) && cfg.markerSyncMs >= 5000 ? cfg.markerSyncMs : 60000,
  }
}

/** Log through the Cordis logger when the context exposes one. */
function note(ctx, level, message) {
  try {
    const logger = ctx?.logger
    logger?.[level]?.(message)
  } catch {
    // Logging must never mask the real failure.
  }
}

function isVolumeRoot(path) {
  return VOLUME_ROOT.test(path) || /^[a-zA-Z]:$/.test(path)
}

async function pathExists(path) {
  try {
    await fsp.lstat(path)
    return true
  } catch {
    return false
  }
}

async function isDirectory(path) {
  try {
    return (await fsp.stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Remove a directory junction (or symlink) without ever touching its target. */
async function removeJunction(path) {
  try {
    await fsp.unlink(path)
    return
  } catch {
    // Windows junctions can answer EISDIR/EPERM to unlink; rmdir removes the
    // reparse point only.
  }
  await fsp.rmdir(path)
}

function samePath(left, right) {
  return typeof left === 'string' && typeof right === 'string'
    && left.toLowerCase() === right.toLowerCase()
}

/** Read and parse one marker file; malformed or foreign markers read as null. */
async function readMarker(dir, markerName) {
  try {
    const text = await fsp.readFile(join(dir, markerName), 'utf8')
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || typeof value.id !== 'string') return null
    return value
  } catch {
    return null
  }
}

/** Write the workspace marker; failures are reported but never fatal. */
async function writeMarker(ctx, ws, cfg) {
  if (isVolumeRoot(ws.path)) return false
  const file = join(ws.path, cfg.markerName)
  const payload = {
    version: VERSION,
    id: ws.id,
    path: ws.path,
    title: ws.title,
    updatedAt: new Date().toISOString(),
  }
  await fsp.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return true
}

/**
 * Keep markers in step with the registry. Workspaces created after startup
 * (the GUI "add workspace" action) have no marker until the next pass, and a
 * workspace without a marker cannot be found again after a rename, so this
 * runs at startup and then on a timer.
 */
async function syncMarkers(ctx, registry, cfg) {
  if (!cfg.writeMarkers) return 0
  let written = 0
  for (const ws of registry.list()) {
    try {
      if (isVolumeRoot(ws.path) || (await ws.status()) !== 'ok') continue
      const existing = await readMarker(ws.path, cfg.markerName)
      if (existing !== null && existing.id === ws.id && samePath(existing.path, ws.path)) continue
      if (await writeMarker(ctx, ws, cfg)) written += 1
    } catch (error) {
      note(ctx, 'warn', `workspace-relocator: marker sync failed for '${ws.path}': ${String(error)}`)
    }
  }
  return written
}

/**
 * Depth-first search for a directory below any root that carries a marker
 * referring to `workspace` (by id, or by the old canonical path it recorded).
 */
async function findMovedDirectory(workspace, roots, cfg, signal) {
  const deadline = Date.now() + cfg.scanTimeoutMs
  const queue = roots.map(root => ({ dir: resolve(root), depth: 0 }))
  const visited = new Set()
  while (queue.length > 0) {
    if (signal?.aborted === true) throw new Error('workspace-relocator: scan aborted')
    if (Date.now() > deadline) throw new Error(`workspace-relocator: scan timed out after ${cfg.scanTimeoutMs}ms`)
    const { dir, depth } = queue.shift()
    const key = dir.toLowerCase()
    if (visited.has(key)) continue
    visited.add(key)
    if (!(await isDirectory(dir))) continue

    const marker = await readMarker(dir, cfg.markerName)
    if (marker !== null && (marker.id === workspace.id || samePath(marker.path, workspace.path))) {
      if (!samePath(dir, workspace.path)) return { dir, marker }
    }
    if (depth >= cfg.maxDepth) continue

    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return undefined
}

/** Missing workspaces whose directory no longer resolves. */
async function missingWorkspaces(registry) {
  const missing = []
  for (const ws of registry.list()) {
    try {
      if ((await ws.status()) !== 'ok') missing.push(ws)
    } catch {
      missing.push(ws)
    }
  }
  return missing
}

/** Resolve the roots to scan for one workspace: explicit roots, else the old parent. */
function rootsFor(ws, explicitRoots) {
  if (Array.isArray(explicitRoots) && explicitRoots.length > 0) return explicitRoots
  if (isVolumeRoot(ws.path)) return []
  return [dirname(ws.path)]
}

/**
 * Relocate one workspace to its new directory: junction, new registration,
 * session re-attach, stale removal, order restore. Returns a JSON-friendly
 * summary; throws before any mutation when the preconditions fail.
 */
async function relocate(ctx, registry, args, cfg) {
  const workspaceId = String(args.workspace_id)
  const newPathInput = String(args.new_path)
  const dryRun = args.dry_run === true
  const createJunction = args.create_junction !== false
  const retitle = typeof args.retitle === 'string' && args.retitle.length > 0 ? args.retitle : undefined

  const old = registry.get(workspaceId)
  if (old === undefined) throw new Error(`workspace-relocator: unknown workspace '${workspaceId}'`)
  // Cache identity before any mutation: the entity's path getter reads the
  // registry record, which no longer exists after the stale delete.
  const oldId = old.id
  const oldPath = old.path
  const oldTitle = old.title
  if (isVolumeRoot(oldPath)) {
    throw new Error(`workspace-relocator: '${oldPath}' is a volume root and cannot be relocated`)
  }
  const newDir = resolve(newPathInput)
  if (!(await isDirectory(newDir))) {
    throw new Error(`workspace-relocator: new path '${newDir}' does not exist or is not a directory`)
  }
  const newCanonical = await fsp.realpath(newDir)
  if (samePath(newCanonical, oldPath)) {
    throw new Error('workspace-relocator: the new path is already the workspace path')
  }
  const occupied = await registry.resolveByPath(newCanonical)
  if (occupied !== undefined && occupied.id !== oldId) {
    throw new Error(`workspace-relocator: '${newCanonical}' is already owned by workspace '${occupied.id}'`)
  }

  const oldPathExists = await pathExists(oldPath)
  let junctionCreated = false
  if (oldPathExists) {
    let resolved
    try {
      resolved = await fsp.realpath(oldPath)
    } catch (error) {
      throw new Error(`workspace-relocator: old path '${oldPath}' exists but cannot be resolved: ${String(error)}`)
    }
    if (!samePath(resolved, newCanonical)) {
      throw new Error(
        `workspace-relocator: old path '${oldPath}' still exists (resolves to '${resolved}'); `
        + 'move or remove it first, then retry',
      )
    }
  } else if (!createJunction) {
    throw new Error(
      `workspace-relocator: old path '${oldPath}' is missing and create_junction=false; `
      + 'old sessions cannot keep resolving without it',
    )
  }

  const order = registry.list().map(ws => ws.id)
  const index = order.indexOf(oldId)
  const anchor = index >= 0 && index + 1 < order.length ? order[index + 1] : undefined
  const sessionIds = [...old.sessionIds]
  const title = retitle ?? oldTitle

  if (dryRun) {
    return {
      dryRun: true,
      workspaceId: oldId,
      oldPath,
      newPath: newCanonical,
      title,
      junctionNeeded: !oldPathExists,
      sessions: sessionIds.length,
      sessionIds,
    }
  }

  if (!oldPathExists) {
    await fsp.mkdir(dirname(oldPath), { recursive: true })
    try {
      await fsp.symlink(newCanonical, oldPath, 'junction')
      junctionCreated = true
    } catch (error) {
      throw new Error(`workspace-relocator: cannot create junction '${oldPath}' -> '${newCanonical}': ${String(error)}`)
    }
  }

  let created
  try {
    created = await registry.create(newCanonical, title)
  } catch (error) {
    if (junctionCreated) {
      try {
        await removeJunction(oldPath)
      } catch {
        // Leave the junction behind rather than masking the create failure.
      }
    }
    throw error
  }

  const attached = []
  const failed = []
  for (let i = sessionIds.length - 1; i >= 0; i -= 1) {
    const sessionId = sessionIds[i]
    try {
      await created.attachSession(sessionId)
      attached.push(sessionId)
    } catch (error) {
      failed.push({ sessionId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // Delete the stale registration only after every attach that can succeed.
  const deleted = await registry.delete(oldId)
  if (anchor !== undefined) {
    try {
      await registry.insertBefore(created.id, anchor)
    } catch {
      // Order restore is cosmetic; the relocation itself already committed.
    }
  }
  try {
    await writeMarker(ctx, created, cfg)
  } catch (error) {
    note(ctx, 'warn', `workspace-relocator: marker write after relocate failed: ${String(error)}`)
  }

  return {
    workspaceId: created.id,
    oldWorkspaceId: oldId,
    oldPath,
    path: created.path,
    title: created.title,
    deletedStaleRegistration: deleted === true,
    orderAnchor: anchor ?? null,
    junctionCreated,
    sessions: sessionIds.length,
    attached: attached.length,
    failed,
  }
}

/** Scan for moved workspaces; optionally repair the ones with a unique candidate. */
async function scan(ctx, registry, args, cfg, signal) {
  const explicit = Array.isArray(args.roots) ? args.roots.filter(root => typeof root === 'string') : []
  const maxDepth = Number.isInteger(args.max_depth) && args.max_depth >= 0 && args.max_depth <= 8
    ? args.max_depth
    : cfg.maxDepth
  const scanCfg = { ...cfg, maxDepth }
  const repair = args.repair === true
  const targets = args.workspace_id !== undefined
    ? [registry.get(String(args.workspace_id))].filter(ws => ws !== undefined)
    : await missingWorkspaces(registry)

  const missing = []
  const candidates = []
  const repaired = []
  const errors = []
  for (const ws of targets) {
    missing.push({ id: ws.id, title: ws.title, path: ws.path, sessions: ws.sessionIds.length })
    const roots = rootsFor(ws, explicit)
    if (roots.length === 0) continue
    let found
    try {
      found = await findMovedDirectory(ws, roots, scanCfg, signal)
    } catch (error) {
      errors.push({ workspaceId: ws.id, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (found === undefined) continue
    candidates.push({ workspaceId: ws.id, oldPath: ws.path, foundAt: found.dir, marker: found.marker })
    if (!repair) continue
    try {
      const result = await relocate(ctx, registry, {
        workspace_id: ws.id,
        new_path: found.dir,
        dry_run: false,
      }, cfg)
      repaired.push(result)
    } catch (error) {
      errors.push({ workspaceId: ws.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { missing, candidates, repaired, errors }
}

/** Startup maintenance: keep markers current, then auto-repair unambiguous moves. */
export async function startupPass(ctx, registry, cfg, signal) {
  await syncMarkers(ctx, registry, cfg)
  if (!cfg.autoRelocate) return
  for (const ws of await missingWorkspaces(registry)) {
    const oldPath = ws.path
    if (isVolumeRoot(oldPath)) continue
    try {
      const found = await findMovedDirectory(ws, [dirname(oldPath)], cfg, signal)
      if (found === undefined) continue
      const result = await relocate(ctx, registry, {
        workspace_id: ws.id,
        new_path: found.dir,
        dry_run: false,
      }, cfg)
      note(ctx, 'info',
        `workspace-relocator: auto-relocated '${result.oldPath}' -> '${result.path}' `
        + `(${result.attached}/${result.sessions} sessions)`)
    } catch (error) {
      note(ctx, 'warn', `workspace-relocator: auto-relocate of '${oldPath}' failed: ${String(error)}`)
    }
  }
}

/** Register the model tools and kick off the startup maintenance pass. */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  const registry = ctx.workspaceRegistry
  const controller = new AbortController()
  try {
    ctx.effect(() => () => controller.abort())
  } catch {
    // Older hosts may not expose ctx.effect; the controller then simply lives on.
  }

  // Tools are registered with compiled JSON Schemas (the registry requires an
  // `output` declaration and validates `parameters` as raw JSON Schema; the
  // plugin cannot import defineTool from the asar-packed @deepseek-ai packages).
  ctx.tools.register({
    name: 'workspace_relocate_scan',
    description:
      'Find DSH workspaces whose directory was renamed or moved. Each workspace root carries a '
      + '`.dsh-workspace.json` marker; this tool searches the old parent (or explicit roots) for a marker '
      + 'belonging to a missing workspace. With repair:true it immediately relocates the matches '
      + '(junction + registry re-attach). Read-only unless repair is true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace_id: {
          type: 'string',
          description: 'Only inspect this workspace id (default: every workspace whose directory is missing).',
        },
        roots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Directories to search recursively (default: each missing workspace old parent).',
        },
        max_depth: {
          type: 'number',
          description: 'Directory depth to search, 0-8 (default: plugin config, usually 3).',
        },
        repair: {
          type: 'boolean',
          description: 'Relocate the found workspaces instead of only reporting them.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          missing: { type: 'array', items: {} },
          candidates: { type: 'array', items: {} },
          repaired: { type: 'array', items: {} },
          errors: { type: 'array', items: {} },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const input = args ?? {}
      if (input.workspace_id !== undefined && typeof input.workspace_id !== 'string') {
        throw new Error('workspace_relocate_scan: workspace_id must be a string')
      }
      return await scan(ctx, registry, input, cfg, controller.signal)
    },
  })

  ctx.tools.register({
    name: 'workspace_relocate_apply',
    description:
      'Reconnect one workspace to its moved directory: recreate the old path as a Windows directory junction, '
      + 'register the new canonical path, re-attach the workspace sessions (their old cwd resolves through the '
      + 'junction), delete the stale registration and restore display order. Refuses without a reason when the old '
      + 'path is occupied by something else. dry_run:true only reports the plan.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['workspace_id', 'new_path'],
      properties: {
        workspace_id: { type: 'string', description: 'Workspace id to relocate.' },
        new_path: {
          type: 'string',
          description: 'Absolute path of the moved/renamed directory.',
        },
        create_junction: {
          type: 'boolean',
          description: 'Recreate the old path as a junction when missing (default true).',
        },
        dry_run: { type: 'boolean', description: 'Validate and report the plan without changing anything.' },
        retitle: { type: 'string', description: 'Optional new display title (default: keep the old title).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          workspaceId: { type: 'string' },
          oldWorkspaceId: { type: 'string' },
          path: { type: 'string' },
          oldPath: { type: 'string' },
          dryRun: { type: 'boolean' },
          junctionCreated: { type: 'boolean' },
          sessions: { type: 'number' },
          sessionIds: { type: 'array', items: { type: 'string' } },
          attached: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const input = args ?? {}
      if (typeof input.workspace_id !== 'string' || input.workspace_id.length === 0) {
        throw new Error('workspace_relocate_apply: workspace_id is required')
      }
      if (typeof input.new_path !== 'string' || input.new_path.length === 0) {
        throw new Error('workspace_relocate_apply: new_path is required')
      }
      return await relocate(ctx, registry, input, cfg)
    },
  })

  note(ctx, 'info', `workspace-relocator loaded (autoRelocate=${cfg.autoRelocate}, maxDepth=${cfg.maxDepth})`)
  const run = () => startupPass(ctx, registry, cfg, controller.signal)
  void run().catch(error => {
    note(ctx, 'warn', `workspace-relocator: startup pass failed: ${String(error)}`)
    // The registry may still be initialising when plugins apply; retry once.
    setTimeout(() => {
      void run().catch(retryError =>
        note(ctx, 'error', `workspace-relocator: startup pass retry failed: ${String(retryError)}`))
    }, 5000)
  })

  // Workspaces added after startup (GUI "add workspace") need their marker
  // written while the directory still exists, otherwise a later rename is
  // unrecoverable by scanning. Re-run the marker pass on a timer.
  if (cfg.markerSyncMs > 0) {
    const timer = setInterval(() => {
      void syncMarkers(ctx, registry, cfg).catch(error =>
        note(ctx, 'warn', `workspace-relocator: marker sync failed: ${String(error)}`))
    }, cfg.markerSyncMs)
    timer.unref?.()
    try {
      ctx.effect(() => () => clearInterval(timer))
    } catch {
      // Fall back to an unref'd timer that dies with the process.
    }
  }
}

export { relocate, scan, findMovedDirectory, syncMarkers }

/** Marker filename and junction behaviour are documented in README.md. */
export const configDefaults = { markerName: DEFAULT_MARKER, autoRelocate: true, maxDepth: 3, markerSyncMs: 60000 }
