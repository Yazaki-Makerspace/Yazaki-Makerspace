// Data storage and inventory math.
// All shared data is one JSON file. It lives in a GitHub repo (shared by every computer)
// or, before that is set up, in this browser only.

const LOCAL_DATA = "msinv.data";
const LOCAL_CONFIG = "msinv.config";

export const DEFAULT_SETTINGS = { leadDays: 7, coverDays: 60, historyDays: 90 };

export function emptyState() {
  return { schema: 1, items: {}, barcodes: {}, stock: {}, onOrder: {}, events: [], labelJobs: [], people: [], settings: { ...DEFAULT_SETTINGS } };
}

export function seedState(catalog) {
  const s = emptyState();
  for (const it of catalog.items) { s.items[it.pn] = { ...it, created: new Date().toISOString() }; s.stock[it.pn] = 0; }
  for (const [code, b] of Object.entries(catalog.barcodes || {})) s.barcodes[code] = b;
  return s;
}

function normalize(s) {
  const base = emptyState();
  const out = { ...base, ...s };
  out.settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
  for (const k of ["items", "barcodes", "stock", "onOrder"]) out[k] = out[k] || {};
  for (const k of ["events", "labelJobs", "people"]) out[k] = out[k] || [];
  return out;
}

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ---------- config (per browser) ----------
export function loadConfig() {
  try { return JSON.parse(localStorage.getItem(LOCAL_CONFIG)) || {}; } catch { return {}; }
}
export function saveConfig(c) { localStorage.setItem(LOCAL_CONFIG, JSON.stringify(c)); }

// ---------- adapters ----------
class LocalAdapter {
  constructor() { this.kind = "local"; this.canWrite = true; }
  label() { return "This browser only"; }
  async read() {
    const raw = localStorage.getItem(LOCAL_DATA);
    return { data: raw ? JSON.parse(raw) : null, version: null };
  }
  async write(data) { localStorage.setItem(LOCAL_DATA, JSON.stringify(data)); return { version: null }; }
}

const b64encode = (str) => { const bytes = new TextEncoder().encode(str); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), c => c.charCodeAt(0)));

export class ConflictError extends Error {}

class GitHubAdapter {
  constructor({ owner, repo, branch = "main", path = "inventory.json", token = "" }) {
    Object.assign(this, { owner, repo, branch, path, token, kind: "github" });
    this.canWrite = !!token;
  }
  label() { return `GitHub: ${this.owner}/${this.repo}`; }
  api(p) { return `https://api.github.com/repos/${this.owner}/${this.repo}/${p}`; }
  headers() {
    const h = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }
  async read() {
    if (!this.token) {
      // No key: read the public file without using the API, which allows only 60 reads an hour per network.
      const url = `https://raw.githubusercontent.com/${this.owner}/${this.repo}/${this.branch}/${this.path}?t=${Date.now()}`;
      const r = await fetch(url, { cache: "no-store" });
      if (r.status === 404) return { data: null, version: null };
      if (!r.ok) throw new Error(`Could not read the data file (${r.status}). If the data repo is private, add the access key in Settings.`);
      return { data: await r.json(), version: null };
    }
    const r = await fetch(this.api(`contents/${encodeURIComponent(this.path)}?ref=${encodeURIComponent(this.branch)}&t=${Date.now()}`), { headers: this.headers(), cache: "no-store" });
    if (r.status === 404) return { data: null, version: null };
    if (r.status === 401) throw new Error("GitHub did not accept the access key. It may have expired. Make a new key and paste it in Settings.");
    if (!r.ok) throw new Error(`GitHub error ${r.status} when reading the data file.`);
    const j = await r.json();
    let text;
    if (j.content && j.encoding === "base64") text = b64decode(j.content);
    else { // files over 1 MB come without content
      const raw = await fetch(j.git_url, { headers: { ...this.headers(), Accept: "application/vnd.github.raw+json" } });
      text = await raw.text();
    }
    return { data: JSON.parse(text), version: j.sha };
  }
  async write(data, version, message) {
    if (!this.token) throw new Error("This computer has no access key, so it can only view. Add the key in Settings.");
    const body = { message: message || "Update inventory", content: b64encode(JSON.stringify(data, null, 1)), branch: this.branch };
    if (version) body.sha = version;
    const r = await fetch(this.api(`contents/${encodeURIComponent(this.path)}`), { method: "PUT", headers: { ...this.headers(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 409 || r.status === 422) throw new ConflictError("Someone else saved at the same time.");
    if (r.status === 401 || r.status === 403) throw new Error("GitHub did not accept the access key for saving. Make sure the key has Contents: Read and write on the data repo.");
    if (r.status === 404) throw new Error("GitHub could not find the data repo. Check the owner and repo names in Settings, and that the key can reach that repo.");
    if (!r.ok) throw new Error(`GitHub error ${r.status} when saving.`);
    const j = await r.json();
    return { version: j.content.sha };
  }
}

export function makeAdapter(config) {
  if (config.mode === "github" && config.owner && config.repo) return new GitHubAdapter(config);
  return new LocalAdapter();
}

// ---------- store ----------
// Every change is an operation (a function that changes the state). Operations wait in a queue
// and save in one write. If another computer saved first, the store reads the new file and
// runs the waiting operations again on top of it, so nobody's scans are lost.
export class Store {
  constructor(adapter, catalogUrl) {
    this.adapter = adapter; this.catalogUrl = catalogUrl;
    this.state = emptyState(); this.version = null;
    this.pending = []; this.saving = false; this.listeners = new Set();
    this.status = "idle"; this.error = null; this.lastSync = null;
  }
  on(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(this); }
  setStatus(s, err = null) { this.status = s; this.error = err; this.emit(); }

  async load() {
    this.setStatus("busy");
    try {
      const { data, version } = await this.adapter.read();
      if (data) { this.state = normalize(data); this.version = version; }
      else {
        const catalog = await (await fetch(this.catalogUrl)).json();
        this.state = seedState(catalog); this.version = null;
        if (this.adapter.canWrite) { const r = await this.adapter.write(this.state, null, "Start inventory from the parts list"); this.version = r.version; }
      }
      // re-apply anything still waiting
      for (const p of this.pending) p.op(this.state);
      this.lastSync = new Date();
      this.setStatus(this.pending.length ? "busy" : "ok");
    } catch (e) { this.setStatus("err", e.message); throw e; }
  }

  // Run an operation now (the screen updates at once) and queue it for saving.
  apply(op, message) {
    op(this.state);
    this.pending.push({ op, message });
    this.emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 600);
  }

  async flush() {
    if (this.saving || !this.pending.length) return;
    if (!this.adapter.canWrite) { this.setStatus("err", "This computer can only view. Add the access key in Settings to save changes."); return; }
    this.saving = true; this.setStatus("busy");
    const batch = this.pending.slice();
    const message = batch.length === 1 ? batch[0].message : `${batch.length} inventory changes`;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const r = await this.adapter.write(this.state, this.version, message);
          this.version = r.version; break;
        } catch (e) {
          if (!(e instanceof ConflictError) || attempt === 4) throw e;
          const { data, version } = await this.adapter.read();
          this.state = normalize(data || emptyState()); this.version = version;
          for (const p of this.pending) p.op(this.state);
          await new Promise(r => setTimeout(r, 300 + Math.random() * 700));
        }
      }
      this.pending.splice(0, batch.length);
      this.lastSync = new Date();
      this.saving = false;
      this.setStatus(this.pending.length ? "busy" : "ok");
      if (this.pending.length) this.flush();
    } catch (e) {
      this.saving = false; this.setStatus("err", e.message);
    }
  }

  // Pick up changes from other computers, unless this one has unsaved changes.
  async refresh() {
    if (this.pending.length || this.saving) return;
    try {
      const { data, version } = await this.adapter.read();
      if (data && (version === null || version !== this.version)) { this.state = normalize(data); this.version = version; }
      this.lastSync = new Date(); this.setStatus("ok");
    } catch (e) { this.setStatus("err", e.message); }
  }
}

// ---------- operations ----------
export function addEvent(s, ev) { s.events.push({ id: uid(), t: new Date().toISOString(), ...ev }); }
export function changeStock(s, pn, delta) { s.stock[pn] = Math.max(0, (s.stock[pn] || 0) + delta); }

// ---------- inventory math ----------
const DAY = 86400000;

// Pieces used per day, from "use" records over the history window.
export function usageRates(s) {
  const now = Date.now();
  const win = s.settings.historyDays * DAY;
  const first = s.events.length ? Date.parse(s.events[0].t) : now;
  // Do not divide by less than 30 days, so one busy week does not look like a trend.
  const days = Math.max(30, Math.min(s.settings.historyDays, (now - first) / DAY));
  const used = {};
  for (const e of s.events) {
    if (e.type !== "use" || now - Date.parse(e.t) > win) continue;
    used[e.pn] = (used[e.pn] || 0) + e.qty;
  }
  const rates = {};
  for (const pn of Object.keys(s.items)) rates[pn] = (used[pn] || 0) / days;
  return rates;
}

// Stock level, low-stock point and order suggestion for one item.
export function itemInfo(s, pn, rates) {
  const it = s.items[pn];
  const stock = s.stock[pn] || 0;
  const onOrder = s.onOrder[pn] || 0;
  const rate = rates[pn] || 0;
  const perBox = Math.max(1, it.perBox || 1);
  // Reorder when stock covers less than the delivery time plus half again for safety, and never below the set minimum.
  const reorderAt = Math.max(it.min ?? 1, Math.ceil(rate * s.settings.leadDays * 1.5));
  const target = reorderAt + Math.max(1, Math.ceil(rate * s.settings.coverDays));
  // "low" puts the item on the order list. Stock already on order counts toward the level.
  const low = !it.retired && stock + onOrder <= reorderAt;
  const boxes = low ? Math.max(1, Math.ceil((target - stock - onOrder) / perBox)) : 0;
  const daysLeft = rate > 0 ? stock / rate : null;
  let status = "ok", word = "IN STOCK";
  if (it.retired) { status = "none"; word = "NOT TRACKED"; }
  else if (onOrder > 0 && stock <= reorderAt) { status = "ordered"; word = "ON ORDER"; }
  else if (stock === 0) { status = "out"; word = "OUT"; }
  else if (stock <= reorderAt) { status = "low"; word = "LOW"; }
  return { it, stock, onOrder, rate, reorderAt, target, low, boxes, daysLeft, status, word, perBox };
}

// Scan text to an item.
export function resolveScan(s, raw) {
  const code = String(raw).trim();
  if (!code) return { kind: "empty" };
  if (/^(https?:\/\/|www\.)|:\/\//i.test(code) || code.length > 48) return { kind: "qr", code };
  if (s.barcodes[code]) { const b = s.barcodes[code]; if (s.items[b.pn]) return { kind: "item", pn: b.pn, perBox: b.perBox || s.items[b.pn].perBox || 1, code }; }
  const up = code.toUpperCase();
  if (s.items[up]) return { kind: "item", pn: up, perBox: 1, code, typed: true };
  const byPn = Object.keys(s.items).find(pn => pn.toUpperCase() === up);
  if (byPn) return { kind: "item", pn: byPn, perBox: 1, code, typed: true };
  return { kind: "unknown", code };
}
