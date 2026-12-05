import { DatabaseSync } from 'node:sqlite'

export function apply(ctx, config) {
  ctx.inject(['tools'], ({ tools }) => {
    function database(callback) {
      const db = new DatabaseSync(config.database)
      try {
        db.exec(`PRAGMA busy_timeout=5000;
          CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT, issue TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS peer_wakes (id TEXT PRIMARY KEY, target TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending');`)
        return callback(db)
      } finally {
        db.close()
      }
    }
    const string = { type: 'string' }
    const messageId = { type: 'string', minLength: 1, maxLength: 120 }
    const messageText = { type: 'string', minLength: 1, maxLength: 4000 }
    function register(name, description, fields, required, execute) {
      const schema = { type: 'object', properties: fields, required, additionalProperties: false }
      tools.register({ name, description, parameters: schema,
        output: {
          schema: { type: 'object', properties: { result: string }, required: ['result'], additionalProperties: false },
          render(_args, value) { return [{ type: 'text', text: value.result }] },
        },
        async execute(args) { return { result: JSON.stringify(database(db => execute(db, args))) } },
      })
    }
    register('peer_send', 'Send a durable message, question, or reply to another employee in the project. Limit text to 4000 characters.', { id: messageId, to: string, text: messageText, replyTo: string, wake: { type: 'boolean' } }, ['id', 'to', 'text'], (db, args) => {
      if (!config.peers.includes(args.to) || args.to === config.actor) throw Error('unknown recipient')
      if (!args.id || args.id.length > 120 || !args.text.trim() || args.text.length > 4000) throw Error('invalid message')
      if (args.replyTo && !db.prepare('SELECT id FROM messages WHERE id=? AND sender=? AND recipient=?').get(args.replyTo, args.to, config.actor)) throw Error('reply must reference a received message')
      const target = Object.hasOwn(config.peerTargets ?? {}, args.to) ? config.peerTargets[args.to] : null
      if (args.wake && !target) throw Error('recipient is not authorized for an action wake')
      const id = config.actor + ':' + args.id
      db.exec('BEGIN IMMEDIATE')
      db.prepare('INSERT OR IGNORE INTO messages VALUES (?, ?, ?, ?, ?, ?)').run(id, config.actor, args.to, args.text, args.replyTo ?? null, config.issue)
      const saved = db.prepare('SELECT recipient, body, reply_to, issue FROM messages WHERE id=?').get(id)
      if (saved.issue !== config.issue || saved.recipient !== args.to || saved.body !== args.text ||
          saved.reply_to !== (args.replyTo ?? null)) throw Error('message id conflict')
      if (args.wake) {
        db.prepare('INSERT OR IGNORE INTO peer_wakes(id,target) VALUES (?,?)').run(id, target)
        if (db.prepare('SELECT target FROM peer_wakes WHERE id=?').get(id).target !== target) throw Error('wake target conflict')
      }
      db.exec('COMMIT')
      return { id, queued: true }
    })
    register('peer_inbox', 'Read messages addressed to this employee.', {}, [], db =>
      db.prepare('SELECT id, sender, recipient, body, reply_to FROM messages WHERE recipient=? ORDER BY rowid DESC LIMIT 30').all(config.actor))
  })
}
