type Sink = (line: string) => void;
const sensitiveField = /api.?key|authorization|password|cookie|credential|secret|token/i;

/** Also used before tool output or chat text crosses a persistence boundary. */
export function textRedactor(secrets: readonly string[] = []): (value: string) => string {
  const known = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  return (value) => {
    let result = value;
    for (const secret of known) result = result.replaceAll(secret, '[REDACTED]');
    return result
      .replace(/\bBearer\s+[^\s"',;}]+/gi, 'Bearer [REDACTED]')
      .replace(/(authorization\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
      .replace(/(?<![\w-])((?:[\w-]*(?:api[_-]?key|password|secret|access[_-]?token)|x-api-key)\s*[=:]\s*)[^\s"',;}]+/gi, '$1[REDACTED]');
  };
}

export function createLogger(secrets: readonly string[] = [], sink: Sink = (line) => process.stdout.write(`${line}\n`)) {
  const redact = textRedactor(secrets);
  function scrub(value: unknown, key = ''): unknown {
    if (sensitiveField.test(key)) return '[REDACTED]';
    if (typeof value === 'string') {
      return redact(value);
    }
    if (value instanceof Error) return scrub({ name: value.name, message: value.message });
    if (Array.isArray(value)) return value.map((item) => scrub(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrub(item, name)]));
    }
    return value;
  }
  return {
    info(event: string, details: Record<string, unknown> = {}) {
      sink(JSON.stringify(scrub({ level: 'info', event, ...details })));
    },
    error(event: string) {
      // SDK errors may carry arbitrary stderr/response bodies. Do not log them.
      sink(JSON.stringify(scrub({ level: 'error', event })));
    },
  };
}

export type Logger = ReturnType<typeof createLogger>;
