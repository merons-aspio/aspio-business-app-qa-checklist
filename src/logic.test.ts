import { describe, expect, it } from "vitest";
import { canonicalLabel, dedupeLabels, labelKey, normalizeLabel } from "./shared/labels";
import { deriveStatus, parseSteps, PRI_RANK, sortChecks, stepId } from "./shared/steps";
import { matchesLabel, setLabelFilter, clearLabelFilter, labelChips } from "./area";

describe("label normalization", () => {
  it("trims and collapses whitespace", () => {
    expect(normalizeLabel("  Marketplace  ")).toBe("marketplace");
    expect(normalizeLabel("Market  place")).toBe("market place");
  });

  it("compares case-insensitively", () => {
    expect(normalizeLabel("Marketplace")).toBe(normalizeLabel("marketplace"));
    expect(normalizeLabel("BOOKINGS")).toBe(normalizeLabel("bookings"));
  });

  it("handles Arabic and Unicode", () => {
    expect(normalizeLabel("  سوق  ")).toBe("سوق");
    expect(normalizeLabel("  Déjà Vu  ")).toBe("déjà vu");
    expect(canonicalLabel("  سوق  ")).toBe("سوق");
  });

  it("dedupes preserving the first spelling", () => {
    expect(dedupeLabels(["Marketplace", "marketplace ", "Payments"])).toEqual([
      "Marketplace",
      "Payments",
    ]);
  });
});

describe("derived checklist status", () => {
  it("is Not started when nothing is done", () => {
    expect(deriveStatus([{ d: false }, { d: false }])).toBe("Not started");
    expect(deriveStatus([])).toBe("Not started");
  });
  it("is In progress when some are done", () => {
    expect(deriveStatus([{ d: true }, { d: false }])).toBe("In progress");
  });
  it("is Done when all are done", () => {
    expect(deriveStatus([{ d: true }, { d: true }])).toBe("Done");
  });
});

describe("step-line parsing", () => {
  it("strips bullets and numbers and drops blanks", () => {
    const steps = parseSteps("- Open the app\n2. Tap New booking\n* Apply code\n\n   \n3) Confirm total");
    expect(steps.map((s) => s.t)).toEqual([
      "Open the app",
      "Tap New booking",
      "Apply code",
      "Confirm total",
    ]);
  });
  it("assigns unique, dot-free ids", () => {
    const steps = parseSteps("one\ntwo");
    expect(steps).toHaveLength(2);
    expect(steps[0].id).not.toBe(steps[1].id);
    expect(steps[0].id).not.toContain(".");
    expect(steps[0].d).toBe(false);
  });
});

describe("priority sorting", () => {
  it("sorts by date desc, then priority, then recency", () => {
    const list = [
      { id: "a", date: "2026-12-08", pri: "Low", seq: 1, createdAt: 1 },
      { id: "b", date: "2026-12-08", pri: "Critical", seq: 2, createdAt: 2 },
      { id: "c", date: "2026-12-07", pri: "High", seq: 3, createdAt: 3 },
      { id: "d", date: "2026-12-08", pri: "High", seq: 4, createdAt: 4 },
    ];
    expect(sortChecks(list).map((x) => x.id)).toEqual(["b", "d", "a", "c"]);
  });
  it("ranks Critical above High above Medium above Low", () => {
    expect(PRI_RANK.Critical).toBeGreaterThan(PRI_RANK.High);
    expect(PRI_RANK.High).toBeGreaterThan(PRI_RANK.Medium);
    expect(PRI_RANK.Medium).toBeGreaterThan(PRI_RANK.Low);
  });
});

describe("label matching", () => {
  it("matches any selected label, case- and space-insensitively", () => {
    setLabelFilter(["bookings"]);
    expect(matchesLabel({ labels: ["Bookings"] })).toBe(true);
    expect(matchesLabel({ labels: ["Payments"] })).toBe(false);
    expect(matchesLabel({ labels: [] })).toBe(false);
  });
  it("passes everything when the filter is empty", () => {
    clearLabelFilter();
    expect(matchesLabel({ labels: ["Anything"] })).toBe(true);
  });
  it("matches No label only for unlabelled items", () => {
    setLabelFilter([""]);
    expect(matchesLabel({ labels: [] })).toBe(true);
    expect(matchesLabel({ labels: ["Bookings"] })).toBe(false);
    clearLabelFilter();
  });
  it("builds chips with counts and first-seen spelling", () => {
    clearLabelFilter();
    const { chips, noLabel } = labelChips([
      { labels: ["Marketplace", "Payments"] },
      { labels: ["marketplace "] },
      { labels: [] },
    ]);
    expect(noLabel).toBe(1);
    const mk = chips.find((c) => c.key === "marketplace");
    expect(mk?.label).toBe("Marketplace");
    expect(mk?.count).toBe(2);
  });
});

describe("step ids", () => {
  it("never contain dots", () => {
    for (let i = 0; i < 50; i++) expect(stepId()).not.toContain(".");
  });
});
