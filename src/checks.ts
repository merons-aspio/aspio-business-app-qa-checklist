/**
 * Checklists ("test guides") — one thing to test, with steps and a guide.
 *
 * Mirrors the bug tracker (`tracker.ts`): local-first in localStorage
 * (`aspio-qa-checks`), mirrored to `qaRuns/current/checklists/{uuid}` when
 * signed in, with screenshots in IndexedDB and uploaded to Firebase Storage.
 *
 * Steps have stable ids and are written with granular field-path updates so two
 * testers ticking different steps never overwrite each other. Status is derived
 * from steps, not stored.
 */
import { $, esc, anyModalOpen } from "./lib/dom";
import { addImgs, imgDel, imgGet, pastedImages } from "./lib/images";
import { deleteCheckImages, uploadCheckImage } from "./lib/storage";
import { openBugPrefilled } from "./tracker";
import {
  activeLabels,
  clearLabelFilter,
  getLabelFilter,
  labelChips,
  matchesLabel,
  toggleLabelFilter,
} from "./area";
import {
  deriveStatus,
  parseSteps,
  sortChecks,
  stepId,
  type CheckStep,
  type Pri,
} from "./shared/steps";
import { canonicalLabel } from "./shared/labels";
import {
  nextCheckSeq,
  syncCheck,
  syncCheckMeta,
  syncCheckStep,
  syncCheckStepAdd,
  syncCheckStepRemove,
  syncUserEmail,
} from "./sync";

interface TrackerCheck {
  id: string;
  seq: number | null;
  title: string;
  pri: Pri;
  labels: string[];
  steps: CheckStep[];
  notes: string;
  shots: string[];
  pendingShots: string[];
  date: string;
  deleted: boolean;
  createdAt: number | null;
  updatedAt: number | null;
  dirty: boolean;
  updatedBy: string;
}

const KEY = "aspio-qa-checks";
const SHOT_MAP_KEY = "aspio-qa-checks-imgs";
const PRI_COLOR: Record<string, string> = {
  Critical: "var(--tk-crit)",
  High: "var(--tk-high)",
  Medium: "var(--tk-med)",
  Low: "var(--tk-low)",
};
const PRI_LIST: Pri[] = ["Critical", "High", "Medium", "Low"];
const CFILTERS = ["All", "Not started", "In progress", "Done"];

let checks: TrackerCheck[] = loadLocal();
let shotMap: Record<string, string> = loadShotMap();
let cfilter = "All";
let selC: string | null = null;
let newPri: Pri = "Medium";
let newLabels: string[] = [];
let newShots: string[] = [];
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let initialized = false;

/* ===== Dates & ids ===== */

const isoDate = (back: number): string => {
  const d = new Date();
  d.setDate(d.getDate() - back);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
};
const today = (): string => isoDate(0);
const fmtDate = (d: string): string =>
  d === isoDate(0)
    ? "Today"
    : d === isoDate(1)
      ? "Yesterday"
      : new Date(d + "T00:00").toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        });
const dispId = (c: TrackerCheck): string =>
  c.seq != null ? "#" + c.seq : "#" + c.id.slice(0, 6);
const uuid = (): string =>
  typeof crypto !== "undefined" && (crypto as any).randomUUID
    ? (crypto as any).randomUUID()
    : "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

/* ===== Local cache ===== */

function normStep(s: any): CheckStep {
  return {
    id: String(s && s.id ? s.id : stepId()),
    t: String(s && s.t ? s.t : ""),
    d: Boolean(s && s.d),
    doneBy: s && s.doneBy ? String(s.doneBy) : "",
    doneAt: s && typeof s.doneAt === "number" ? s.doneAt : null,
  };
}

function normalize(c: any): TrackerCheck {
  return {
    id: String(c.id),
    seq: typeof c.seq === "number" ? c.seq : null,
    title: String(c.title || ""),
    pri: (PRI_COLOR as any)[c.pri] ? (c.pri as Pri) : "Medium",
    labels: Array.isArray(c.labels) ? c.labels.map(String) : [],
    steps: Array.isArray(c.steps) ? c.steps.map(normStep) : [],
    notes: String(c.notes || ""),
    shots: Array.isArray(c.shots) ? c.shots.map(String) : [],
    pendingShots: Array.isArray(c.pendingShots) ? c.pendingShots.map(String) : [],
    date: typeof c.date === "string" ? c.date : today(),
    deleted: Boolean(c.deleted),
    createdAt: typeof c.createdAt === "number" ? c.createdAt : null,
    updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : null,
    dirty: Boolean(c.dirty),
    updatedBy: String(c.updatedBy || ""),
  };
}

function loadLocal(): TrackerCheck[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((c: any) => c && typeof c.id === "string").map(normalize);
  } catch {
    return [];
  }
}

function saveLocal(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(checks));
  } catch {
    /* storage full/unavailable */
  }
}

function loadShotMap(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(SHOT_MAP_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function saveShotMap(): void {
  try {
    localStorage.setItem(SHOT_MAP_KEY, JSON.stringify(shotMap));
  } catch {
    /* noop */
  }
}

function pruneShotMap(): void {
  const live = new Set<string>();
  checks.forEach((c) => c.shots.forEach((u) => live.add(u)));
  let changed = false;
  for (const url of Object.keys(shotMap)) {
    if (live.has(url)) continue;
    void imgDel(shotMap[url]);
    delete shotMap[url];
    changed = true;
  }
  if (changed) saveShotMap();
}

/* ===== Public bridge used by main.ts / sync.ts ===== */

export function getLocalChecks(): TrackerCheck[] {
  return checks;
}

export function applyChecks(remote: any[]): void {
  const remoteById = new Map<string, any>(remote.map((r) => [r.id, r]));
  const byId = new Map<string, TrackerCheck>(checks.map((c) => [c.id, c]));
  for (const r of remote) {
    const local = byId.get(r.id);
    if (r.deleted) {
      byId.set(r.id, {
        ...(local || normalize(r)),
        ...r,
        pendingShots: local?.pendingShots || [],
        dirty: false,
      });
      continue;
    }
    if (local?.dirty) continue;
    byId.set(r.id, {
      ...(local || normalize(r)),
      ...r,
      pendingShots: local?.pendingShots || [],
      dirty: false,
    });
  }
  for (const c of checks) {
    if (!remoteById.has(c.id)) {
      const cur = byId.get(c.id);
      if (cur) byId.set(c.id, { ...cur, dirty: true });
    }
  }
  checks = [...byId.values()];
  pruneShotMap();
  saveLocal();
  render();
  void flushChecks();
}

export function applyCheck(remote: any, removed: boolean): void {
  const i = checks.findIndex((c) => c.id === remote.id);
  if (removed) {
    if (i >= 0) checks.splice(i, 1);
  } else if (remote.deleted) {
    const local = i >= 0 ? checks[i] : null;
    const next: TrackerCheck = {
      ...(local || normalize(remote)),
      ...remote,
      pendingShots: local?.pendingShots || [],
      dirty: false,
    };
    if (i >= 0) checks[i] = next;
    else checks.push(next);
  } else if (i < 0) {
    checks.push({ ...normalize(remote), pendingShots: [], dirty: false });
  } else if (!checks[i].dirty) {
    checks[i] = {
      ...checks[i],
      ...remote,
      pendingShots: checks[i].pendingShots,
      dirty: false,
    };
  }
  pruneShotMap();
  saveLocal();
  render();
}

export async function flushChecks(): Promise<void> {
  for (const c of checks.filter(
    (x) => x.pendingShots.length || x.dirty || (!x.deleted && x.seq == null)
  )) {
    if (c.pendingShots.length) await uploadPending(c);
    if (!c.deleted && c.seq == null) {
      const seq = await nextCheckSeq();
      if (seq != null) {
        c.seq = seq;
        c.dirty = true;
        saveLocal();
      }
    }
    if (c.dirty && syncCheck(c)) c.dirty = false;
  }
  saveLocal();
  render();
}

export function clearChecksCache(): void {
  const ids = new Set<string>();
  checks.forEach((c) => c.pendingShots.forEach((id) => ids.add(id)));
  Object.values(shotMap).forEach((id) => ids.add(id));
  ids.forEach((id) => void imgDel(id));
  shotMap = {};
  saveShotMap();
  checks = [];
  selC = null;
  saveLocal();
  render();
}

/* ===== Rendering ===== */

const cst = (c: TrackerCheck): string => deriveStatus(c.steps);
const cdone = (c: TrackerCheck): number => c.steps.filter((s) => s.d).length;
const visibleChecks = (): TrackerCheck[] =>
  checks.filter((c) => !c.deleted && matchesLabel(c));

function render(): void {
  renderLabels();
  renderLabelBar();
  renderKpis();
  renderFilters();
  renderList();
  renderPanel();
}

function renderLabels(): void {
  const el = $("#ckLabels");
  if (!el) return;
  const all = [...new Set(checks.flatMap((c) => c.labels).map(canonicalLabel).filter(Boolean))];
  el.innerHTML = all.map((m) => `<option value="${esc(m)}">`).join("");
}

function renderLabelBar(): void {
  const el = $("#ckLbar");
  if (!el) return;
  const { chips, noLabel } = labelChips(checks.filter((c) => !c.deleted));
  const lf = getLabelFilter();
  let html = `<span class="tk-lcap">Labels</span><button type="button" class="tk-chip ${lf.size ? "" : "on"}" data-ck-l="*">All</button>`;
  for (const c of chips) {
    html += `<button type="button" class="tk-chip ${c.selected ? "on" : ""}" data-ck-l="${esc(c.key)}">${esc(c.label)} ${c.count}</button>`;
  }
  if (noLabel || lf.has("")) {
    html += `<button type="button" class="tk-chip ${lf.has("") ? "on" : ""}" data-ck-l="">No label ${noLabel}</button>`;
  }
  el.innerHTML = html;
}

function updateNavBadge(): void {
  const open = checks.filter((c) => !c.deleted && cst(c) !== "Done").length;
  const el = $("#navCheckCnt");
  if (!el) return;
  el.hidden = !open;
  el.textContent = String(open);
}

function renderKpis(): void {
  const live = visibleChecks();
  const t = live.filter((c) => c.date === today()).length;
  const y = live.filter((c) => c.date === isoDate(1)).length;
  const tot = live.reduce((a, c) => a + c.steps.length, 0);
  const dn = live.reduce((a, c) => a + cdone(c), 0);
  const pct = tot ? Math.round((dn / tot) * 100) : 0;
  const cnt = (s: string): number => live.filter((c) => cst(c) === s).length;
  const highOpen = live.filter(
    (c) => cst(c) !== "Done" && (c.pri === "High" || c.pri === "Critical")
  ).length;
  const week = [6, 5, 4, 3, 2, 1, 0].map((d) => ({
    n: live.filter((c) => c.date === isoDate(d)).length,
    l: new Date(isoDate(d) + "T00:00")
      .toLocaleDateString(undefined, { weekday: "short" })
      .slice(0, 2),
    td: d === 0,
  }));
  const max = Math.max(1, ...week.map((w) => w.n));
  const total = week.reduce((a, w) => a + w.n, 0);
  const delta =
    t > y
      ? `${t - y} more than yesterday`
      : t < y
        ? `${y - t} fewer than yesterday`
        : "Same as yesterday";
  $("#ckKpis").innerHTML = `
    <div class="tk-k tk-primary"><div class="tk-lb">Added today</div><div class="tk-v">${t}</div><div class="tk-sb">${delta}</div></div>
    <div class="tk-k"><div class="tk-lb">Steps tested</div><div class="tk-v">${pct}%</div><div class="tk-meter"><i style="width:${pct}%"></i></div><div class="tk-sb" style="margin-top:6px">${dn} of ${tot} steps</div></div>
    <button type="button" class="tk-k" data-ck-cf="Not started"><div class="tk-lb">Not started</div><div class="tk-v">${cnt("Not started")}</div><div class="tk-sb">${cnt("In progress")} in progress · ${highOpen} high priority</div></button>
    <div class="tk-k tk-wide"><div class="tk-lb">Last 7 days · ${total} added</div><div class="tk-spark">${week
      .map(
        (w) =>
          `<div class="${w.td ? "td" : ""}"><em>${w.n || ""}</em><i style="height:${Math.max(3, Math.round((w.n / max) * 30))}px"></i>${w.l}</div>`
      )
      .join("")}</div></div>`;
  updateNavBadge();
}

function renderFilters(): void {
  const live = visibleChecks();
  $("#ckFilters").innerHTML = CFILTERS.map(
    (f) =>
      `<button type="button" class="tk-chip ${f === cfilter ? "on" : ""}" data-ck-f="${f}">${f} ${f === "All" ? live.length : live.filter((c) => cst(c) === f).length}</button>`
  ).join("");
}

function metaHtml(c: TrackerCheck): string {
  return (
    `<span style="color:${PRI_COLOR[c.pri]};font-weight:600;margin-right:8px">${esc(c.pri)}</span>` +
    c.labels.map((l) => `<span class="tk-tg sm">${esc(l)}</span>`).join("") +
    `<span>${c.steps.length} ${c.steps.length === 1 ? "step" : "steps"}</span>`
  );
}

function renderList(): void {
  const live = visibleChecks().filter(
    (c) => cfilter === "All" || cst(c) === cfilter
  );
  const sorted = sortChecks(live);
  let html = "";
  const days = [...new Set(sorted.map((c) => c.date))];
  for (const d of days) {
    const g = sorted.filter((c) => c.date === d);
    const gs = g.reduce((a, c) => a + c.steps.length, 0);
    const gd = g.reduce((a, c) => a + cdone(c), 0);
    html += `<div class="tk-grp">${fmtDate(d)} · ${g.length} ${g.length === 1 ? "checklist" : "checklists"} · ${gd}/${gs} steps</div>`;
    for (const c of g) {
      const s = cst(c);
      const n = c.steps.length;
      const dd = cdone(c);
      const p = n ? Math.round((dd / n) * 100) : 0;
      const cls = s === "Done" ? "fixed" : s === "In progress" ? "progress" : "";
      html += `<div class="tk-row ck ${selC === c.id ? "sel" : ""}" data-ck-id="${esc(c.id)}" role="button" tabindex="0">
        <span class="tk-bar" style="background:${PRI_COLOR[c.pri]}"></span>
        <span><span class="tk-t">${esc(c.title)}</span><br><span class="tk-m">${metaHtml(c)}</span></span>
        <span class="tk-prg"><span class="tk-meter"><i style="width:${p}%"></i></span><small>${dd}/${n}</small></span>
        <span class="tk-st ${cls}">${s}</span>
        <button type="button" class="tk-rk ${s === "Done" ? "on" : ""}" data-ck-rk title="${s === "Done" ? "Reset all steps" : "Mark all steps done"}" aria-label="Toggle all steps">✓</button>
      </div>`;
    }
  }
  $("#ckList").innerHTML =
    html || '<div class="tk-empty">No checklists here. Press C or tap Add checklist.</div>';
  fillImgs($("#ckList"));
}

function shotsHtml(c: TrackerCheck): string {
  const saved = c.shots
    .map((u, i) => {
      const cacheId = shotMap[u];
      const source = cacheId
        ? `data-ck-idb="${esc(cacheId)}" data-ck-url="${esc(u)}"`
        : `src="${esc(u)}" data-ck-url="${esc(u)}"`;
      return `<figure class="tk-shot"><img ${source} alt="Screenshot" loading="lazy"><button type="button" class="tk-rm" data-ck-rm-url="${i}" aria-label="Remove screenshot">✕</button></figure>`;
    })
    .join("");
  const pending = c.pendingShots
    .map(
      (id, i) =>
        `<figure class="tk-shot"><img alt="Screenshot" data-ck-idb="${esc(id)}"><button type="button" class="tk-rm" data-ck-rm-pending="${i}" aria-label="Remove screenshot">✕</button></figure>`
    )
    .join("");
  return saved + pending;
}

function renderPanel(autofocus = false): void {
  const c = checks.find((x) => x.id === selC && !x.deleted);
  const app = $("#ckApp");
  if (app) app.classList.toggle("open", Boolean(c));
  const panel = $("#ckPanel");
  if (!panel) return;
  if (!c) {
    panel.innerHTML = "";
    return;
  }
  const d = cdone(c);
  const n = c.steps.length;
  const p = n ? Math.round((d / n) * 100) : 0;
  panel.innerHTML = `
    <div class="tk-ph"><h3>${esc(c.title)}</h3><button type="button" class="tk-icon" id="ckPc" aria-label="Close">✕</button></div>
    <button type="button" class="tk-btn" id="ckLogBug" style="width:100%;justify-content:center;margin-bottom:16px">🐞 Found a bug? Log it <kbd class="tk-kb">Enter</kbd></button>
    <div class="tk-fld"><label>${cst(c)} · ${d} of ${n} steps</label><div class="tk-meter"><i style="width:${p}%"></i></div></div>
    <div class="tk-fld"><label>Priority</label><div class="tk-seg tk-sv">${PRI_LIST.map(
      (s) =>
        `<button type="button" class="${s === c.pri ? "on" : ""}" style="--c:${PRI_COLOR[s]}" data-ck-pri="${s}">${s}</button>`
    ).join("")}</div></div>
    <div class="tk-fld"><label>Title</label><input type="text" data-ck-k="title" value="${esc(c.title)}"></div>
    <div class="tk-fld"><label>Labels</label><div class="tk-tags" id="ckPTags"></div></div>
    <div class="tk-fld"><label>Steps to test</label><div class="tk-steps2">${c.steps
      .map(
        (s, i) =>
          `<label class="tk-stp ${s.d ? "dn" : ""}"><input type="checkbox" data-ck-i="${i}" ${s.d ? "checked" : ""}><span>${esc(s.t)}</span><button type="button" data-ck-del="${i}" aria-label="Remove step">×</button></label>`
      )
      .join("")}</div><input type="text" id="ckAddStep" placeholder="Add a step, press Enter"></div>
    <div class="tk-fld"><label>Guide and notes</label><textarea data-ck-k="notes" placeholder="What changed, test data, expected results...">${esc(c.notes)}</textarea></div>
    <div class="tk-fld"><label>Screenshots</label><div class="tk-shots">${shotsHtml(c)}</div><div class="tk-drop">Paste with Ctrl/Cmd+V or drop an image</div></div>
    <div class="tk-meta">Added ${fmtDate(c.date).toLowerCase()} · ${dispId(c)}${c.updatedBy ? " · " + esc(c.updatedBy.split("@")[0]) : ""}</div>
    <div class="tk-row2"><button type="button" class="tk-btn tk-ghost tk-danger" id="ckPDel">Delete checklist</button></div>`;
  const tags = $("#ckPTags") as HTMLElement | null;
  if (tags) {
    tagBox(tags, c.labels, () => {
      markMetaDirty(c);
      renderList();
      renderLabels();
      renderLabelBar();
    });
  }
  fillImgs(panel);
  if (autofocus) {
    const lb = $("#ckLogBug") as HTMLElement | null;
    lb?.focus({ preventScroll: true });
  }
}

async function fillImgs(root: ParentNode): Promise<void> {
  for (const img of root.querySelectorAll<HTMLImageElement>(
    "img[data-ck-idb]:not([src])"
  )) {
    const id = img.dataset.ckIdb;
    if (!id) continue;
    const o = await imgGet(id);
    if (o?.url) img.src = o.url;
    else if (img.dataset.ckUrl) img.src = img.dataset.ckUrl;
    else img.closest(".tk-shot")?.remove();
  }
}

async function uploadPending(c: TrackerCheck): Promise<void> {
  if (!c.pendingShots.length) return;
  const remaining: string[] = [];
  for (const idbId of c.pendingShots) {
    const url = await uploadCheckImage(idbId, c.id);
    if (url) {
      c.shots.push(url);
      shotMap[url] = idbId;
      saveShotMap();
    } else remaining.push(idbId);
  }
  c.pendingShots = remaining;
  c.dirty = true;
  saveLocal();
  if (syncCheck(c)) c.dirty = false;
  saveLocal();
  render();
}

async function attachFiles(
  files: File[],
  target: TrackerCheck | "new"
): Promise<void> {
  const ids = await addImgs(files);
  if (!ids.length) return;
  if (target === "new") {
    newShots.push(...ids);
    drawNewShots();
    return;
  }
  target.pendingShots.push(...ids);
  saveLocal();
  target.dirty = true;
  renderPanel();
  void uploadPending(target);
}

function drawNewShots(): void {
  const el = $("#ckNShots");
  if (!el) return;
  el.innerHTML = newShots
    .map(
      (id, i) =>
        `<figure class="tk-shot"><img alt="Screenshot" data-ck-idb="${esc(id)}"><button type="button" class="tk-rm" data-ck-rm="${i}" aria-label="Remove screenshot">✕</button></figure>`
    )
    .join("");
  fillImgs(el);
}

/* ===== Labels input ===== */

function tagBox(
  el: HTMLElement,
  list: string[],
  onChange: (labels: string[]) => void
): void {
  const draw = (focus = false): void => {
    el.innerHTML =
      list
        .map(
          (t, i) =>
            `<span class="tk-tg">${esc(t)}<button type="button" data-ck-x="${i}" aria-label="Remove label ${esc(t)}">×</button></span>`
        )
        .join("") +
      `<input type="text" list="ckLabels" placeholder="${list.length ? "" : "Add a label, press Enter"}" aria-label="Add label">`;
    if (focus) el.querySelector("input")?.focus();
  };
  const add = (raw: string): boolean => {
    const v = canonicalLabel(raw).replace(/,$/, "");
    if (v && !list.some((x) => x.toLowerCase() === v.toLowerCase())) {
      list.push(v);
      onChange(list);
      return true;
    }
    return false;
  };
  el.onkeydown = (e) => {
    const inp = e.target as HTMLInputElement;
    if (inp.tagName !== "INPUT") return;
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      e.stopPropagation();
      add(inp.value);
      inp.value = "";
      draw(true);
    } else if (e.key === "Backspace" && !inp.value && list.length) {
      list.pop();
      onChange(list);
      draw(true);
    }
  };
  el.oninput = (e) => {
    const ie = e as InputEvent;
    if (!ie.inputType || ie.inputType === "insertReplacementText") {
      const inp = e.target as HTMLInputElement;
      if (add(inp.value)) {
        inp.value = "";
        draw(true);
      }
    }
  };
  (el as any).onfocusout = (e) => {
    const inp = e.target as HTMLInputElement;
    if (inp.tagName === "INPUT" && inp.value.trim() && add(inp.value)) {
      inp.value = "";
      setTimeout(() => draw(false), 0);
    }
  };
  el.onclick = (e) => {
    const x = (e.target as HTMLElement).closest("[data-ck-x]") as HTMLElement | null;
    if (x) {
      list.splice(Number(x.dataset.ckX), 1);
      onChange(list);
      draw(true);
    } else {
      el.querySelector("input")?.focus();
    }
  };
  draw(false);
}

/* ===== Mutations ===== */

function markMetaDirty(c: TrackerCheck): void {
  c.dirty = false;
  saveLocal();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const cur = checks.find((x) => x.id === c.id);
    if (!cur) return;
    syncCheckMeta(cur);
  }, 400);
}

function setStep(c: TrackerCheck, i: number, done: boolean): void {
  const s = c.steps[i];
  if (!s) return;
  s.d = done;
  s.doneBy = done ? syncUserEmail() : "";
  s.doneAt = done ? Date.now() : null;
  saveLocal();
  if (!syncCheckStep(c.id, s.id, { d: done, doneBy: s.doneBy, doneAt: s.doneAt })) {
    c.dirty = true;
  }
  render();
}

function addStep(c: TrackerCheck, text: string): void {
  const s: CheckStep = { id: stepId(), t: text, d: false };
  c.steps.push(s);
  saveLocal();
  if (!syncCheckStepAdd(c.id, s)) c.dirty = true;
  render();
}

function removeStep(c: TrackerCheck, i: number): void {
  const s = c.steps[i];
  if (!s) return;
  c.steps.splice(i, 1);
  saveLocal();
  if (!syncCheckStepRemove(c.id, s.id)) c.dirty = true;
  render();
}

async function publish(c: TrackerCheck): Promise<void> {
  if (!c.deleted && c.seq == null) {
    const seq = await nextCheckSeq();
    if (seq != null) {
      c.seq = seq;
      saveLocal();
      render();
    }
  }
  if (syncCheck(c)) c.dirty = false;
  saveLocal();
  if (c.pendingShots.length) void uploadPending(c);
}

function deleteCheck(id: string): void {
  const c = checks.find((x) => x.id === id);
  if (!c) return;
  if (!confirm("Delete this checklist? It will be removed for everyone.")) return;
  const urls = [...c.shots];
  urls.forEach((url) => {
    const cacheId = shotMap[url];
    if (!cacheId) return;
    void imgDel(cacheId);
    delete shotMap[url];
  });
  saveShotMap();
  c.shots = [];
  c.deleted = true;
  c.dirty = true;
  selC = null;
  saveLocal();
  render();
  void deleteCheckImages(urls);
  c.pendingShots.forEach((imgId) => void imgDel(imgId));
  c.pendingShots = [];
  if (syncCheck(c)) c.dirty = false;
  saveLocal();
}

/* ===== Add-checklist modal ===== */

function setPri(p: Pri): void {
  newPri = p;
  const el = $("#ckNPri");
  if (!el) return;
  el.innerHTML = PRI_LIST.map(
    (k) =>
      `<button type="button" style="color:${PRI_COLOR[k]}" class="${k === p ? "on" : ""}" data-ck-s="${k}">${k}</button>`
  ).join("");
}

function openModal(): void {
  newLabels = activeLabels();
  newShots = [];
  const tags = $("#ckNTags") as HTMLElement | null;
  if (tags) tagBox(tags, newLabels, () => {});
  drawNewShots();
  const title = $("#ckNTitle") as HTMLInputElement | null;
  const steps = $("#ckNSteps") as HTMLTextAreaElement | null;
  const notes = $("#ckNNotes") as HTMLTextAreaElement | null;
  if (title) title.value = "";
  if (steps) steps.value = "";
  if (notes) notes.value = "";
  setPri("Medium");
  $("#ckScrim")?.classList.add("show");
  setTimeout(() => title?.focus(), 50);
}

function closeModal(): void {
  $("#ckScrim")?.classList.remove("show");
}

function newIsDirty(): boolean {
  const title = ($("#ckNTitle") as HTMLInputElement | null)?.value.trim();
  const steps = ($("#ckNSteps") as HTMLTextAreaElement | null)?.value.trim();
  const notes = ($("#ckNNotes") as HTMLTextAreaElement | null)?.value.trim();
  return Boolean(title || steps || notes || newShots.length);
}

function tryClose(): void {
  if (!$("#ckScrim")?.classList.contains("show")) return;
  if (newIsDirty()) $("#ckCf")?.classList.add("show");
  else closeModal();
}

async function saveCheck(again: boolean): Promise<void> {
  const titleEl = $("#ckNTitle") as HTMLInputElement | null;
  const title = titleEl?.value.trim() || "";
  if (!title) {
    titleEl?.focus();
    return;
  }
  const steps = parseSteps(($("#ckNSteps") as HTMLTextAreaElement | null)?.value || "");
  const c: TrackerCheck = {
    id: uuid(),
    seq: null,
    title,
    pri: newPri,
    labels: newLabels.map(canonicalLabel).filter(Boolean),
    steps,
    notes: ($("#ckNNotes") as HTMLTextAreaElement | null)?.value || "",
    shots: [],
    pendingShots: [...newShots],
    date: today(),
    deleted: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    dirty: true,
    updatedBy: "",
  };
  checks.push(c);
  saveLocal();
  cfilter = "All";
  void publish(c);
  if (again) {
    newShots = [];
    drawNewShots();
    if (titleEl) titleEl.value = "";
    const st = $("#ckNSteps") as HTMLTextAreaElement | null;
    const nt = $("#ckNNotes") as HTMLTextAreaElement | null;
    if (st) st.value = "";
    if (nt) nt.value = "";
    render();
    toast(
      "Checklist added. " +
        checks.filter((x) => !x.deleted && x.date === today()).length +
        " added today. Ready for the next one."
    );
    titleEl?.focus();
  } else {
    closeModal();
    if (matchesLabel(c)) selC = c.id;
    render();
    if (!matchesLabel(c)) toast("Checklist added. It is hidden by your label filter.");
  }
}

function toast(msg: string): void {
  const t = $("#tkToast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}

/* ===== Wiring ===== */

export function initChecks(): void {
  if (initialized) return;
  initialized = true;

  const tags = $("#ckNTags") as HTMLElement | null;
  if (tags) tagBox(tags, newLabels, () => {});

  $("#topAddCheck")?.addEventListener("click", openModal);

  $("#ckNPri")?.addEventListener("click", (e) => {
    const s = (e.target as HTMLElement).dataset.ckS;
    if (s) setPri(s as Pri);
  });

  $("#ckNPick")?.addEventListener("click", () => $("#ckNFile")?.click());
  $("#ckNFile")?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files || [])];
    input.value = "";
    void attachFiles(files, "new");
  });
  $("#ckNShots")?.addEventListener("click", (e) => {
    const rm = (e.target as HTMLElement).closest("[data-ck-rm]") as HTMLElement | null;
    if (rm) {
      const idx = Number(rm.dataset.ckRm);
      const id = newShots[idx];
      newShots.splice(idx, 1);
      if (id) void imgDel(id);
      drawNewShots();
    }
  });

  const drop = $("#ckNDrop");
  if (drop) {
    drop.addEventListener("dragover", (e) => {
      e.preventDefault();
      drop.style.borderColor = "var(--tk-accent)";
    });
    drop.addEventListener("dragleave", () => {
      drop.style.borderColor = "";
    });
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.style.borderColor = "";
      const files = [...(e as DragEvent).dataTransfer!.files];
      void attachFiles(files, "new");
    });
  }

  $("#ckMx")?.addEventListener("click", tryClose);
  $("#ckNCancel")?.addEventListener("click", tryClose);
  $("#ckNClose")?.addEventListener("click", () => void saveCheck(false));
  $("#ckNAgain")?.addEventListener("click", () => void saveCheck(true));
  $("#ckScrim")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "ckScrim") tryClose();
  });
  $("#ckCfKeep")?.addEventListener("click", () => {
    $("#ckCf")?.classList.remove("show");
    ($("#ckNTitle") as HTMLInputElement | null)?.focus();
  });
  $("#ckCfDiscard")?.addEventListener("click", () => {
    $("#ckCf")?.classList.remove("show");
    closeModal();
  });
  $("#ckCf")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "ckCf") $("#ckCf")?.classList.remove("show");
  });

  $("#ckList")?.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest(".tk-row") as HTMLElement | null;
    if (!row) return;
    const c = checks.find((x) => x.id === row.dataset.ckId && !x.deleted);
    if (!c) return;
    if ((e.target as HTMLElement).closest("[data-ck-rk]")) {
      const allDone = c.steps.length > 0 && c.steps.every((s) => s.d);
      const email = syncUserEmail();
      let synced = true;
      for (const s of c.steps) {
        s.d = !allDone;
        s.doneBy = !allDone ? email : "";
        s.doneAt = !allDone ? Date.now() : null;
        synced = syncCheckStep(c.id, s.id, { d: s.d, doneBy: s.doneBy, doneAt: s.doneAt }) && synced;
      }
      if (!synced) c.dirty = true;
      saveLocal();
      render();
      return;
    }
    selC = selC === c.id ? null : c.id;
    render();
    if (selC) ($("#ckLogBug") as HTMLElement | null)?.focus({ preventScroll: true });
  });
  $("#ckList")?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && target.classList.contains("tk-row")) {
      e.preventDefault();
      target.click();
    }
  });

  $("#ckFilters")?.addEventListener("click", (e) => {
    const f = (e.target as HTMLElement).dataset.ckF;
    if (f) {
      cfilter = f;
      render();
    }
  });
  $("#ckKpis")?.addEventListener("click", (e) => {
    const k = (e.target as HTMLElement).closest("[data-ck-cf]") as HTMLElement | null;
    if (k) {
      cfilter = k.dataset.ckCf || "All";
      render();
    }
  });

  $("#ckLbar")?.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-ck-l]") as HTMLElement | null;
    if (!b) return;
    const v = b.dataset.ckL;
    if (v === "*") clearLabelFilter();
    else toggleLabelFilter(v);
    selC = null;
    render();
  });

  const panel = $("#ckPanel");
  panel?.addEventListener("input", (e) => {
    const c = checks.find((x) => x.id === selC && !x.deleted);
    if (!c) return;
    const field = (e.target as HTMLElement).dataset.ckK;
    if (!field) return;
    (c as any)[field] = (e.target as HTMLInputElement | HTMLTextAreaElement).value;
    if (field === "title") {
      const h = document.querySelector("#ckPanel h3");
      if (h) h.textContent = c.title;
      const row = document.querySelector(
        `.tk-row[data-ck-id="${CSS.escape(c.id)}"] .tk-t`
      );
      if (row) row.textContent = c.title;
    }
    markMetaDirty(c);
    renderList();
  });
  panel?.addEventListener("change", (e) => {
    const c = checks.find((x) => x.id === selC && !x.deleted);
    if (!c) return;
    const i = (e.target as HTMLElement).dataset.ckI;
    if (i !== undefined) {
      const cb = e.target as HTMLInputElement;
      setStep(c, Number(i), cb.checked);
    }
  });
  panel?.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const c = checks.find((x) => x.id === selC && !x.deleted);
    if (!c) return;
    if (t.id === "ckPc") {
      selC = null;
      render();
      return;
    }
    if (t.closest("#ckPDel")) {
      if (selC) deleteCheck(selC);
      return;
    }
    if (t.id === "ckLogBug") {
      openBugPrefilled("Failed: " + c.title, c.labels);
      return;
    }
    const pb = t.closest("[data-ck-pri]") as HTMLElement | null;
    if (pb) {
      c.pri = pb.dataset.ckPri as Pri;
      markMetaDirty(c);
      render();
      return;
    }
    const del = t.closest("[data-ck-del]") as HTMLElement | null;
    if (del) {
      e.preventDefault();
      removeStep(c, Number(del.dataset.ckDel));
      return;
    }
    const rmUrl = t.closest("[data-ck-rm-url]") as HTMLElement | null;
    if (rmUrl) {
      const idx = Number(rmUrl.dataset.ckRmUrl);
      const url = c.shots[idx];
      c.shots.splice(idx, 1);
      if (url) {
        const cacheId = shotMap[url];
        if (cacheId) {
          void imgDel(cacheId);
          delete shotMap[url];
          saveShotMap();
        }
        void deleteCheckImages([url]);
      }
      markMetaDirty(c);
      renderPanel();
      return;
    }
    const rmPending = t.closest("[data-ck-rm-pending]") as HTMLElement | null;
    if (rmPending) {
      const idx = Number(rmPending.dataset.ckRmPending);
      const id = c.pendingShots[idx];
      c.pendingShots.splice(idx, 1);
      if (id) void imgDel(id);
      markMetaDirty(c);
      renderPanel();
      return;
    }
  });
  panel?.addEventListener("keydown", (e) => {
    const c = checks.find((x) => x.id === selC && !x.deleted);
    if (c && (e.target as HTMLElement).id === "ckAddStep" && e.key === "Enter") {
      e.preventDefault();
      const v = (e.target as HTMLInputElement).value.trim();
      if (v) {
        addStep(c, v);
        ($("#ckAddStep") as HTMLInputElement | null)?.focus();
      }
    }
  });
  panel?.addEventListener("dragover", (e) => e.preventDefault());
  panel?.addEventListener("drop", (e) => {
    e.preventDefault();
    const c = checks.find((x) => x.id === selC && !x.deleted);
    if (!c) return;
    const files = [...(e as DragEvent).dataTransfer!.files];
    void attachFiles(files, c);
  });

  document.addEventListener("paste", (e) => {
    if ($("#pgChecks")?.hidden && !$("#ckScrim")?.classList.contains("show")) return;
    const p = pastedImages(e);
    if (!p.files.length) return;
    if ($("#ckScrim")?.classList.contains("show")) {
      e.preventDefault();
      void attachFiles(p.files, "new");
    } else if (selC) {
      const c = checks.find((x) => x.id === selC && !x.deleted);
      if (c) {
        e.preventDefault();
        void attachFiles(p.files, c);
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    const modalOpen = Boolean($("#ckScrim")?.classList.contains("show"));
    const cfOpen = Boolean($("#ckCf")?.classList.contains("show"));
    const target = e.target as HTMLElement;
    const typing = /INPUT|TEXTAREA|SELECT/.test(target.tagName || "") || target.isContentEditable;
    if (
      !typing &&
      !anyModalOpen() &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key.toLowerCase() === "c"
    ) {
      e.preventDefault();
      openModal();
    }
    if (modalOpen && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
      (($(e.shiftKey ? "#ckNClose" : "#ckNAgain") as HTMLElement)).click();
    }
    if (e.key === "Escape") {
      if (cfOpen) {
        $("#ckCf")?.classList.remove("show");
        return;
      }
      if (modalOpen) {
        tryClose();
        return;
      }
      if (selC && !anyModalOpen()) {
        selC = null;
        render();
      }
    }
  });
  $("#ckScrim")?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    if (t.tagName === "TEXTAREA" || t.tagName === "BUTTON" || t.closest(".tk-tags")) return;
    e.preventDefault();
    void saveCheck(true);
  });

  // Close the panel when clicking empty space (not the panel, rows or controls).
  document.addEventListener("click", (e) => {
    if ($("#pgChecks")?.hidden) return;
    const app = $("#ckApp");
    if (!app || !app.classList.contains("open")) return;
    const t = e.target as HTMLElement;
    if (
      t.closest(
        ".tk-aside, .tk-row, button, input, select, textarea, label, a, .tk-scrim, .tb-pop, .tk-tags"
      )
    )
      return;
    selC = null;
    render();
  });

  window.addEventListener("online", () => void flushChecks());

  render();
  void flushChecks();
}

/** Re-render when the Checklists page becomes visible. */
export function renderChecks(): void {
  render();
  void flushChecks();
}
