/**
 * Label helpers shared by the app and the MCP endpoint (`api/mcp.ts`).
 *
 * Kept in one place so the two sides never drift. Labels are free-text strings:
 * the comparison key is trimmed, whitespace-collapsed and lowercased, so
 * "Marketplace", "marketplace " and "Market place" collapse to "marketplace"
 * (and "market place") for matching while the first-used spelling is preserved
 * for display.
 */

/** Comparison key: trimmed, whitespace collapsed, lowercased. */
export const labelKey = (s: unknown): string =>
  String(s ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

/** Canonical display/storage spelling: trimmed, whitespace collapsed. */
export const canonicalLabel = (s: unknown): string =>
  String(s ?? "")
    .trim()
    .replace(/\s+/g, " ");

/**
 * Normalize a label for comparison. Two labels are "the same" when their
 * normalizeLabel() results are equal (case- and space-insensitive).
 */
export const normalizeLabel = labelKey;

/** True when two labels are the same, case- and space-insensitively. */
export const labelsEqual = (a: unknown, b: unknown): boolean =>
  labelKey(a) === labelKey(b);

/** Trim, collapse and de-duplicate (case-insensitively), preserving the first spelling. */
export function dedupeLabels(labels: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of labels) {
    const c = canonicalLabel(l);
    if (!c) continue;
    const k = labelKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}
