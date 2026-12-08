/**
 * AI helper rules (owner-only) — the settings dialog reachable from the gear
 * menu. The rule is persisted on the backend (`meta/aiRules`) and cached in
 * localStorage so it works signed-out. Editing is gated by the gear menu, which
 * is already only shown to the MCP admin.
 */
import { $ } from "./lib/dom";
import { DEFAULT_AI_RULE } from "./shared/ai";
import { syncAiRule } from "./sync";

const KEY = "aspio-qa-ai-rule";

let rule = load();
let initialized = false;

function load(): string {
  try {
    const v = localStorage.getItem(KEY);
    return v && v.trim() ? v : DEFAULT_AI_RULE;
  } catch {
    return DEFAULT_AI_RULE;
  }
}

function save(): void {
  try {
    localStorage.setItem(KEY, rule);
  } catch {
    /* storage full/unavailable */
  }
}

export function getAiRule(): string {
  return rule;
}

/** Apply a rule from the backend (or reset to the default when empty). */
export function setAiRule(text: string): void {
  rule = text && text.trim() ? text.trim() : DEFAULT_AI_RULE;
  save();
  const ta = $("#rulesText");
  if (ta && !$("#rulesScrim")?.classList.contains("show")) ta.value = rule;
}

function open(): void {
  const ta = $("#rulesText") as HTMLTextAreaElement | null;
  if (ta) ta.value = rule;
  $("#rulesScrim")?.classList.add("show");
  setTimeout(() => $("#rulesText")?.focus(), 50);
}

function close(): void {
  $("#rulesScrim")?.classList.remove("show");
}

function dirty(): boolean {
  return (($("#rulesText") as HTMLTextAreaElement | null)?.value || "") !== rule;
}

function tryClose(): void {
  if (!$("#rulesScrim")?.classList.contains("show")) return;
  if (dirty()) $("#rulesCf")?.classList.add("show");
  else close();
}

export function initAiRules(): void {
  if (initialized) return;
  initialized = true;

  $("#topGearPop")?.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest("[data-ai-rules]")) return;
    document.querySelectorAll(".tb-pop").forEach((x: any) => x.classList.remove("show"));
    open();
  });

  $("#rulesX")?.addEventListener("click", tryClose);
  $("#rulesScrim")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "rulesScrim") tryClose();
  });
  $("#rulesReset")?.addEventListener("click", () => {
    (($("#rulesText") as HTMLTextAreaElement | null).value = DEFAULT_AI_RULE);
  });
  $("#rulesSave")?.addEventListener("click", () => {
    setAiRule(($("#rulesText") as HTMLTextAreaElement | null)?.value || "");
    syncAiRule(rule);
    close();
  });
  $("#rulesCfKeep")?.addEventListener("click", () => {
    $("#rulesCf")?.classList.remove("show");
    $("#rulesText")?.focus();
  });
  $("#rulesCfDiscard")?.addEventListener("click", () => {
    $("#rulesCf")?.classList.remove("show");
    close();
  });
  $("#rulesCf")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "rulesCf") $("#rulesCf")?.classList.remove("show");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if ($("#rulesCf")?.classList.contains("show")) {
      $("#rulesCf")?.classList.remove("show");
      return;
    }
    if ($("#rulesScrim")?.classList.contains("show")) tryClose();
  });
}

