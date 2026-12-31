/** Blank model settings are absent at every level of the resolution chain. */
export function firstModel(...candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    const model = candidate?.trim();
    if (model) return model;
  }
  return undefined;
}
