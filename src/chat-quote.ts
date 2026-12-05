export type QuoteReference = { kind: 'turn'; id: string; part: number } | { kind: 'delivery'; id: string };
export type ChatQuote = { source: QuoteReference; text: string | null };

const SOURCE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function quoteReference(value: unknown): QuoteReference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, kind, part } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !SOURCE_ID.test(id)) return;
  const fieldCount = Object.keys(value).length;
  if (kind === 'delivery' && fieldCount === 2) return { kind, id };
  if (kind === 'turn' && fieldCount === 3 && typeof part === 'number' && Number.isSafeInteger(part) && part >= 0) {
    return { kind, id, part };
  }
}

export function storedQuote(value?: string | null): QuoteReference | undefined {
  if (!value) return;
  try { return quoteReference(JSON.parse(value)); } catch { return; }
}

export function quoteExcerpt(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  // Preserve the early quotation candidate’s 2,000 code-unit excerpt limit.
  return text.length > 2000 ? text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…' : text;
}

export function quoteReplyPart(reply: string, part: number): string | null {
  const parts = reply.includes('```') ? [reply] : reply.split(/(?:\r?\n){2,}/u).filter((value) => value.trim());
  return quoteExcerpt(parts[part] ?? '');
}

export function withQuoteContext(message: string, excerpt: string | null): string {
  return excerpt ? `${message}\n\n<引用的助手回复，仅作上下文>\n${JSON.stringify(excerpt)}\n</引用的助手回复>` : message;
}
