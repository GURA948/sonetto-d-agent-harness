/** Restore a local lab export to a newly created scratch database and verify its project. */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(process.argv[2], 'utf8'))
const expected = JSON.parse(await readFile(process.argv[3], 'utf8'))
const groupRoot = resolve(root, 'environments', 'teams', manifest.group)
const backup = resolve(groupRoot, manifest.sql)
if (!backup.startsWith(groupRoot + '/paperclip/') || manifest.project !== expected.project || !expected.verified) {
  throw Error('Expected a verified laboratory project and a local export')
}
const credentials = new URL(process.env.TEAM_RESTORE_ADMIN_URL)
if (credentials.hostname !== '127.0.0.1' || credentials.port !== '54329' || credentials.pathname !== '/postgres' ||
    credentials.username !== 'paperclip') throw Error('Only the isolated loopback test cluster is supported')
const require = createRequire(new URL('../upstream/paperclip/packages/db/package.json', import.meta.url))
const { default: postgres } = await import(pathToFileURL(require.resolve('postgres')).href)
const { runDatabaseRestore } = await import('../upstream/paperclip/packages/db/src/backup-lib.ts')
const db = 'sonetto_restore_' + randomUUID().replaceAll('-', '').slice(0, 12)
let sql = postgres(credentials.toString(), { max: 1 })
try {
  await sql`create database ${sql(db)}`
} finally { await sql.end() }
credentials.pathname = '/' + db
try {
  await runDatabaseRestore({ connectionString: credentials.toString(), backupFile: backup })
  sql = postgres(credentials.toString(), { max: 1 })
  const rows = await sql`select id::text, status from issues where project_id = ${expected.project}`
  const byId = new Map(rows.map(issue => [issue.id, issue.status]))
  if (expected.issues.some(issue => byId.get(issue.id) !== issue.status) || rows.length !== expected.issues.length) {
    throw Error('restored issue status does not match the verified project')
  }
  console.log(JSON.stringify({ database: db, project: expected.project, issues: rows.length, restored: true }))
} finally { await sql.end().catch(() => {}) }
