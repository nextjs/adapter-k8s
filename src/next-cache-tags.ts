// Build output, .meta files and incremental writes can preserve the header's
// original casing or represent repeated fields as arrays. All readers must see
// the same tags or a seed can outlive its regenerated replacement.
export function nextCacheTags(headers: Record<string, unknown> | undefined): string[] {
  const tags: string[] = [];
  if (!headers) return tags;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "x-next-cache-tags") continue;
    for (const field of Array.isArray(value) ? value : [value]) {
      if (typeof field !== "string") continue;
      for (const part of field.split(",")) {
        const tag = part.trim();
        if (tag) tags.push(tag);
      }
    }
  }
  return tags;
}
