/**
 * Shared tracker-area state: the multi-select label filter. Used by both the
 * Bug tracker page (`tracker.ts`) and the Checklists page (`checks.ts`).
 *
 * A leaf module — imports only the pure label helpers — so neither page has to
 * import the other to share the filter.
 */
import { canonicalLabel, labelKey } from "./shared/labels";

let lf = new Set<string>();
/** key → first-used spelling, so chips stay consistent across both pages. */
const spellings = new Map<string, string>();

export function getLabelFilter(): Set<string> {
  return lf;
}

export function setLabelFilter(next: Iterable<string>): void {
  lf = new Set(next);
}

export function clearLabelFilter(): void {
  lf.clear();
}

export function toggleLabelFilter(key: string): void {
  if (lf.has(key)) lf.delete(key);
  else lf.add(key);
}

export function noLabelSelected(): boolean {
  return lf.has("");
}

/** Selected label keys, excluding the "No label" sentinel. */
export function activeLabelKeys(): string[] {
  return [...lf].filter(Boolean);
}

/** Remember a label's canonical spelling (first one seen wins). */
export function rememberLabels(labels: string[]): void {
  for (const l of labels) {
    const c = canonicalLabel(l);
    if (!c) continue;
    const k = labelKey(c);
    if (!spellings.has(k)) spellings.set(k, c);
  }
}

/** Canonical spelling for a key, or the key itself if unknown. */
export function labelSpelling(key: string): string {
  return spellings.get(key) || key;
}

/** Canonical spellings for the currently selected labels (for dialog prefill). */
export function activeLabels(): string[] {
  return activeLabelKeys().map((k) => spellings.get(k) || k);
}

/** True when an item matches the label filter (ANY selected label, or No label). */
export function matchesLabel(item: { labels: string[] }): boolean {
  if (!lf.size) return true;
  if (!item.labels.length) return lf.has("");
  return item.labels.some((l) => lf.has(labelKey(l)));
}

export interface LabelChip {
  key: string;
  label: string;
  count: number;
  selected: boolean;
}

/** Build the label chip list for a page: in-use labels (with counts) + selection. */
export function labelChips(items: { labels: string[] }[]): {
  chips: LabelChip[];
  noLabel: number;
  total: number;
} {
  rememberLabels(items.flatMap((i) => i.labels));
  const counts = new Map<string, number>();
  let noLabel = 0;
  for (const it of items) {
    if (!it.labels.length) noLabel++;
    for (const l of it.labels) {
      const k = labelKey(l);
      if (!k) continue;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  // Keep selected-but-currently-unused labels visible so they can be deselected.
  for (const k of lf) if (k && !counts.has(k)) counts.set(k, 0);

  const chips: LabelChip[] = [...counts.entries()]
    .map(([key, count]) => ({
      key,
      label: spellings.get(key) || key,
      count,
      selected: lf.has(key),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return { chips, noLabel, total: items.length };
}
