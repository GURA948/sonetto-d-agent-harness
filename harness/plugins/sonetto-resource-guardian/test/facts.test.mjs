import assert from 'node:assert/strict'
import { mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { loadFacts } from '../facts.mjs'

const facts = { tasks: { active: 2, pendingRecovery: 1 }, leases: [{ id: 'a' }] }
const write = (dir, name, value) => writeFile(join(dir, name), value)

test('loads a bounded, absolute facts file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rg-facts-'))
  const file = join(dir, 'facts.json')
  await write(dir, 'facts.json', JSON.stringify(facts))
  assert.deepEqual(loadFacts(file), facts)
})

test('rejects relative, missing, invalid and oversized input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rg-facts-'))
  assert.equal(loadFacts('facts.json'), undefined)
  assert.equal(loadFacts(join(dir, 'missing.json')), undefined)
  await write(dir, 'bad.json', '{not json')
  assert.equal(loadFacts(join(dir, 'bad.json')), undefined)
  await write(dir, 'negative.json', JSON.stringify({ tasks: { active: -1, pendingRecovery: 0 }, leases: [] }))
  assert.equal(loadFacts(join(dir, 'negative.json')), undefined)
  await write(dir, 'no-leases.json', JSON.stringify({ tasks: { active: 0, pendingRecovery: 0 } }))
  assert.equal(loadFacts(join(dir, 'no-leases.json')), undefined)
  await write(dir, 'big.json', 'x'.repeat(1024 * 1024 + 1))
  assert.equal(loadFacts(join(dir, 'big.json')), undefined)
})

test('rejects a symlinked facts file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rg-facts-'))
  const real = join(dir, 'real.json')
  const link = join(dir, 'link.json')
  await writeFile(real, JSON.stringify(facts))
  try {
    await symlink(real, link, 'file')
  } catch (error) {
    if (error.code === 'EPERM') return
    throw error
  }
  assert.equal(loadFacts(link), undefined)
})
