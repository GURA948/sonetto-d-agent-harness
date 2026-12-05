/**
 * Trusted host facts loader. The file is written by the operator-side
 * adapter (team-system/resource_guardian.py facts), never by a model, and is
 * read-only from the plugin's point of view. Invalid or oversized input makes
 * the seam unavailable instead of guessing.
 * @module @deepseek-ai/dsh-sonetto-resource-guardian/facts
 */
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const MAX_FACTS_BYTES = 1024 * 1024
const count = value => Number.isSafeInteger(value) && value >= 0

export function loadFacts(file) {
  if (typeof file !== 'string' || !isAbsolute(file)) return undefined
  let info
  try { info = lstatSync(file) } catch { return undefined }
  if (!info.isFile() || info.size > MAX_FACTS_BYTES) return undefined
  let value
  try { value = JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const tasks = value.tasks
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)
    || !count(tasks.active) || !count(tasks.pendingRecovery)) return undefined
  if (!Array.isArray(value.leases)) return undefined
  return { tasks: { active: tasks.active, pendingRecovery: tasks.pendingRecovery }, leases: value.leases }
}
