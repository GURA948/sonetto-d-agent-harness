import { readFileSync, lstatSync, renameSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export function apply(ctx, config) {
  ctx.inject(['tools'], ({ tools }) => {
    const string = { type: 'string' }
    const allowed = new Set(config.peer ? ['peer_inbox', 'peer_send'] : [])
    tools.guard(({ name }) => allowed.has(name) ? undefined : 'This project role cannot run that tool.')

    function register(name, description, properties, execute) {
      allowed.add(name)
      const schema = (fields) => ({
        type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false,
      })
      tools.register({
        name, description, parameters: schema(properties),
        output: {
          schema: schema({ result: string }),
          render(_args, value) { return [{ type: 'text', text: value.result }] },
        },
        async execute(args) { return { result: execute(args) } },
      })
    }

    const skills = new Map(Object.entries(config.skills ?? {}))
    if (skills.size) {
      register('read_team_skill', 'Read an assigned Skill for this employee and work item.',
        { name: { ...string, enum: [...skills.keys()] } }, ({ name }) => {
          if (!skills.has(name)) throw Error('This Skill is not assigned to this work item.')
          return skills.get(name)
        })
    }

    const defaultSkills = config.defaultSkills ?? {}
    const skillIds = Object.keys(defaultSkills)
    if (skillIds.length) {
      const loaded = new Set()
      register('project_skill', 'Read the instructions for a skill assigned to this role.', {
        id: { ...string, enum: skillIds },
      }, ({ id }) => {
        if (!Object.hasOwn(defaultSkills, id)) throw Error('Skill is unavailable for this role.')
        if (loaded.has(id)) return 'This skill was already loaded in the current turn.'
        loaded.add(id)
        return defaultSkills[id].body
      })
    }

    const source = join(config.workspace, 'focus_summary.py')
    if (config.code) {
      register('project_read', 'Read the current focus_summary.py source, if it exists.', {}, () => {
        const stat = lstatSync(source, { throwIfNoEntry: false })
        if (!stat) return 'focus_summary.py has not been created.'
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 40000) throw Error('Invalid source file')
        return readFileSync(source, 'utf8')
      })
      register('project_check', 'Run the sandboxed CLI checks. passed=true means every listed check ran and passed.', {}, () => {
        const result = spawnSync(config.python, ['-B', config.checker, config.workspace, config.phase], {
          cwd: config.workspace, timeout: 140000, encoding: 'utf8', maxBuffer: 65536,
          env: { PATH: '/usr/bin:/bin', TEAM_BWRAP: config.bwrap },
        })
        if (result.error) throw Error('Checker process could not complete')
        return result.status === 0 ? result.stdout
          : JSON.stringify({ passed: false, detail: result.stderr.slice(-2300) })
      })
    }

    if (config.edit) {
      register('project_write', 'Replace only focus_summary.py with complete UTF-8 Python source.', { content: string }, ({ content }) => {
        if (!content.trim() || Buffer.byteLength(content) > 40000) throw Error('Invalid source size')
        const temporary = join(config.workspace, '.write-' + randomUUID())
        writeFileSync(temporary, content, { flag: 'wx', mode: 0o644 })
        renameSync(temporary, source)
        return 'Saved focus_summary.py.'
      })
    }

    if (config.fields) {
      const properties = Object.fromEntries(config.fields.map((field) => [
        field, config.choices[field] ? { ...string, enum: config.choices[field] } : { ...string, minLength: 1, maxLength: 1800 },
      ]))
      register('project_submit', 'Persist the requested structured decision for this work item. Limit each field to 1800 characters.', properties, (args) => {
        if (Object.values(args).some((value) => typeof value !== 'string' || !value.trim() || value.length > 1800)) {
          throw Error('Each decision field must be nonempty text of up to 1800 characters.')
        }
        for (const [field, values] of Object.entries(config.choices)) {
          if (!values.includes(args[field])) throw Error(`${field} must be one of: ${values.join(', ')}`)
        }
        writeFileSync(config.submission, JSON.stringify(args), { mode: 0o600 })
        return 'Structured decision saved.'
      })
    }
  })
}
