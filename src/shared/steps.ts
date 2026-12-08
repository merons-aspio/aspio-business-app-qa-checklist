/**
 * Pure checklist logic shared by the app and (indirectly) the tests.
 *
 * Steps have a stable id so a tick updates exactly one step (no index-based
 * rewrites), and status is derived from the step list rather than stored.
 */

export type Pri = "Critical" | "High" | "Medium" | "Low";
export type CheckStatus = "Not started" | "In progress" | "Done";

export interface CheckStep {
  id: string;
  t: string;
  d: boolean;
  doneBy?: string;
  doneAt?: number | null;
}

export const PRI_RANK: Record<string, number> = {
  Critical: 4,
  High: 3,
  Medium: 2,
  Low: 1,
};

/** Stable step id with no dots or slashes (safe for Firestore field paths). */
export function stepId(): string {
  const u =
    typeof crypto !== "undefined" && (crypto as any).randomUUID
      ? (crypto as any).randomUUID().replace(/-/g, "")
      : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  return "s" + u;
}

/** Derived status: 0 done → Not started, all done → Done, otherwise In progress. */
export function deriveStatus(steps: { d: boolean }[]): CheckStatus {
  if (!steps.length) return "Not started";
  const done = steps.filter((s) => s.d).length;
  return done === 0 ? "Not started" : done === steps.length ? "Done" : "In progress";
}

/**
 * Parse a steps textarea (one per line) into steps, stripping leading bullets
 * and numbers ("- ", "* ", "• ", "1. ", "1) "), trimming and dropping blanks.
 */
export function parseSteps(text: string): CheckStep[] {
  return String(text || "")
    .split(/\r?\n/)
    .map((s) => s.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, "").trim())
    .filter(Boolean)
    .map((t) => ({ id: stepId(), t, d: false }));
}

/** Sort checklists: newest day first, then priority (highest first), then recency. */
export function sortChecks<
  T extends {
    date: string;
    pri: string;
    seq: number | null;
    id: string;
    createdAt?: number | null;
  }
>(list: T[]): T[] {
  return [...list].sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      (PRI_RANK[b.pri] ?? 0) - (PRI_RANK[a.pri] ?? 0) ||
      (b.createdAt || 0) - (a.createdAt || 0) ||
      (b.seq || 0) - (a.seq || 0)
  );
}
