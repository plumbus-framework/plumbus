export function validateCitations(
  citedSourceIds: string[],
  allowed: Set<string>,
): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const id of citedSourceIds) {
    if (allowed.has(id)) valid.push(id);
    else invalid.push(id);
  }
  return { valid, invalid };
}

export function stripInvalidFromAnswer(answer: string, invalidIds: string[]): string {
  let out = answer;
  for (const id of invalidIds) {
    out = out.replaceAll(`[src:${id}]`, '');
  }
  return out;
}
