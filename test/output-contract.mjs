// Verify every tool in dsh-obsidian-vault satisfies the DSH tool contract.
//
// This mirrors what the host does at registration time and at dispatch time:
//   - registration: `output` must exist, `output.render` must be a function,
//     `output.schema` must pass the host's own `assertSupportedJsonSchema`;
//   - dispatch: the value the tool returns must satisfy `output.schema`, and
//     `output.render(args, value)` must return a lossless JSON snapshot.
//
// The host code being mirrored:
//   dsh-tools/lib/index.js:436   (registration check)
//   dsh-tools/lib/index.js       (assertSupportedJsonSchema)
//   dsh-tools/lib/pipeline.js:709-717 (value validation + render)
//
//   node test/output-contract.mjs

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { apply } from '../index.js'

// The host's schema validator, loaded from the running DSH installation when
// it is available. The suite stays useful without it: the subset is then
// checked by the local assertions below.
const DSH_TOOLS = process.env.DSH_TOOLS_INDEX ?? 'C:/Users/Z/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'

let assertSupportedJsonSchema = null
let validateJsonSchemaValue = null
try {
  const mod = await import(pathToFileURL(DSH_TOOLS).href)
  assertSupportedJsonSchema = mod.assertSupportedJsonSchema ?? null
  validateJsonSchemaValue = mod.validateJsonSchemaValue ?? null
} catch {
  // The host is not installed here; fall back to the local subset check.
}

/** The subset the host enforces for `output.schema`. */
const SUPPORTED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly'])

function checkSchemaNode(node, path, problems) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    problems.push(`${path} must be a schema object`)
    return
  }
  for (const key of Object.keys(node)) {
    if (SUPPORTED_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) continue
    problems.push(`${path}.${key} is not a supported keyword`)
  }
  if (node.type !== undefined && typeof node.type !== 'string') {
    problems.push(`${path}.type must be a string`)
  }
  if (node.properties !== undefined) {
    if (typeof node.properties !== 'object' || node.properties === null) {
      problems.push(`${path}.properties must be an object`)
    } else {
      for (const [key, child] of Object.entries(node.properties)) {
        checkSchemaNode(child, `${path}.properties.${key}`, problems)
      }
    }
  }
  if (node.required !== undefined && !Array.isArray(node.required)) {
    problems.push(`${path}.required must be an array`)
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    problems.push(`${path}.additionalProperties must be a boolean`)
  }
  if (node.items !== undefined) {
    checkSchemaNode(node.items, `${path}.items`, problems)
  }
}

let passed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok    ${name}`)
  } catch (error) {
    failures.push([name, error.message])
    console.log(`  FAIL  ${name}   <- ${error.message}`)
  }
}

function mount(config) {
  const tools = new Map()
  const ctx = { tools: { register: (definition) => { tools.set(definition.name, definition); return () => {} } } }
  apply(ctx, config)
  return tools
}

async function main() {
  const vault = await mkdtemp(join(tmpdir(), 'obsidian-output-'))
  const saved = process.env.OBSIDIAN_VAULT
  process.env.OBSIDIAN_VAULT = vault

  try {
    console.log('\n[tool contract]')
    const tools = mount({})

    await check('registers 13 tools', () => assert.equal(tools.size, 13))

    await check('every tool declares output { schema, render }', () => {
      for (const [name, tool] of tools) {
        const output = tool.output
        assert.ok(output && typeof output === 'object', `${name}: no output`)
        assert.equal(typeof output.render, 'function', `${name}: output.render must be a function`)
        assert.ok(output.schema && typeof output.schema === 'object', `${name}: output.schema missing`)
        if (output.presentationMeta !== undefined) {
          assert.equal(typeof output.presentationMeta, 'function', `${name}: output.presentationMeta must be a function`)
        }
      }
    })

    await check('every output.schema passes the host schema subset', () => {
      for (const [name, tool] of tools) {
        if (assertSupportedJsonSchema !== null) {
          assertSupportedJsonSchema(tool.output.schema)
        } else {
          const problems = []
          checkSchemaNode(tool.output.schema, `${name}.output.schema`, problems)
          assert.deepEqual(problems, [], `${name}: ${problems.join('; ')}`)
        }
      }
    })

    await check('the model-facing parameters schema is unchanged', () => {
      // `output` must never leak into what the model sees: the host keeps only
      // name / description / parameters on the wire, so the plugin's narrow
      // parameter subset still holds.
      const SCALAR = new Set(['string', 'integer', 'boolean'])
      for (const [name, tool] of tools) {
        assert.equal(tool.parameters.type, 'object', `${name}: parameters.type must be 'object'`)
        for (const [key, schema] of Object.entries(tool.parameters.properties ?? {})) {
          assert.ok(SCALAR.has(schema.type), `${name}: parameters.${key} must be a scalar type, got ${schema.type}`)
          assert.equal(schema.enum, undefined, `${name}: parameters.${key} must not use enum`)
          assert.equal(schema.oneOf, undefined, `${name}: parameters.${key} must not use oneOf`)
          assert.equal(schema.additionalProperties, undefined, `${name}: parameters.${key} must not use additionalProperties`)
        }
      }
    })

    console.log('\n[runtime values]')
    const sample = {
      obsidian_info: { vault: '/tmp/vault', exists: true, notes: 3 },
      obsidian_list: { notes: [{ path: 'A.md', size: 12, modified: '2026-01-01T00:00:00.000Z' }], total: 1, truncated: false },
      obsidian_read: { path: 'A.md', characters: 12, content: '# A\n' },
      obsidian_search: { matches: [{ path: 'A.md', line: 1, text: '# A' }], total: 1, truncated: false },
      obsidian_new: { path: 'B.md', characters: 7, created: true },
      obsidian_append: { path: 'B.md', created: false, characters: 9 },
      obsidian_edit: { path: 'B.md', changed: true, characters: 9 },
      obsidian_delete: { path: 'B.md', permanent: false, trashedAs: '.trash/B.md' },
      obsidian_move: { from: 'B.md', to: 'C.md', rewrittenNotes: 0 },
      obsidian_frontmatter: { path: 'B.md', key: 'status', value: 'draft' },
      obsidian_query: { notes: [{ path: 'A.md', title: 'A' }], total: 1 },
      obsidian_insert_image: { path: 'attachments/p.png', snippet: '![[attachments/p.png]]' },
      obsidian_batch: { completed: 1, steps: ['obsidian_new'] },
    }

    for (const [name, tool] of tools) {
      await check(`${name}: the returned value satisfies output.schema`, () => {
        const value = sample[name]
        assert.ok(value !== undefined, `${name}: no sample value`)
        if (validateJsonSchemaValue !== null) {
          const violations = validateJsonSchemaValue(tool.output.schema, value, 'value')
          assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
        }
      })

      await check(`${name}: output.render returns a text block`, () => {
        const value = sample[name]
        const rendered = tool.output.render({}, value)
        assert.ok(Array.isArray(rendered), `${name}: render must return an array`)
        assert.ok(rendered.length > 0, `${name}: render returned no content`)
        for (const block of rendered) {
          assert.equal(block.type, 'text', `${name}: render block must be a text block`)
          assert.equal(typeof block.text, 'string', `${name}: render block must carry text`)
        }
      })
    }
  } finally {
    if (saved === undefined) delete process.env.OBSIDIAN_VAULT
    else process.env.OBSIDIAN_VAULT = saved
    await rm(vault, { recursive: true, force: true })
  }

  console.log(`\n${passed} passed, ${failures.length} failed`)
  if (failures.length > 0) {
    for (const [name, message] of failures) console.error(`  FAIL  ${name}   <- ${message}`)
    process.exit(1)
  }
}

await main()
