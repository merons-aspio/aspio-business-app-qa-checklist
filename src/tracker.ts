/**
 * Bug tracker — the app's landing page.
 *
 * Local-first: every bug is cached in localStorage (`aspio-qa-tracker`) so the
 * page paints instantly and works signed-out/offline. When signed in, each bug
 * is mirrored to `qaRuns/current/tracker/{uuid}` (one document per bug) and
 * screenshots are uploaded to Firebase Storage, with IndexedDB kept as the
 * offline cache. Deletes are soft (tombstones) so they cannot be resurrected.
 */
import { $, esc, anyModalOpen } from "./lib/dom";
import { addImgs, imgDel, imgGet, pastedImages } from "./lib/images";
import { nextTrackerSeq, syncTracker } from "./sync";
import { deleteTrackerImages, uploadTrackerImage } from "./lib/storage";
import {
  activeLabels,
  clearLabelFilter,
  getLabelFilter,
  labelChips,
  matchesLabel,
  toggleLabelFilter,
} from "./area";
import { canonicalLabel, labelKey } from "./shared/labels";

type Sev = "Critical" | "High" | "Medium" | "Low";
type Stat = "Open" | "In progress" | "Fixed";

interface TrackerBug {
  /** Real identity — a UUID so offline devices can never collide. */
  id: string;
  /** Human-friendly number reserved on the server; null until synced. */
  seq: number | null;
  title: string;
  sev: Sev;
  labels: string[];
  status: Stat;
  date: string;
  desc: string;
  notes: string;
  /** Uploaded Storage download URLs. */
  shots: string[];
  /** IndexedDB ids still waiting to upload. */
  pendingShots: string[];
  deleted: boolean;
  createdAt: number | null;
  updatedAt: number | null;
  dirty: boolean;
  updatedBy: string;
}

interface ExportState {
  when: string;
  sev: Set<string>;
  st: Set<string>;
  lb: Set<string>;
}

const KEY = "aspio-qa-tracker";
const SHOT_MAP_KEY = "aspio-qa-tracker-imgs";
const SEV: Record<Sev, string> = {
  Critical: "var(--tk-crit)",
  High: "var(--tk-high)",
  Medium: "var(--tk-med)",
  Low: "var(--tk-low)",
};
const STAT: Stat[] = ["Open", "In progress", "Fixed"];
const MODS = [
  "Bookings",
  "Marketplace",
  "Customers",
  "Payments",
  "Settings",
  "Onboarding",
];
const HEAVY_DAY = 5;
const HEAVY_OPEN = 10;

let bugs: TrackerBug[] = loadLocal();
/** Uploaded URL → IndexedDB id, so screenshots still render offline. */
let shotMap: Record<string, string> = loadShotMap();
let filter = "All";
let sel: string | null = null;
let newSev: Sev = "Medium";
let newLabels: string[] = [];
let newShots: string[] = [];
let ex: ExportState = {
  when: "all",
  sev: new Set(),
  st: new Set(),
  lb: new Set(),
};
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let initialized = false;

/* ===== Dates & ids ===== */

const isoDate = (back: number): string => {
  const d = new Date();
  d.setDate(d.getDate() - back);
  // Format in local time so "today" matches the tester's calendar day.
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
const dispId = (b: TrackerBug): string =>
  b.seq != null ? "#" + b.seq : "#" + b.id.slice(0, 6);
const uuid = (): string =>
  typeof crypto !== "undefined" && (crypto as any).randomUUID
    ? (crypto as any).randomUUID()
    : "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

/* ===== Local cache ===== */

function normalize(b: any): TrackerBug {
  return {
    id: String(b.id),
    seq: typeof b.seq === "number" ? b.seq : null,
    title: String(b.title || ""),
    sev: (SEV as any)[b.sev] ? (b.sev as Sev) : "Medium",
    labels: Array.isArray(b.labels) ? b.labels.map(String) : [],
    status: STAT.includes(b.status) ? (b.status as Stat) : "Open",
    date: typeof b.date === "string" ? b.date : today(),
    desc: String(b.desc || ""),
    notes: String(b.notes || ""),
    shots: Array.isArray(b.shots) ? b.shots.map(String) : [],
    pendingShots: Array.isArray(b.pendingShots) ? b.pendingShots.map(String) : [],
    deleted: Boolean(b.deleted),
    createdAt: typeof b.createdAt === "number" ? b.createdAt : null,
    updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : null,
    dirty: Boolean(b.dirty),
    updatedBy: String(b.updatedBy || ""),
  };
}

function loadLocal(): TrackerBug[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((b: any) => b && typeof b.id === "string").map(normalize);
  } catch {
    return [];
  }
}

function saveLocal(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(bugs));
  } catch {
    /* storage full/unavailable — the in-memory list still works */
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
    /* storage full/unavailable — remote URLs still work */
  }
}

/** Drop cached images whose URL is no longer referenced by a local bug. */
function pruneShotMap(): void {
  const live = new Set<string>();
  bugs.forEach((b) => b.shots.forEach((url) => live.add(url)));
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

export function getLocalBugs(): TrackerBug[] {
  return bugs;
}

/** First full server snapshot: merge with the local cache, never duplicating. */
export function applyTrackerBugs(remote: any[]): void {
  const remoteById = new Map<string, any>(remote.map((r) => [r.id, r]));
  const byId = new Map<string, TrackerBug>(bugs.map((b) => [b.id, b]));
  for (const r of remote) {
    const local = byId.get(r.id);
    if (r.deleted) {
      // Tombstones always win, so a stale device cannot resurrect the bug.
      byId.set(r.id, {
        ...(local || normalize(r)),
        ...r,
        pendingShots: local?.pendingShots || [],
        dirty: false,
      });
      continue;
    }
    if (local?.dirty) continue; // keep an unsent local edit
    byId.set(r.id, {
      ...(local || normalize(r)),
      ...r,
      pendingShots: local?.pendingShots || [],
      dirty: false,
    });
  }
  // Rows that never reached the server (created signed-out/offline) must upload.
  for (const b of bugs) {
    if (!remoteById.has(b.id)) {
      const cur = byId.get(b.id);
      if (cur) byId.set(b.id, { ...cur, dirty: true });
    }
  }
  bugs = [...byId.values()];
  pruneShotMap();
  saveLocal();
  render();
  void flushDirty();
}

/** One server change after the first snapshot. */
export function applyTrackerBug(remote: any, removed: boolean): void {
  const i = bugs.findIndex((b) => b.id === remote.id);
  if (removed) {
    if (i >= 0) bugs.splice(i, 1);
  } else if (remote.deleted) {
    const local = i >= 0 ? bugs[i] : null;
    const next: TrackerBug = {
      ...(local || normalize(remote)),
      ...remote,
      pendingShots: local?.pendingShots || [],
      dirty: false,
    };
    if (i >= 0) bugs[i] = next;
    else bugs.push(next);
  } else if (i < 0) {
    bugs.push({ ...normalize(remote), pendingShots: [], dirty: false });
  } else if (!bugs[i].dirty) {
    bugs[i] = {
      ...bugs[i],
      ...remote,
      pendingShots: bugs[i].pendingShots,
      dirty: false,
    };
  }
  pruneShotMap();
  saveLocal();
  render();
}

/** Flush pending local edits/screenshots (used on reconnect and before sign-out). */
export async function flushTracker(): Promise<void> {
  for (const b of bugs.filter(
    (x) => x.pendingShots.length || x.dirty || (!x.deleted && x.seq == null)
  )) {
    if (b.pendingShots.length) await uploadPending(b);
    if (!b.deleted && b.seq == null) {
      const seq = await nextTrackerSeq();
      if (seq != null) {
        b.seq = seq;
        b.dirty = true;
        saveLocal();
      }
    }
    if (b.dirty && syncTracker(b)) b.dirty = false;
  }
  saveLocal();
  render();
}

/** Privacy: drop cached team bugs when the account signs out. */
export function clearTrackerCache(): void {
  const ids = new Set<string>();
  bugs.forEach((b) => b.pendingShots.forEach((id) => ids.add(id)));
  Object.values(shotMap).forEach((id) => ids.add(id));
  ids.forEach((id) => void imgDel(id));
  shotMap = {};
  saveShotMap();
  bugs = [];
  sel = null;
  saveLocal();
  render();
}

/* ===== Rendering ===== */

const visibleBugs = (): TrackerBug[] =>
  bugs.filter((b) => !b.deleted && matchesLabel(b));

function render(): void {
  renderLabels();
  renderLabelBar();
  renderKpis();
  renderFilters();
  renderList();
  renderPanel();
}

function renderLabelBar(): void {
  const el = $("#tkLbar");
  if (!el) return;
  const { chips, noLabel } = labelChips(bugs.filter((b) => !b.deleted));
  const lf = getLabelFilter();
  let html = `<span class="tk-lcap">Labels</span><button type="button" class="tk-chip ${lf.size ? "" : "on"}" data-tk-l="*">All</button>`;
  for (const c of chips) {
    html += `<button type="button" class="tk-chip ${c.selected ? "on" : ""}" data-tk-l="${esc(c.key)}">${esc(c.label)} ${c.count}</button>`;
  }
  if (noLabel || lf.has("")) {
    html += `<button type="button" class="tk-chip ${lf.has("") ? "on" : ""}" data-tk-l="">No label ${noLabel}</button>`;
  }
  el.innerHTML = html;
}

function renderLabels(): void {
  const el = $("#tkLabels");
  if (!el) return;
  const all = [...new Set([...MODS, ...bugs.flatMap((b) => b.labels)])];
  el.innerHTML = all.map((m) => `<option value="${esc(m)}">`).join("");
}

function updateAddBadge(): void {
  const count = bugs.filter((b) => !b.deleted && b.date === today()).length;
  const el = $("#topAddCnt");
  if (!el) return;
  el.hidden = !count;
  el.textContent = String(count);
  el.className = "tb-cnt" + (count >= HEAVY_DAY ? " hot" : "");
  el.title =
    count >= HEAVY_DAY ? "Heavy bug day" : count + " found today";

  const open = bugs.filter((b) => !b.deleted && b.status !== "Fixed").length;
  const nav = $("#navBugCnt");
  if (nav) {
    nav.hidden = !open;
    nav.textContent = String(open);
  }
}

function renderKpis(): void {
  const live = visibleBugs();
  const t = live.filter((b) => b.date === today()).length;
  const y = live.filter((b) => b.date === isoDate(1)).length;
  const open = live.filter((b) => b.status !== "Fixed");
  const fixed = live.length - open.length;
  const hot = open.filter(
    (b) => b.sev === "Critical" || b.sev === "High"
  ).length;
  const rate = live.length ? Math.round((fixed / live.length) * 100) : 0;
  const week = [6, 5, 4, 3, 2, 1, 0].map((d) => ({
    n: live.filter((b) => b.date === isoDate(d)).length,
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
  const heavy = t >= HEAVY_DAY;
  const clampWarn = hot || open.length >= HEAVY_OPEN;
  $("#tkKpis").innerHTML = `
    <div class="tk-k tk-primary ${heavy ? "hot" : ""}">
      <div class="tk-lb">Found today${heavy ? '<span class="tk-pill">Heavy day</span>' : ""}</div>
      <div class="tk-v">${t}</div>
      <div class="tk-sb">${heavy ? "High volume. Worth a sync with dev." : delta}</div>
    </div>
    <button type="button" class="tk-k" data-tk-kf="Open">
      <div class="tk-lb">Still open</div>
      <div class="tk-v">${open.length}</div>
      <div class="tk-sb" style="${clampWarn ? "color:var(--tk-crit);font-weight:600" : ""}">${open.length >= HEAVY_OPEN ? "Backlog is growing. " : ""}${hot ? hot + " critical or high" : "None critical or high"}</div>
    </button>
    <button type="button" class="tk-k" data-tk-kf="Fixed">
      <div class="tk-lb">Fix rate</div>
      <div class="tk-v">${rate}%</div>
      <div class="tk-meter"><i style="width:${rate}%"></i></div>
      <div class="tk-sb" style="margin-top:6px">${fixed} of ${live.length} fixed</div>
    </button>
    <div class="tk-k tk-wide">
      <div class="tk-lb">Last 7 days · ${total} found</div>
      <div class="tk-spark">${week
        .map(
          (w) =>
            `<div class="${w.td ? "td" : ""}"><em>${w.n || ""}</em><i style="height:${Math.max(3, Math.round((w.n / max) * 30))}px"></i>${w.l}</div>`
        )
        .join("")}</div>
    </div>`;
  updateAddBadge();
}

function renderFilters(): void {
  const live = visibleBugs();
  const all = ["All", ...STAT];
  $("#tkFilters").innerHTML = all
    .map(
      (f) =>
        `<button type="button" class="tk-chip ${f === filter ? "on" : ""}" data-tk-f="${f}">${f} ${f === "All" ? live.length : live.filter((b) => b.status === f).length}</button>`
    )
    .join("");
}

function metaHtml(b: TrackerBug): string {
  return (
    b.labels.map((l) => `<span class="tk-tg sm">${esc(l)}</span>`).join("") +
    `<span>${dispId(b)}</span>`
  );
}

function renderList(): void {
  const live = visibleBugs()
    .filter((b) => filter === "All" || b.status === filter)
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        (b.createdAt || 0) - (a.createdAt || 0) ||
        (b.seq || 0) - (a.seq || 0)
    );
  let html = "";
  let last = "";
  for (const b of live) {
    if (b.date !== last) {
      last = b.date;
      html += `<div class="tk-grp">${fmtDate(b.date)}</div>`;
    }
    html += `<div class="tk-row ${sel === b.id ? "sel" : ""}" data-tk-id="${esc(b.id)}" role="button" tabindex="0">
      <span class="tk-bar" style="background:${SEV[b.sev]}"></span>
      <span><span class="tk-t">${esc(b.title)}</span><br><span class="tk-m">${metaHtml(b)}</span></span>
      <span class="tk-sev" style="color:${SEV[b.sev]}">${esc(b.sev)}</span>
      <span class="tk-qs" aria-label="Set status">${STAT.map(
        (s) =>
          `<button type="button" class="${s === b.status ? "on" : ""} ${s === "Fixed" ? "fx" : ""}" data-tk-qs="${s}">${s}</button>`
      ).join("")}</span>
    </div>`;
  }
  $("#tkList").innerHTML =
    html || '<div class="tk-empty">No bugs here. Tap Add bug when you find one.</div>';
  fillTrackerImgs($("#tkList"));
}

function shotsHtml(b: TrackerBug): string {
  const saved = b.shots
    .map((u, i) => {
      const cacheId = shotMap[u];
      const source = cacheId
        ? `data-tk-idb="${esc(cacheId)}" data-tk-url="${esc(u)}"`
        : `src="${esc(u)}" data-tk-url="${esc(u)}"`;
      return `<figure class="tk-shot"><img ${source} alt="Screenshot" loading="lazy"><button type="button" class="tk-rm" data-tk-rm-url="${i}" aria-label="Remove screenshot">✕</button></figure>`;
    })
    .join("");
  const pending = b.pendingShots
    .map(
      (id, i) =>
        `<figure class="tk-shot"><img alt="Screenshot" data-tk-idb="${esc(id)}"><button type="button" class="tk-rm" data-tk-rm-pending="${i}" aria-label="Remove screenshot">✕</button></figure>`
    )
    .join("");
  return saved + pending;
}

function renderPanel(): void {
  const bug = bugs.find((b) => b.id === sel && !b.deleted);
  const app = $("#tkApp");
  if (app) app.classList.toggle("open", Boolean(bug));
  const panel = $("#tkPanel");
  if (!panel) return;
  if (!bug) {
    panel.innerHTML = "";
    return;
  }
  panel.innerHTML = `
    <div class="tk-ph"><h3>${esc(bug.title)}</h3><button type="button" class="tk-icon" id="tkPc" aria-label="Close">✕</button></div>
    <div class="tk-fld"><label>Status</label><div class="tk-seg">${STAT.map(
      (s) =>
        `<button type="button" class="${s === bug.status ? "on" : ""} ${s === "Fixed" ? "fx" : ""}" data-tk-k="status" data-tk-v="${s}">${s}</button>`
    ).join("")}</div></div>
    <div class="tk-fld"><label>Severity</label><div class="tk-seg tk-sv">${(
      Object.keys(SEV) as Sev[]
    )
      .map(
        (s) =>
          `<button type="button" class="${s === bug.sev ? "on" : ""}" style="--c:${SEV[s]}" data-tk-k="sev" data-tk-v="${s}">${s}</button>`
      )
      .join("")}</div></div>
    <div class="tk-fld"><label>Title</label><input type="text" data-tk-k="title" value="${esc(bug.title)}"></div>
    <div class="tk-fld"><label>Labels</label><div class="tk-tags" id="tkPTags"></div></div>
    <div class="tk-fld"><label>Steps and what you saw</label><textarea data-tk-k="desc">${esc(bug.desc)}</textarea></div>
    <div class="tk-fld"><label>Dev notes</label><textarea data-tk-k="notes" placeholder="Fix details, commit link, retest result…">${esc(bug.notes)}</textarea></div>
    <div class="tk-fld"><label>Screenshots</label><div class="tk-shots">${shotsHtml(bug)}</div><div class="tk-drop">Paste with Ctrl/Cmd+V or drop an image</div></div>
    <div class="tk-meta">Logged ${fmtDate(bug.date).toLowerCase()} · ${dispId(bug)}${bug.updatedBy ? " · " + esc(bug.updatedBy.split("@")[0]) : ""}</div>
    <div class="tk-row2"><button type="button" class="tk-btn tk-ghost tk-danger" id="tkPDel">Delete bug</button></div>`;
  const tags = $("#tkPTags") as HTMLElement | null;
  if (tags) {
    tagBox(tags, bug.labels, () => {
      const row = document.querySelector(
        `.tk-row[data-tk-id="${CSS.escape(bug.id)}"] .tk-m`
      );
      if (row) row.innerHTML = metaHtml(bug);
    });
  }
  fillTrackerImgs(panel);
}

/* ===== Screenshot helpers ===== */

async function fillTrackerImgs(root: ParentNode): Promise<void> {
  for (const img of root.querySelectorAll<HTMLImageElement>(
    "img[data-tk-idb]:not([src])"
  )) {
    const id = img.dataset.tkIdb;
    if (!id) continue;
    const o = await imgGet(id);
    if (o?.url) img.src = o.url;
    else if (img.dataset.tkUrl) img.src = img.dataset.tkUrl;
    else img.closest(".tk-shot")?.remove();
  }
}

async function uploadPending(bug: TrackerBug): Promise<void> {
  if (!bug.pendingShots.length) return;
  const remaining: string[] = [];
  for (const idbId of bug.pendingShots) {
    const url = await uploadTrackerImage(idbId, bug.id);
    if (url) {
      bug.shots.push(url);
      shotMap[url] = idbId;
      saveShotMap();
    } else remaining.push(idbId);
  }
  bug.pendingShots = remaining;
  bug.dirty = true;
  saveLocal();
  if (syncTracker(bug)) bug.dirty = false;
  saveLocal();
  render();
}

async function attachFiles(
  files: File[],
  target: TrackerBug | "new"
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
  const el = $("#tkNShots");
  if (!el) return;
  el.innerHTML = newShots
    .map(
      (id, i) =>
        `<figure class="tk-shot"><img alt="Screenshot" data-tk-idb="${esc(id)}"><button type="button" class="tk-rm" data-tk-rm="${i}" aria-label="Remove screenshot">✕</button></figure>`
    )
    .join("");
  fillTrackerImgs(el);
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
            `<span class="tk-tg">${esc(t)}<button type="button" data-tk-x="${i}" aria-label="Remove label ${esc(t)}">×</button></span>`
        )
        .join("") +
      `<input type="text" list="tkLabels" placeholder="${list.length ? "" : "Add a label, press Enter"}" aria-label="Add label">`;
    if (focus) el.querySelector("input")?.focus();
  };
  const add = (raw: string): boolean => {
    const v = raw.trim().replace(/,$/, "").trim();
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
    const x = (e.target as HTMLElement).closest("[data-tk-x]") as HTMLElement | null;
    if (x) {
      list.splice(Number(x.dataset.tkX), 1);
      onChange(list);
      draw(true);
    } else {
      el.querySelector("input")?.focus();
    }
  };
  draw(false);
}

/* ===== Mutations ===== */

function markDirty(bug: TrackerBug): void {
  bug.dirty = true;
  saveLocal();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const cur = bugs.find((b) => b.id === bug.id);
    if (!cur) return;
    if (syncTracker(cur)) cur.dirty = false;
    saveLocal();
  }, 400);
}

async function publish(bug: TrackerBug): Promise<void> {
  if (!bug.deleted && bug.seq == null) {
    const seq = await nextTrackerSeq();
    if (seq != null) {
      bug.seq = seq;
      saveLocal();
      render();
    }
  }
  if (syncTracker(bug)) bug.dirty = false;
  saveLocal();
  if (bug.pendingShots.length) void uploadPending(bug);
}

function deleteBug(id: string): void {
  const bug = bugs.find((b) => b.id === id);
  if (!bug) return;
  if (!confirm("Delete this bug? It will be removed for everyone.")) return;
  const urls = [...bug.shots];
  urls.forEach((url) => {
    const cacheId = shotMap[url];
    if (!cacheId) return;
    void imgDel(cacheId);
    delete shotMap[url];
  });
  saveShotMap();
  bug.shots = [];
  bug.deleted = true;
  bug.dirty = true;
  sel = null;
  saveLocal();
  render();
  void deleteTrackerImages(urls);
  bug.pendingShots.forEach((imgId) => void imgDel(imgId));
  bug.pendingShots = [];
  if (syncTracker(bug)) bug.dirty = false;
  saveLocal();
}

/* ===== Add-bug modal ===== */

function setSev(s: Sev): void {
  newSev = s;
  const el = $("#tkNSev");
  if (!el) return;
  el.innerHTML = (Object.keys(SEV) as Sev[])
    .map(
      (k) =>
        `<button type="button" style="color:${SEV[k]}" class="${k === s ? "on" : ""}" data-tk-s="${k}">${k}</button>`
    )
    .join("");
}

function openModal(): void {
  newLabels = activeLabels();
  newShots = [];
  const tags = $("#tkNTags") as HTMLElement | null;
  if (tags) tagBox(tags, newLabels, () => {});
  drawNewShots();
  const title = $("#tkNTitle") as HTMLInputElement | null;
  const desc = $("#tkNDesc") as HTMLTextAreaElement | null;
  if (title) title.value = "";
  if (desc) desc.value = "";
  setSev("Medium");
  $("#tkScrim")?.classList.add("show");
  setTimeout(() => title?.focus(), 50);
}

/**
 * Open the add-bug dialog prefilled from a checklist ("Found a bug? Log it").
 */
export function openBugPrefilled(title: string, labels: string[]): void {
  newLabels = labels.map(canonicalLabel).filter(Boolean);
  newShots = [];
  const tags = $("#tkNTags") as HTMLElement | null;
  if (tags) tagBox(tags, newLabels, () => {});
  drawNewShots();
  const t = $("#tkNTitle") as HTMLInputElement | null;
  const desc = $("#tkNDesc") as HTMLTextAreaElement | null;
  if (t) t.value = title;
  if (desc) desc.value = "";
  setSev("Medium");
  $("#tkScrim")?.classList.add("show");
  setTimeout(() => t?.focus(), 50);
}

function closeModal(): void {
  $("#tkScrim")?.classList.remove("show");
}

function newIsDirty(): boolean {
  const title = ($("#tkNTitle") as HTMLInputElement | null)?.value.trim();
  const desc = ($("#tkNDesc") as HTMLTextAreaElement | null)?.value.trim();
  return Boolean(title || desc || newShots.length || newLabels.length);
}

function tryClose(): void {
  if (!$("#tkScrim")?.classList.contains("show")) return;
  if (newIsDirty()) $("#tkCf")?.classList.add("show");
  else closeModal();
}

async function saveBug(again: boolean): Promise<void> {
  const titleEl = $("#tkNTitle") as HTMLInputElement | null;
  const title = titleEl?.value.trim() || "";
  if (!title) {
    titleEl?.focus();
    return;
  }
  const bug: TrackerBug = {
    id: uuid(),
    seq: null,
    title,
    sev: newSev,
    labels: [...newLabels],
    status: "Open",
    date: today(),
    desc: ($("#tkNDesc") as HTMLTextAreaElement | null)?.value || "",
    notes: "",
    shots: [],
    pendingShots: [...newShots],
    deleted: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    dirty: true,
    updatedBy: "",
  };
  bugs.push(bug);
  saveLocal();
  filter = "All";
  void publish(bug);
  if (again) {
    newShots = [];
    drawNewShots();
    if (titleEl) titleEl.value = "";
    const desc = $("#tkNDesc") as HTMLTextAreaElement | null;
    if (desc) desc.value = "";
    render();
    toast(
      "Bug logged. " +
        bugs.filter((b) => !b.deleted && b.date === today()).length +
        " found today. Ready for the next one."
    );
    titleEl?.focus();
  } else {
    closeModal();
    if (matchesLabel(bug)) sel = bug.id;
    render();
    if (!matchesLabel(bug)) toast("Bug logged. It is hidden by your label filter.");
  }
}

/* ===== Export ===== */

const labelSet = (): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of bugs.filter((b) => !b.deleted).flatMap((b) => b.labels)) {
    const k = labelKey(l);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out.sort((a, b) => a.localeCompare(b));
};

const optsOf = (k: "sev" | "st" | "lb"): string[] =>
  k === "sev" ? Object.keys(SEV) : k === "st" ? [...STAT] : ["", ...labelSet()];

function exMatch(b: TrackerBug): boolean {
  const d = b.date;
  const w = ex.when;
  const whenOk =
    w === "all" ||
    (w === "today" && d === today()) ||
    (w === "yday" && d === isoDate(1)) ||
    (w === "week" && d >= isoDate(6));
  return (
    whenOk &&
    ex.sev.has(b.sev) &&
    ex.st.has(b.status) &&
    (b.labels.length ? b.labels.some((l) => ex.lb.has(l)) : ex.lb.has(""))
  );
}

function drawExport(): void {
  const whens: Array<[string, string]> = [
    ["all", "All time"],
    ["today", "Today"],
    ["yday", "Yesterday"],
    ["week", "Last 7 days"],
  ];
  const group = (k: "sev" | "st" | "lb", title: string): string =>
    `<div class="tk-fld"><label class="tk-gl">${title}<span><button type="button" class="tk-link" data-tk-all="${k}">All</button> · <button type="button" class="tk-link" data-tk-none="${k}">None</button></span></label><div class="tk-seg">${optsOf(
      k
    )
      .map(
        (v) =>
          `<button type="button" class="${ex[k].has(v) ? "on" : ""}" data-tk-k="${k}" data-tk-v="${esc(v)}">${v === "" ? "No label" : esc(v)}</button>`
      )
      .join("")}</div></div>`;
  const body = $("#tkExBody");
  if (!body) return;
  body.innerHTML =
    `<div class="tk-fld"><label>When</label><div class="tk-seg">${whens
      .map(
        ([v, t]) =>
          `<button type="button" class="${ex.when === v ? "on" : ""}" data-tk-w="${v}">${t}</button>`
      )
      .join("")}</div></div>` +
    group("sev", "Severity") +
    group("st", "Status") +
    group("lb", "Labels");
  const n = bugs.filter((b) => !b.deleted && exMatch(b)).length;
  const count = $("#tkExCount");
  if (count) count.textContent = n + (n === 1 ? " bug" : " bugs") + " selected";
  document
    .querySelectorAll<HTMLButtonElement>("#tkExScrim [data-tk-fmt]")
    .forEach((b) => (b.disabled = !n));
}

function openExport(): void {
  const lf = getLabelFilter();
  ex = {
    when: "all",
    sev: new Set(optsOf("sev")),
    st: new Set(STAT),
    lb: new Set(
      lf.size
        ? optsOf("lb").filter((v) =>
            v === "" ? lf.has("") : lf.has(labelKey(v))
          )
        : optsOf("lb")
    ),
  };
  drawExport();
  $("#tkExScrim")?.classList.add("show");
}

function closeExport(): void {
  $("#tkExScrim")?.classList.remove("show");
}

function toast(msg: string): void {
  const t = $("#tkToast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}

async function saveFile(name: string, data: any): Promise<void> {
  let dl: any = null;
  try {
    const c = (window as any).claude;
    dl = c && c.use ? await c.use("downloads") : null;
  } catch {
    dl = null;
  }
  if (dl) {
    await dl.save({ filename: name, data });
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    data instanceof Blob ? data : new Blob([data])
  );
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function prep(
  src: string
): Promise<{ d: string; w: number; h: number } | null> {
  return new Promise((res) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const scale = Math.min(1, 1400 / img.naturalWidth);
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      const g = c.getContext("2d");
      if (!g) {
        res(null);
        return;
      }
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      res({ d: c.toDataURL("image/jpeg", 0.85), w: c.width, h: c.height });
    };
    img.onerror = () => res(null);
    img.src = src;
  });
}

async function shotSources(b: TrackerBug): Promise<string[]> {
  const out: string[] = [];
  for (const u of b.shots) {
    const cacheId = shotMap[u];
    const cached = cacheId ? await imgGet(cacheId) : null;
    out.push(cached?.url || u);
  }
  for (const id of b.pendingShots) {
    const o = await imgGet(id);
    if (o?.url) out.push(o.url);
  }
  return out;
}

async function buildPDF(rows: TrackerBug[]): Promise<any> {
  const { jsPDF } = (window as any).jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const W = 210;
  const H = 297;
  const M = 16;
  const CW = W - 2 * M;
  const X = M + 6;
  const TW = CW - 6;
  const RGB: Record<string, number[]> = {
    Critical: [217, 45, 75],
    High: [232, 116, 12],
    Medium: [199, 154, 0],
    Low: [107, 114, 128],
  };
  const AC: number[] = [138, 43, 226];
  const INK: number[] = [29, 20, 40];
  const MUTE: number[] = [117, 107, 132];
  let y = M;
  let top = M;
  let col: number[] = AC;
  const bar = (): void => {
    doc.setFillColor(col[0], col[1], col[2]);
    doc.rect(M, top, 1.2, Math.max(y - top, 1), "F");
  };
  const room = (h: number): void => {
    if (y + h > H - M - 6) {
      bar();
      doc.addPage();
      y = M;
      top = M;
    }
  };
  const write = (t: unknown, fs: number, st: string, c: number[]): void => {
    doc.setFont("helvetica", st);
    doc.setFontSize(fs);
    doc.setTextColor(c[0], c[1], c[2]);
    const lh = fs * 0.42;
    for (const line of doc.splitTextToSize(String(t), TW)) {
      room(lh);
      doc.text(line, X, y + lh * 0.78);
      y += lh;
    }
  };
  const fmtD = (d: string): string =>
    new Date(d + "T00:00").toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  doc.setFillColor(AC[0], AC[1], AC[2]);
  doc.rect(0, 0, W, 4, "F");
  y = M + 2;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(22);
  doc.setTextColor(INK[0], INK[1], INK[2]);
  doc.text("Bug report", M, y + 7);
  y += 11;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(MUTE[0], MUTE[1], MUTE[2]);
  doc.text(
    "Aspio Business App - Main branch - " +
      new Date().toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
      }),
    M,
    y + 4
  );
  y += 9;
  const c = (s: string): number => rows.filter((b) => b.status === s).length;
  const crit = rows.filter(
    (b) => b.sev === "Critical" || b.sev === "High"
  ).length;
  const stats: Array<[number, string]> = [
    [rows.length, "bugs"],
    [c("Open"), "open"],
    [c("In progress"), "in progress"],
    [c("Fixed"), "fixed"],
    [crit, "critical or high"],
  ];
  const bw = CW / stats.length;
  doc.setFillColor(241, 229, 253);
  doc.roundedRect(M, y, CW, 20, 3, 3, "F");
  stats.forEach(([n, l], i) => {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.setTextColor(AC[0], AC[1], AC[2]);
    doc.text(String(n), M + i * bw + 5, y + 9);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(MUTE[0], MUTE[1], MUTE[2]);
    doc.text(l, M + i * bw + 5, y + 15);
  });
  y += 26;
  const W2: Record<string, string> = {
    all: "All time",
    today: "Today",
    yday: "Yesterday",
    week: "Last 7 days",
  };
  const part = (k: "sev" | "st" | "lb", all: string): string =>
    ex[k].size === optsOf(k).length
      ? all
      : ex[k].size
        ? [...ex[k]].map((v) => (v === "" ? "No label" : v)).join(", ")
        : "None";
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(MUTE[0], MUTE[1], MUTE[2]);
  const ft = doc.splitTextToSize(
    "Filters: " +
      [
        W2[ex.when],
        part("sev", "all severities"),
        part("st", "all statuses"),
        part("lb", "all labels"),
      ].join("  |  "),
    CW
  );
  doc.text(ft, M, y + 3);
  y += ft.length * 3.6 + 8;
  for (const b of rows) {
    if (y > H - M - 40) {
      doc.addPage();
      y = M;
    }
    col = RGB[b.sev] || AC;
    top = y;
    const srcs = await shotSources(b);
    const imgs = (await Promise.all(srcs.map(prep))).filter(
      Boolean
    ) as Array<{ d: string; w: number; h: number }>;
    write(b.title, 13, "bold", INK);
    y += 1;
    room(6);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    doc.setTextColor(col[0], col[1], col[2]);
    doc.text(b.sev, X, y + 3.6);
    const mx = X + doc.getTextWidth(b.sev) + 4;
    doc.setFont("helvetica", "normal");
    doc.setTextColor(MUTE[0], MUTE[1], MUTE[2]);
    doc.text(
      [dispId(b), b.status, fmtD(b.date)]
        .concat(b.labels.length ? [b.labels.join(", ")] : [])
        .join("   |   "),
      mx,
      y + 3.6
    );
    y += 7;
    if (b.desc.trim()) {
      write("Steps and what you saw", 8, "bold", MUTE);
      write(b.desc, 10, "normal", INK);
    }
    if (b.notes.trim()) {
      y += 1.5;
      write("Dev notes", 8, "bold", MUTE);
      write(b.notes, 10, "normal", INK);
    }
    if (imgs.length) {
      y += 2;
      const cw = (TW - 4) / 2;
      for (let i = 0; i < imgs.length; i += 2) {
        const pair = imgs.slice(i, i + 2).map((m) => {
          let w = cw;
          let h = (w * m.h) / m.w;
          if (h > 64) {
            h = 64;
            w = (h * m.w) / m.h;
          }
          return { m, w, h };
        });
        const rh = Math.max(...pair.map((p) => p.h));
        room(rh + 3);
        pair.forEach((p, j) =>
          doc.addImage(p.m.d, "JPEG", X + j * (cw + 4), y, p.w, p.h)
        );
        y += rh + 3;
      }
    }
    bar();
    y += 9;
  }
  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    doc.setPage(p);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 160);
    doc.text("Quality is our culture.", M, H - 8);
    doc.text("Page " + p + " of " + n, W - M, H - 8, { align: "right" });
  }
  return doc;
}

async function doExport(fmt: string): Promise<void> {
  const rows = bugs
    .filter((b) => !b.deleted && exMatch(b))
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        (b.createdAt || 0) - (a.createdAt || 0)
    );
  try {
    if (fmt === "csv") {
      const q = (v: unknown): string =>
        '"' + String(v).replace(/"/g, '""') + '"';
      const csv = [
        [
          "ID",
          "Title",
          "Severity",
          "Status",
          "Labels",
          "Date",
          "Steps",
          "Notes",
          "Screenshots",
        ].join(","),
      ]
        .concat(
          rows.map((b) =>
            [
              b.seq != null ? b.seq : b.id,
              b.title,
              b.sev,
              b.status,
              b.labels.join("; "),
              b.date,
              b.desc,
              b.notes,
              b.shots.length + b.pendingShots.length,
            ]
              .map(q)
              .join(",")
          )
        )
        .join("\n");
      await saveFile("aspio-bugs-" + today() + ".csv", "\ufeff" + csv);
    } else {
      if (!(window as any).jspdf) {
        toast("PDF tools did not load. Check your connection and reload.");
        return;
      }
      toast("Building PDF...");
      const doc = await buildPDF(rows);
      await saveFile("aspio-bugs-" + today() + ".pdf", doc.output("arraybuffer"));
    }
    toast(rows.length + (rows.length === 1 ? " bug" : " bugs") + " exported");
  } catch (err: any) {
    if (!err || err.code !== "declined") {
      toast("Could not save the file" + (err && err.code ? " (" + err.code + ")" : ""));
    }
  }
}

/* ===== Wiring ===== */

export function initTracker(): void {
  if (initialized) return;
  initialized = true;

  const tags = $("#tkNTags") as HTMLElement | null;
  if (tags) tagBox(tags, newLabels, () => {});

  $("#topAdd")?.addEventListener("click", openModal);
  $("#topExport")?.addEventListener("click", openExport);

  $("#tkNSev")?.addEventListener("click", (e) => {
    const s = (e.target as HTMLElement).dataset.tkS;
    if (s) setSev(s as Sev);
  });

  $("#tkNPick")?.addEventListener("click", () => $("#tkNFile")?.click());
  $("#tkNFile")?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files || [])];
    input.value = "";
    void attachFiles(files, "new");
  });
  $("#tkNShots")?.addEventListener("click", (e) => {
    const rm = (e.target as HTMLElement).closest("[data-tk-rm]") as HTMLElement | null;
    if (rm) {
      const idx = Number(rm.dataset.tkRm);
      const id = newShots[idx];
      newShots.splice(idx, 1);
      if (id) void imgDel(id);
      drawNewShots();
    }
  });

  const drop = $("#tkNDrop");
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

  $("#tkMx")?.addEventListener("click", tryClose);
  $("#tkNCancel")?.addEventListener("click", tryClose);
  $("#tkNSave")?.addEventListener("click", () => void saveBug(false));
  $("#tkNAgain")?.addEventListener("click", () => void saveBug(true));
  $("#tkScrim")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "tkScrim") tryClose();
  });
  $("#tkCfKeep")?.addEventListener("click", () => {
    $("#tkCf")?.classList.remove("show");
    ($("#tkNTitle") as HTMLInputElement | null)?.focus();
  });
  $("#tkCfDiscard")?.addEventListener("click", () => {
    $("#tkCf")?.classList.remove("show");
    closeModal();
  });
  $("#tkCf")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "tkCf") $("#tkCf")?.classList.remove("show");
  });

  $("#tkList")?.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest(".tk-row") as HTMLElement | null;
    if (!row) return;
    const q = (e.target as HTMLElement).closest("[data-tk-qs]") as HTMLElement | null;
    if (q) {
      const bug = bugs.find((b) => b.id === row.dataset.tkId && !b.deleted);
      if (bug) {
        bug.status = q.dataset.tkQs as Stat;
        markDirty(bug);
        render();
      }
      return;
    }
    const id = row.dataset.tkId || null;
    sel = sel === id ? null : id;
    render();
  });
  $("#tkList")?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && target.classList.contains("tk-row")) {
      e.preventDefault();
      target.click();
    }
  });
  $("#tkFilters")?.addEventListener("click", (e) => {
    const f = (e.target as HTMLElement).dataset.tkF;
    if (f) {
      filter = f;
      render();
    }
  });
  $("#tkLbar")?.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-tk-l]") as HTMLElement | null;
    if (!b) return;
    const v = b.dataset.tkL;
    if (v === "*") clearLabelFilter();
    else toggleLabelFilter(v);
    sel = null;
    render();
  });
  $("#tkKpis")?.addEventListener("click", (e) => {
    const k = (e.target as HTMLElement).closest("[data-tk-kf]") as HTMLElement | null;
    if (k) {
      filter = k.dataset.tkKf || "All";
      render();
    }
  });

  const panel = $("#tkPanel");
  panel?.addEventListener("input", (e) => {
    const bug = bugs.find((b) => b.id === sel && !b.deleted);
    if (!bug) return;
    const field = (e.target as HTMLElement).dataset.tkK;
    if (!field) return;
    (bug as any)[field] = (e.target as HTMLInputElement | HTMLTextAreaElement).value;
    if (field === "title") {
      const h = document.querySelector("#tkPanel h3");
      if (h) h.textContent = bug.title;
      const row = document.querySelector(
        `.tk-row[data-tk-id="${CSS.escape(bug.id)}"] .tk-t`
      );
      if (row) row.textContent = bug.title;
    }
    markDirty(bug);
  });
  panel?.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.id === "tkPc") {
      sel = null;
      render();
      return;
    }
    if (t.closest("#tkPDel")) {
      if (sel) deleteBug(sel);
      return;
    }
    const bt = t.closest(".tk-seg button") as HTMLElement | null;
    if (bt) {
      const bug = bugs.find((b) => b.id === sel && !b.deleted);
      if (bug) {
        (bug as any)[bt.dataset.tkK!] = bt.dataset.tkV;
        markDirty(bug);
        render();
      }
      return;
    }
    const rmUrl = t.closest("[data-tk-rm-url]") as HTMLElement | null;
    if (rmUrl) {
      const bug = bugs.find((b) => b.id === sel && !b.deleted);
      if (bug) {
        const idx = Number(rmUrl.dataset.tkRmUrl);
        const url = bug.shots[idx];
        bug.shots.splice(idx, 1);
        if (url) {
          const cacheId = shotMap[url];
          if (cacheId) {
            void imgDel(cacheId);
            delete shotMap[url];
            saveShotMap();
          }
          void deleteTrackerImages([url]);
        }
        markDirty(bug);
        renderPanel();
      }
      return;
    }
    const rmPending = t.closest("[data-tk-rm-pending]") as HTMLElement | null;
    if (rmPending) {
      const bug = bugs.find((b) => b.id === sel && !b.deleted);
      if (bug) {
        const idx = Number(rmPending.dataset.tkRmPending);
        const id = bug.pendingShots[idx];
        bug.pendingShots.splice(idx, 1);
        if (id) void imgDel(id);
        markDirty(bug);
        renderPanel();
      }
      return;
    }
    const zoom = t.closest("img[data-tk-url]") as HTMLImageElement | null;
    if (zoom) {
      const lb = $("#lb");
      const img = $("#lbimg") as HTMLImageElement | null;
      if (lb && img) {
        img.src = zoom.src;
        lb.hidden = false;
      }
    }
  });
  panel?.addEventListener("dragover", (e) => {
    e.preventDefault();
  });
  panel?.addEventListener("drop", (e) => {
    e.preventDefault();
    const bug = bugs.find((b) => b.id === sel && !b.deleted);
    if (!bug) return;
    const files = [...(e as DragEvent).dataTransfer!.files];
    void attachFiles(files, bug);
  });

  $("#tkExScrim")?.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.id === "tkExScrim" || t.id === "tkExX") {
      closeExport();
      return;
    }
    const fmt = t.closest("[data-tk-fmt]") as HTMLElement | null;
    if (fmt) {
      void doExport(fmt.dataset.tkFmt!);
      return;
    }
    const btn = t.closest("button") as HTMLButtonElement | null;
    if (!btn) return;
    const d = btn.dataset;
    if (d.tkW) {
      ex.when = d.tkW;
    } else if (d.tkAll) {
      ex[d.tkAll as "sev" | "st" | "lb"] = new Set(
        optsOf(d.tkAll as "sev" | "st" | "lb")
      );
    } else if (d.tkNone) {
      ex[d.tkNone as "sev" | "st" | "lb"] = new Set();
    } else if (d.tkK) {
      const set = ex[d.tkK as "sev" | "st" | "lb"];
      const v = d.tkV || "";
      if (set.has(v)) set.delete(v);
      else set.add(v);
    }
    drawExport();
  });

  document.addEventListener("paste", (e) => {
    if ($("#pgTracker")?.hidden && !$("#tkScrim")?.classList.contains("show")) return;
    const p = pastedImages(e);
    if (!p.files.length) return;
    if ($("#tkScrim")?.classList.contains("show")) {
      e.preventDefault();
      void attachFiles(p.files, "new");
    } else if (sel) {
      const bug = bugs.find((b) => b.id === sel && !b.deleted);
      if (bug) {
        e.preventDefault();
        void attachFiles(p.files, bug);
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    const modalOpen = Boolean($("#tkScrim")?.classList.contains("show"));
    const exportOpen = Boolean($("#tkExScrim")?.classList.contains("show"));
    const cfOpen = Boolean($("#tkCf")?.classList.contains("show"));
    if ($("#pgTracker")?.hidden && !modalOpen && !exportOpen && !cfOpen) return;
    const target = e.target as HTMLElement;
    const tag = target.tagName || "";
    const typing =
      /INPUT|TEXTAREA|SELECT/.test(tag) || target.isContentEditable;
    if (
      !typing &&
      !anyModalOpen() &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key.toLowerCase() === "b"
    ) {
      e.preventDefault();
      openModal();
    }
    if (modalOpen && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
      (($(e.shiftKey ? "#tkNSave" : "#tkNAgain") as HTMLElement)).click();
    }
    if (e.key === "Escape") {
      if (cfOpen) {
        $("#tkCf")?.classList.remove("show");
        return;
      }
      if (modalOpen) {
        tryClose();
        return;
      }
      if (exportOpen) {
        closeExport();
        return;
      }
      if (sel && !anyModalOpen()) {
        sel = null;
        render();
      }
    }
  });

  // Enter in the title field = "Log & add another" (same as Ctrl/Cmd+Enter).
  $("#tkScrim")?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    if (t.tagName === "TEXTAREA" || t.tagName === "BUTTON" || t.closest(".tk-tags")) return;
    e.preventDefault();
    void saveBug(true);
  });

  // Close the panel when clicking empty space (not the panel, rows or controls).
  document.addEventListener("click", (e) => {
    if ($("#pgTracker")?.hidden) return;
    const app = $("#tkApp");
    if (!app || !app.classList.contains("open")) return;
    const t = e.target as HTMLElement;
    if (
      t.closest(
        ".tk-aside, .tk-row, button, input, select, textarea, label, a, .tk-scrim, .tb-pop, .tk-tags"
      )
    )
      return;
    sel = null;
    render();
  });

  // Retry pending uploads when the connection comes back.
  window.addEventListener("online", () => void flushTracker());

  render();
  void flushDirty();
}

/** Re-render when the tracker page becomes visible. */
export function renderTracker(): void {
  render();
  void flushDirty();
}

async function flushDirty(): Promise<void> {
  for (const b of bugs.filter(
    (x) => x.pendingShots.length || x.dirty || (!x.deleted && x.seq == null)
  )) {
    if (b.pendingShots.length) await uploadPending(b);
    if (!b.deleted && b.seq == null) {
      const seq = await nextTrackerSeq();
      if (seq != null) {
        b.seq = seq;
        b.dirty = true;
        saveLocal();
      }
    }
    if (b.dirty && syncTracker(b)) b.dirty = false;
  }
  saveLocal();
  render();
}
