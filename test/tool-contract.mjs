// Validates the plugin's tool definitions against the REAL @deepseek-ai/dsh-tools
// contract that the running DSH enforces on plugin load:
//   - output is required ({ schema, render })
//   - assertSupportedJsonSchema accepts the output schema
//   - render(args, value) produces content blocks
//
// The asar-packed package is only readable by the DSH runtime, so this check
// runs under ELECTRON_RUN_AS_NODE:
//
//   $env:ELECTRON_RUN_AS_NODE='1'
//   & 'C:\Users\Micha\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' test\tool-contract.mjs
//
// Without ELECTRON_RUN_AS_NODE it fails fast; plain `node test/smoke.mjs` covers
// the behavioural scenarios.
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const installDir = process.env.DSH_INSTALL_DIR
  ?? 'C:/Users/Micha/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh'
const candidates = [
  join(installDir, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js'),
  'C:/Users/Micha/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
]
const toolsEntry = candidates.find(candidate => existsSync(candidate))
if (toolsEntry === undefined) {
  console.error(`tool-contract: dsh-tools not found; tried:\n${candidates.join('\n')}`)
  process.exit(2)
}

const captured = []
const fakeCtx = {
  workspaceRegistry: { list: () => [] },
  tools: { register: (definition) => { captured.push(definition); return () => {} } },
  logger: { info() {}, warn() {}, error() {} },
  effect: () => {},
}

const { assertSupportedJsonSchema } = await import(pathToFileURL(toolsEntry).href)
const plugin = await import(new URL('../lib/index.js', import.meta.url).href)
plugin.apply(fakeCtx, { autoRelocate: false, writeMarkers: false })

const names = captured.map(definition => definition.name).sort()
if (names.join(',') !== 'workspace_relocate_apply,workspace_relocate_scan') {
  throw new Error(`unexpected tool names: ${names.join(',')}`)
}

for (const definition of captured) {
  const { output } = definition
  if (output === undefined || typeof output.render !== 'function' || output.schema === undefined) {
    throw new Error(`${definition.name}: output { schema, render } is required`)
  }
  assertSupportedJsonSchema(output.schema)
  const sample = definition.name === 'workspace_relocate_scan'
    ? { missing: [], candidates: [], repaired: [], errors: [] }
    : { workspaceId: 'ws-x', sessions: 1, attached: 1 }
  const blocks = output.render({}, sample)
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error(`${definition.name}: render produced no content blocks`)
  }
  if (definition.parameters?.type !== 'object') {
    throw new Error(`${definition.name}: parameters must be a raw JSON Schema object`)
  }
}

console.log(`tool-contract OK: ${names.join(', ')}`)
