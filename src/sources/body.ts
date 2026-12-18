/** Count Unicode code points without allocating an array for a potentially huge paste. */
export function truncateBody(body: string, limit?: number): string {
  if (limit === undefined || body.length <= limit) return body;
  let length = 0;
  let end = 0;
  for (const char of body) {
    if (length < limit) end += char.length;
    length++;
  }
  return length > limit ? `${body.slice(0, end)}…[truncated ${length - limit} chars]` : body;
}
