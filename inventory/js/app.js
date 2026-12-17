import { Store, makeAdapter, loadConfig, saveConfig, addEvent, changeStock, usageRates, itemInfo, resolveScan, uid, emptyState } from "./store.js";
import { code128Svg } from "./code128.js";

// ---------- setup ----------
const BASE = new URL("..", import.meta.url);          // the inventory/ folder
const CATALOG_URL = new URL("data/catalog.json", BASE).href;
const PRINTERS = ["X1E", "P1S", "A1 Mini", "H2C"];
const CATEGORIES = ["Bambu spare parts", "Filament", "Build plates", "Supplies"];
const SCAN_PAGES = ["receive", "use", "count"];

let config = loadConfig();
let store = new Store(makeAdapter(config), CATALOG_URL);
let page = localStorage.getItem("msinv.page") || "receive";
let me = localStorage.getItem("msinv.user") || "";
const ui = { search: "", category: "", printer: "", status: "", labelStart: 1, selectedJobs: null, histSearch: "" };

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => n == null || n === "" ? "" : `$${Number(n).toFixed(2)}`;
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const S = () => store.state;
const photoUrl = (it) => !it.photo ? "" : /^https?:|^data:/.test(it.photo) ? it.photo : new URL(it.photo, BASE).href;
const sortedItems = () => Object.values(S().items).sort((a, b) => a.name.localeCompare(b.name) || a.pn.localeCompare(b.pn));
const loadSession = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } };
const saveSession = (k, v) => localStorage.setItem(k, JSON.stringify(v));

function toast(msg, err = false) {
  const t = document.createElement("div");
  t.className = "toast" + (err ? " err" : ""); t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), err ? 6000 : 3000);
}
function beep(ok) {
  try {
    const ctx = beep.ctx || (beep.ctx = new AudioContext());
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = ok ? 1200 : 220; o.type = ok ? "sine" : "square"; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.08 : 0.35));
  } catch { /* sound is optional */ }
}

// ---------- header ----------
function renderHeader() {
  $$("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.page === page));
  const rates = usageRates(S());
  const low = Object.keys(S().items).filter(pn => itemInfo(S(), pn, rates).low).length;
  const ob = $("#order-badge"); ob.textContent = low; ob.classList.toggle("hidden", !low);
  const pendingLabels = S().labelJobs.filter(j => !j.printed).reduce((n, j) => n + j.labels.length, 0);
  const lb = $("#label-badge"); lb.textContent = pendingLabels; lb.classList.toggle("hidden", !pendingLabels);

  const who = $("#who");
  const people = [...new Set([...S().people, ...(me ? [me] : [])])].sort();
  who.innerHTML = `<option value="">Pick your name</option>` + people.map(p => `<option ${p === me ? "selected" : ""}>${esc(p)}</option>`).join("") + `<option value="__add">Add a name…</option>`;
}

function renderSync() {
  const dot = $("#sync-dot"), text = $("#sync-text");
  dot.className = "sync-dot " + ({ ok: "ok", busy: "busy", err: "err" }[store.status] || "");
  if (store.status === "busy") text.textContent = "Saving";
  else if (store.status === "err") text.textContent = "Not saved";
  else if (!store.adapter.canWrite) text.textContent = "View only";
  else if (store.adapter.kind === "local") text.textContent = "This browser only";
  else text.textContent = store.lastSync ? `Saved ${store.lastSync.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Ready";
  $("#sync").title = store.error || store.adapter.label();
}

$("#tabs").addEventListener("click", e => {
  const b = e.target.closest("button[data-page]"); if (!b) return;
  page = b.dataset.page; ui.msg = null; localStorage.setItem("msinv.page", page); render();
});
$("#who").addEventListener("change", async e => {
  if (e.target.value === "__add") {
    const name = await promptText("ADD A NAME", "Type the name as people know it. Everyone sees this list.");
    if (name) { store.apply(s => { if (!s.people.includes(name)) s.people.push(name); }, `Add ${name}`); me = name; }
  } else me = e.target.value;
  localStorage.setItem("msinv.user", me); render();
});

// ---------- scanning ----------
// The Tera scanner types the barcode and then presses Enter, like a keyboard.
// On the scan pages, any typing outside another field goes to the scan box.
document.addEventListener("keydown", e => {
  if ($("#dlg").open || !SCAN_PAGES.includes(page)) return;
  const box = $("#scan-input"); if (!box) return;
  const t = e.target;
  if (t !== box && t.matches("input, select, textarea")) return;
  if (t !== box && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) box.focus();
});

function scanZone(title, hint) {
  return `<div class="scan" id="scan-zone">
      <div><div class="eyebrow">Scanner</div><h2 style="margin:0">${esc(title)}</h2><div class="muted small">${esc(hint)}</div></div>
      <input id="scan-input" type="text" autocomplete="off" spellcheck="false" placeholder="Scan, or type a part number and press Enter" aria-label="Scan box">
    </div><div class="scan-msg ${ui.msg ? (ui.msg.ok ? "ok" : "err") : ""}" id="scan-msg">${esc(ui.msg?.text || "")}</div>`;
}
function wireScan(handler) {
  const box = $("#scan-input"); if (!box) return;
  const zone = $("#scan-zone");
  box.addEventListener("focus", () => zone.classList.add("listening"));
  box.addEventListener("blur", () => zone.classList.remove("listening"));
  box.addEventListener("keydown", e => {
    if (e.key !== "Enter" && e.key !== "Tab") return;
    e.preventDefault();
    const code = box.value; box.value = "";
    if (!code.trim()) return;
    if (!me) { scanMsg("Pick your name at the top first.", false); return; }
    const r = resolveScan(S(), code);
    if (r.kind === "qr") { scanMsg("That is the QR code for the install guide. Scan the barcode with the numbers under it.", false); return; }
    if (r.kind === "unknown") { beep(false); newBarcodeDialog(r.code).then(res => { if (res) { handler(res); } box.focus(); }); return; }
    handler(r);
  });
  if (!$("#dlg").open) box.focus();
}
function scanMsg(text, ok = true) {
  ui.msg = { text, ok }; beep(ok);
  const m = $("#scan-msg"); if (!m) return;
  m.textContent = text; m.className = "scan-msg " + (ok ? "ok" : "err");
}
const needName = () => me ? "" : `<div class="banner err">Pick your name at the top before you scan. Every change records who made it.</div>`;
const thumb = (it) => it.photo ? `<img class="thumb" src="${esc(photoUrl(it))}" alt="" loading="lazy">` : `<span class="thumb"></span>`;

// ---------- RECEIVE ----------
function renderReceive(main) {
  const sess = loadSession("msinv.receive", { lines: [] });
  const total = sess.lines.reduce((n, l) => n + l.boxes, 0);
  main.innerHTML = `
    <h2>Receive a shipment</h2>
    <p class="lead">Scan each box as you unpack it. When the shipment is done, press Done. The stock goes up and the label sheet is made, one label for each box.</p>
    ${needName()}
    ${scanZone("Scan each box", "One scan for each box. Scan a box again if there are two.")}
    <div class="card">
      <div class="row"><h3 class="grow" style="margin:0">This shipment · ${total} box${total === 1 ? "" : "es"}</h3>
        <button class="btn danger small" id="rc-clear" ${total ? "" : "disabled"}>Clear</button>
        <button class="btn primary" id="rc-done" ${total ? "" : "disabled"}>Done: add to stock and make labels</button></div>
      ${sess.lines.length ? `<table><thead><tr><th></th><th>Part</th><th class="num">Boxes</th><th class="num">Pieces per box</th><th class="num">Pieces</th><th></th></tr></thead><tbody>
        ${sess.lines.map((l, i) => { const it = S().items[l.pn] || { name: l.pn, pn: l.pn };
          return `<tr><td>${thumb(it)}</td><td><b>${esc(it.name)}</b><div class="pn">${esc(it.pn)}</div></td>
          <td class="num"><input type="number" min="0" value="${l.boxes}" data-i="${i}" data-f="boxes"></td>
          <td class="num"><input type="number" min="1" value="${l.perBox}" data-i="${i}" data-f="perBox"></td>
          <td class="num">${l.boxes * l.perBox}</td><td><button class="linkbtn" data-del="${i}">Remove</button></td></tr>`; }).join("")}
      </tbody></table>` : `<p class="muted">Nothing scanned yet.</p>`}
    </div>`;
  wireScan(r => {
    const it = S().items[r.pn];
    const line = sess.lines.find(l => l.pn === r.pn);
    if (line) line.boxes++; else sess.lines.unshift({ pn: r.pn, boxes: 1, perBox: r.perBox });
    saveSession("msinv.receive", sess); renderReceive(main);
    scanMsg(`Added 1 box of ${it.name} (${it.pn}).`);
  });
  $$("input[data-i]", main).forEach(inp => inp.addEventListener("change", () => {
    const l = sess.lines[inp.dataset.i]; l[inp.dataset.f] = Math.max(inp.dataset.f === "perBox" ? 1 : 0, parseInt(inp.value) || 0);
    sess.lines = sess.lines.filter(x => x.boxes > 0); saveSession("msinv.receive", sess); renderReceive(main);
  }));
  $$("[data-del]", main).forEach(b => b.addEventListener("click", () => { sess.lines.splice(+b.dataset.del, 1); saveSession("msinv.receive", sess); renderReceive(main); }));
  $("#rc-clear", main).addEventListener("click", async () => { if (await confirmDlg("CLEAR THIS SHIPMENT?", "The scans on this screen are removed. Stock does not change.")) { saveSession("msinv.receive", { lines: [] }); renderReceive(main); } });
  $("#rc-done", main).addEventListener("click", () => {
    const lines = sess.lines.slice(), who = me, jobId = uid();
    const labels = lines.flatMap(l => Array(l.boxes).fill(l.pn));
    store.apply(s => {
      for (const l of lines) {
        const pieces = l.boxes * l.perBox;
        changeStock(s, l.pn, pieces);
        if (s.onOrder[l.pn]) s.onOrder[l.pn] = Math.max(0, s.onOrder[l.pn] - pieces);
        addEvent(s, { type: "receive", pn: l.pn, qty: pieces, boxes: l.boxes, user: who, job: jobId });
      }
      s.labelJobs.push({ id: jobId, t: new Date().toISOString(), user: who, labels, printed: false, note: "Shipment" });
    }, `Receive ${labels.length} boxes (${who})`);
    saveSession("msinv.receive", { lines: [] });
    toast(`${labels.length} box${labels.length === 1 ? "" : "es"} added to stock. The labels are ready.`);
    ui.selectedJobs = [jobId]; ui.labelStart = 1;
    page = "labels"; localStorage.setItem("msinv.page", page); render();
  });
}

// ---------- USE ----------
function takeOne(pn, qty = 1) {
  const it = S().items[pn], who = me;
  if (!who) { toast("Pick your name at the top first.", true); return; }
  const before = S().stock[pn] || 0;
  store.apply(s => { changeStock(s, pn, -qty); addEvent(s, { type: "use", pn, qty, user: who }); }, `Use ${qty} ${pn} (${who})`);
  const left = S().stock[pn] || 0;
  const warn = before < qty ? " The app showed none in stock, so do a count of this part soon." : "";
  scanMsg(`Took ${qty} × ${it.name} (${pn}). ${left} left.${warn}`, !warn);
}
function renderUse(main) {
  const q = ui.search.toLowerCase();
  const items = sortedItems().filter(it => !it.retired && (!q || `${it.name} ${it.pn} ${(it.printers || []).join(" ")}`.toLowerCase().includes(q)));
  const recent = S().events.filter(e => e.type === "use").slice(-12).reverse();
  main.innerHTML = `
    <h2>Use a part</h2>
    <p class="lead">Scan the box when you take a part out, or find the part below and press Take 1. Each scan takes one piece.</p>
    ${needName()}
    ${scanZone("Scan the box", "Scan once for each piece you take.")}
    <div class="row" style="align-items:flex-start;gap:24px">
      <div class="card grow" style="min-width:320px">
        <div class="row"><h3 class="grow" style="margin:0">Find a part</h3><input type="search" id="use-q" placeholder="Name, part number or printer" value="${esc(ui.search)}"></div>
        <table><thead><tr><th></th><th>Part</th><th class="num">In stock</th><th></th></tr></thead><tbody>
        ${items.map(it => `<tr><td>${thumb(it)}</td><td><b>${esc(it.name)}</b><div class="pn">${esc(it.pn)} · ${esc((it.printers || []).join(", "))}</div></td>
          <td class="num">${S().stock[it.pn] || 0}</td><td class="num"><button class="btn small" data-take="${esc(it.pn)}" ${me ? "" : "disabled"}>Take 1</button></td></tr>`).join("")}
        </tbody></table>
      </div>
      <div class="card" style="width:360px">
        <h3 style="margin-top:0">Recently taken</h3>
        ${recent.length ? recent.map(e => `<div class="row small" style="padding:6px 0;border-bottom:1px solid var(--ink-200)">
          <div class="grow"><b>${esc(S().items[e.pn]?.name || e.pn)}</b> × ${e.qty}<div class="muted">${esc(e.user)} · ${when(e.t)}</div></div>
          ${e.user === me ? `<button class="linkbtn" data-undo="${e.id}">Undo</button>` : ""}</div>`).join("") : `<p class="muted">Nothing yet.</p>`}
      </div>
    </div>`;
  wireScan(r => { takeOne(r.pn); renderUse(main); });
  const qbox = $("#use-q", main);
  qbox.addEventListener("input", () => { ui.search = qbox.value; renderUse(main); const n = $("#use-q"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
  $$("[data-take]", main).forEach(b => b.addEventListener("click", () => { takeOne(b.dataset.take); renderUse(main); }));
  $$("[data-undo]", main).forEach(b => b.addEventListener("click", () => {
    const id = b.dataset.undo;
    store.apply(s => { const i = s.events.findIndex(e => e.id === id); if (i < 0) return; const e = s.events[i]; changeStock(s, e.pn, e.qty); s.events.splice(i, 1); }, "Undo a use");
    toast("Undone."); renderUse(main);
  }));
}

// ---------- COUNT ----------
function renderCount(main) {
  const sess = loadSession("msinv.count", { counts: {} });
  const items = filteredItems().filter(it => !it.retired);
  const done = Object.keys(sess.counts).length;
  main.innerHTML = `
    <h2>Count the shelves</h2>
    <p class="lead">Scan every box on the shelf, or type the number of pieces. Leave a row empty to skip that part. Type 0 if the shelf has none. When you finish, press Apply count. The app then uses your numbers as the stock.</p>
    ${needName()}
    ${scanZone("Scan every box", "Each scan adds the pieces in one box.")}
    <div class="card">
      <div class="row">${filters(false)}<div class="grow"></div>
        <button class="btn danger small" id="ct-clear" ${done ? "" : "disabled"}>Clear</button>
        <button class="btn primary" id="ct-apply" ${done && me ? "" : "disabled"}>Apply count (${done} part${done === 1 ? "" : "s"})</button></div>
      <table><thead><tr><th></th><th>Part</th><th class="num">App shows</th><th class="num">You counted</th><th class="num">Difference</th></tr></thead><tbody>
      ${items.map(it => { const exp = S().stock[it.pn] || 0, c = sess.counts[it.pn]; const d = c == null ? "" : c - exp;
        return `<tr><td>${thumb(it)}</td><td><b>${esc(it.name)}</b><div class="pn">${esc(it.pn)}</div></td><td class="num">${exp}</td>
        <td class="num"><input type="number" min="0" data-pn="${esc(it.pn)}" value="${c ?? ""}"></td>
        <td class="num" style="font-weight:700;color:${d === "" || d === 0 ? "inherit" : "var(--clay)"}">${d === "" ? "" : d > 0 ? "+" + d : d}</td></tr>`; }).join("")}
      </tbody></table></div>`;
  wireFilters(main, () => renderCount(main));
  wireScan(r => {
    sess.counts[r.pn] = (sess.counts[r.pn] || 0) + r.perBox; saveSession("msinv.count", sess);
    renderCount(main); scanMsg(`Counted ${r.perBox} × ${S().items[r.pn].name}. Total ${sess.counts[r.pn]}.`);
  });
  $$("input[data-pn]", main).forEach(inp => inp.addEventListener("change", () => {
    if (inp.value === "") delete sess.counts[inp.dataset.pn]; else sess.counts[inp.dataset.pn] = Math.max(0, parseInt(inp.value) || 0);
    saveSession("msinv.count", sess); renderCount(main);
  }));
  $("#ct-clear", main).addEventListener("click", async () => { if (await confirmDlg("CLEAR THIS COUNT?", "The numbers on this screen are removed. Stock does not change.")) { saveSession("msinv.count", { counts: {} }); renderCount(main); } });
  $("#ct-apply", main).addEventListener("click", async () => {
    const counts = { ...sess.counts }, who = me;
    const changed = Object.entries(counts).filter(([pn, c]) => c !== (S().stock[pn] || 0)).length;
    if (!await confirmDlg("APPLY THIS COUNT?", `${Object.keys(counts).length} parts were counted. ${changed} of them are different from the app. The app will use your numbers.`)) return;
    store.apply(s => { for (const [pn, c] of Object.entries(counts)) { const was = s.stock[pn] || 0; s.stock[pn] = c; addEvent(s, { type: "count", pn, qty: c, delta: c - was, user: who }); } }, `Shelf count (${who})`);
    saveSession("msinv.count", { counts: {} }); toast("Count applied."); renderCount(main);
  });
}

// ---------- shared filters ----------
function filteredItems() {
  const q = ui.search.toLowerCase(), rates = usageRates(S());
  return sortedItems().filter(it =>
    (!q || `${it.name} ${it.pn}`.toLowerCase().includes(q)) &&
    (!ui.category || it.category === ui.category) &&
    (!ui.printer || (it.printers || []).includes(ui.printer)) &&
    (!ui.status || itemInfo(S(), it.pn, rates).status === ui.status));
}
function filters(withStatus) {
  const cats = [...new Set(Object.values(S().items).map(i => i.category).filter(Boolean))].sort();
  const printers = [...new Set(Object.values(S().items).flatMap(i => i.printers || []))].sort();
  return `<input type="search" id="f-q" placeholder="Search" value="${esc(ui.search)}">
    <select id="f-cat"><option value="">All categories</option>${cats.map(c => `<option ${c === ui.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
    <select id="f-pr"><option value="">All printers</option>${printers.map(c => `<option ${c === ui.printer ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
    ${withStatus ? `<select id="f-st"><option value="">Any status</option>${[["out", "Out"], ["low", "Low"], ["ordered", "On order"], ["ok", "In stock"], ["none", "Not tracked"]].map(([v, l]) => `<option value="${v}" ${v === ui.status ? "selected" : ""}>${l}</option>`).join("")}</select>` : ""}`;
}
function wireFilters(root, rerender) {
  const q = $("#f-q", root);
  q.addEventListener("input", () => { ui.search = q.value; rerender(); const n = $("#f-q"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
  $("#f-cat", root).addEventListener("change", e => { ui.category = e.target.value; rerender(); });
  $("#f-pr", root).addEventListener("change", e => { ui.printer = e.target.value; rerender(); });
  $("#f-st", root)?.addEventListener("change", e => { ui.status = e.target.value; rerender(); });
}

// ---------- STOCK ----------
function renderStock(main) {
  const rates = usageRates(S());
  const all = Object.keys(S().items).map(pn => itemInfo(S(), pn, rates)).filter(i => !i.it.retired);
  const items = filteredItems();
  main.innerHTML = `
    <h2>Stock</h2>
    <p class="lead">Click a part to change its minimum, price, barcodes or photo, or to correct its stock.</p>
    <div class="stats">
      <div class="stat"><b>${all.length}</b><span>Parts tracked</span></div>
      <div class="stat"><b>${all.reduce((n, i) => n + i.stock, 0)}</b><span>Pieces on the shelf</span></div>
      <div class="stat"><b>${all.filter(i => i.status === "low").length}</b><span>Low</span></div>
      <div class="stat"><b>${all.filter(i => i.status === "out").length}</b><span>Out</span></div>
      <div class="stat"><b>${all.filter(i => i.onOrder > 0).length}</b><span>On order</span></div>
    </div>
    <div class="card">
      <div class="row">${filters(true)}<div class="grow"></div><button class="btn primary" id="add-item">Add an item</button></div>
      <table><thead><tr><th></th><th>Part</th><th>Printers</th><th class="num">In stock</th><th class="num">Minimum</th><th class="num">Used per month</th><th>Status</th></tr></thead><tbody>
      ${items.map(it => { const i = itemInfo(S(), it.pn, rates);
        return `<tr class="click" data-pn="${esc(it.pn)}"><td>${thumb(it)}</td><td><b>${esc(it.name)}</b><div class="pn">${esc(it.pn)}${it.category && it.category !== "Bambu spare parts" ? " · " + esc(it.category) : ""}</div></td>
        <td class="small">${esc((it.printers || []).join(", "))}</td><td class="num"><b>${i.stock}</b>${i.onOrder ? `<div class="small muted">+${i.onOrder} on order</div>` : ""}</td>
        <td class="num">${i.reorderAt}${i.reorderAt > (it.min ?? 1) ? `<div class="small muted">set ${it.min ?? 1}</div>` : ""}</td>
        <td class="num">${i.rate ? (i.rate * 30).toFixed(1) : "–"}</td><td><span class="status ${i.status}">${i.word}</span></td></tr>`; }).join("")}
      </tbody></table>
      ${items.length ? "" : `<p class="muted">No parts match.</p>`}
    </div>`;
  wireFilters(main, () => renderStock(main));
  $$("tr[data-pn]", main).forEach(tr => tr.addEventListener("click", () => itemDialog(tr.dataset.pn).then(() => render())));
  $("#add-item", main).addEventListener("click", () => itemDialog(null).then(() => render()));
}

// ---------- ORDER ----------
function renderOrder(main) {
  const rates = usageRates(S());
  const low = sortedItems().map(it => itemInfo(S(), it.pn, rates)).filter(i => i.low);
  const sel = loadSession("msinv.orderSel", {});
  const qty = (i) => sel[i.it.pn]?.boxes ?? i.boxes;
  const on = (i) => sel[i.it.pn]?.on ?? true;
  const chosen = low.filter(on);
  const total = chosen.reduce((n, i) => n + (i.it.price || 0) * qty(i), 0);
  const ordered = sortedItems().filter(it => (S().onOrder[it.pn] || 0) > 0);
  main.innerHTML = `
    <h2>Order list</h2>
    <p class="lead">A part comes onto this list when its stock gets to its minimum. The minimum goes up by itself for parts that get used fast, so stock lasts through a ${S().settings.leadDays}-day delivery. Export the list when you are ready to order. Then press Mark as ordered, so the parts do not show again until they arrive.</p>
    ${S().events.some(e => e.type === "count") ? "" : `<div class="banner">No shelf count has been done yet, so the app thinks every part is at 0. Do a full count on the Count page first. Then this list shows only what is really low.</div>`}
    <div class="card">
      <div class="row"><h3 class="grow" style="margin:0">${low.length} part${low.length === 1 ? "" : "s"} to order · ${money(total)}${chosen.some(i => !i.it.price) ? " + parts with no price" : ""}</h3>
        <button class="btn" id="o-export" ${chosen.length ? "" : "disabled"}>Export for Excel</button>
        <button class="btn primary" id="o-mark" ${chosen.length && me ? "" : "disabled"}>Mark as ordered</button></div>
      ${low.length ? `<table><thead><tr><th></th><th></th><th>Part</th><th class="num">In stock</th><th class="num">Minimum</th><th class="num">Boxes to order</th><th class="num">Price per box</th><th class="num">Total</th><th></th></tr></thead><tbody>
      ${low.map(i => `<tr><td><input type="checkbox" data-on="${esc(i.it.pn)}" ${on(i) ? "checked" : ""} aria-label="Include"></td><td>${thumb(i.it)}</td>
        <td><b>${esc(i.it.name)}</b><div class="pn">${esc(i.it.pn)} · ${esc((i.it.printers || []).join(", "))}${i.perBox > 1 ? ` · ${i.perBox} per box` : ""}</div></td>
        <td class="num">${i.stock}${i.onOrder ? `<div class="small muted">+${i.onOrder} on order</div>` : ""}</td><td class="num">${i.reorderAt}</td>
        <td class="num"><input type="number" min="1" data-q="${esc(i.it.pn)}" value="${qty(i)}"></td>
        <td class="num">${i.it.price ? money(i.it.price) : `<button class="linkbtn" data-price="${esc(i.it.pn)}">Add price</button>`}</td>
        <td class="num">${i.it.price ? money(i.it.price * qty(i)) : ""}</td>
        <td>${i.it.url ? `<a href="${esc(i.it.url)}" target="_blank" rel="noopener" class="small">Store →</a>` : ""}</td></tr>`).join("")}
      </tbody></table>` : `<p class="muted">Nothing is low. Good work.</p>`}
    </div>
    ${ordered.length ? `<div class="card"><h3 style="margin-top:0">On order</h3><p class="muted small">Receiving a shipment takes the parts off this list. If an order is cancelled, press Clear.</p>
      <table><thead><tr><th>Part</th><th class="num">Pieces on order</th><th></th></tr></thead><tbody>
      ${ordered.map(it => `<tr><td><b>${esc(it.name)}</b> <span class="pn">${esc(it.pn)}</span></td><td class="num">${S().onOrder[it.pn]}</td><td class="num"><button class="linkbtn" data-clear="${esc(it.pn)}">Clear</button></td></tr>`).join("")}
      </tbody></table></div>` : ""}`;
  const keep = () => { saveSession("msinv.orderSel", sel); renderOrder(main); };
  $$("[data-on]", main).forEach(c => c.addEventListener("change", () => { const pn = c.dataset.on; sel[pn] = { ...sel[pn], on: c.checked }; keep(); }));
  $$("[data-q]", main).forEach(c => c.addEventListener("change", () => { const pn = c.dataset.q; sel[pn] = { ...sel[pn], boxes: Math.max(1, parseInt(c.value) || 1) }; keep(); }));
  $$("[data-price]", main).forEach(b => b.addEventListener("click", () => itemDialog(b.dataset.price).then(() => renderOrder(main))));
  $$("[data-clear]", main).forEach(b => b.addEventListener("click", () => { const pn = b.dataset.clear; store.apply(s => { delete s.onOrder[pn]; }, `Clear on order ${pn}`); renderOrder(main); }));
  $("#o-export", main).addEventListener("click", () => {
    const rows = [["Part Name", "Part Number", "Printers", "In Stock", "Boxes to Order", "Pieces per Box", "Price per Box", "Line Total", "Link"]];
    for (const i of chosen) rows.push([i.it.name, i.it.pn, (i.it.printers || []).join(", "), i.stock, qty(i), i.perBox, i.it.price ?? "", i.it.price ? (i.it.price * qty(i)).toFixed(2) : "", i.it.url || ""]);
    rows.push(["Total", "", "", "", chosen.reduce((n, i) => n + qty(i), 0), "", "", total.toFixed(2), ""]);
    download(`Makerspace_Order_${new Date().toISOString().slice(0, 10)}.csv`, "\ufeff" + rows.map(r => r.map(csvCell).join(",")).join("\r\n"), "text/csv");
  });
  $("#o-mark", main).addEventListener("click", async () => {
    if (!await confirmDlg("MARK AS ORDERED?", `${chosen.length} parts go on the On order list until they arrive.`)) return;
    const lines = chosen.map(i => [i.it.pn, qty(i) * i.perBox, qty(i)]), who = me;
    store.apply(s => { for (const [pn, pieces, boxes] of lines) { s.onOrder[pn] = (s.onOrder[pn] || 0) + pieces; addEvent(s, { type: "order", pn, qty: pieces, boxes, user: who }); } }, `Mark ${lines.length} parts as ordered (${who})`);
    saveSession("msinv.orderSel", {}); toast("Marked as ordered."); renderOrder(main);
  });
}
const csvCell = (v) => { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function download(name, text, type) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------- LABELS ----------
function nameLines(name, limit = 24) {
  const words = name.split(/\s+/);
  if (name.length <= limit || words.length < 2) return [name];
  let best = 1, diff = Infinity;
  for (let i = 1; i < words.length; i++) { const d = Math.abs(words.slice(0, i).join(" ").length - words.slice(i).join(" ").length); if (d < diff) { diff = d; best = i; } }
  return [words.slice(0, best).join(" "), words.slice(best).join(" ")];
}
function labelHtml(pn) {
  const it = S().items[pn] || { name: pn, pn, printers: [] };
  const code = it.labelBarcode ? `<div class="lcode">${code128Svg(it.pn)}</div>` : "";
  return `<div class="label${it.labelBarcode ? " with-code" : ""}">
    <div class="lname">${nameLines(it.name).map(esc).join("<br>")}</div>
    ${it.photo ? `<img class="lphoto" src="${esc(photoUrl(it))}" alt="${esc(it.name)}, part number ${esc(it.pn)}">` : ""}
    ${code}
    <div class="lpn">${esc(it.pn)}</div>
    <div class="lprinters">${esc((it.printers || []).join(", "))}</div>
    <img class="lm" src="${new URL("img/m-circle.png", BASE).href}" alt="Makerspace logo">
  </div>`;
}
function sheetsHtml(pns, start = 1) {
  const cells = [...Array(start - 1).fill(null), ...pns];
  const sheets = [];
  for (let i = 0; i < cells.length; i += 20) {
    const chunk = cells.slice(i, i + 20);
    while (chunk.length < 20) chunk.push(null);
    sheets.push(`<div class="sheet">${chunk.map(pn => pn ? labelHtml(pn) : `<div class="label blank"></div>`).join("")}</div>`);
  }
  return sheets.join("");
}
// Print inside this page (this also works when the app is embedded in SharePoint).
// Only the label sheets show on paper; the print CSS hides the rest of the app.
async function printLabels(pns, start) {
  const area = $("#print-area");
  area.innerHTML = sheetsHtml(pns, start);
  await Promise.all([...area.querySelectorAll("img")].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })));
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); area.innerHTML = ""; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  window.print();
  setTimeout(() => { if (!window.matchMedia("print").matches) done(); }, 1000);
}
function renderLabels(main) {
  const jobs = S().labelJobs.filter(j => !j.printed).slice().reverse();
  if (!ui.selectedJobs) ui.selectedJobs = jobs.map(j => j.id);
  ui.selectedJobs = ui.selectedJobs.filter(id => jobs.some(j => j.id === id));
  const manual = loadSession("msinv.manualLabels", []);
  const pns = [...jobs.filter(j => ui.selectedJobs.includes(j.id)).flatMap(j => j.labels), ...manual];
  const start = ui.labelStart;
  const sheets = Math.ceil((pns.length + start - 1) / 20);
  const printed = S().labelJobs.filter(j => j.printed).slice(-8).reverse();
  main.innerHTML = `
    <h2>Labels</h2>
    <p class="lead">Each shipment you receive makes one label for each box. Load PLS289 sheets in the printer and press Print. Print at 100% / Actual Size.</p>
    <div class="row" style="align-items:flex-start;gap:24px">
      <div style="width:380px">
        <div class="card">
          <h3 style="margin-top:0">Ready to print</h3>
          ${jobs.length ? jobs.map(j => `<label class="row small" style="padding:6px 0;border-bottom:1px solid var(--ink-200)"><input type="checkbox" data-job="${j.id}" ${ui.selectedJobs.includes(j.id) ? "checked" : ""}>
            <span class="grow"><b>${esc(j.note || "Labels")} · ${j.labels.length} label${j.labels.length === 1 ? "" : "s"}</b><br><span class="muted">${esc(j.user)} · ${when(j.t)}</span></span></label>`).join("") : `<p class="muted">No shipments are waiting for labels.</p>`}
          ${manual.length ? `<div class="row small" style="padding:6px 0"><span class="grow"><b>Added by hand · ${manual.length}</b></span><button class="linkbtn" id="lb-man-clear">Remove</button></div>` : ""}
          <h3>Add labels by hand</h3>
          <p class="muted small">Use this for a damaged label or a part that came in without a scan.</p>
          <select id="lb-pn" style="width:100%;margin-bottom:8px">${sortedItems().map(it => `<option value="${esc(it.pn)}">${esc(it.name)} · ${esc(it.pn)}</option>`).join("")}</select>
            <div class="row"><input type="number" id="lb-n" min="1" value="1" style="width:80px"><button class="btn small" id="lb-add">Add</button></div>
        </div>
        <div class="card">
          <h3 style="margin-top:0">Start at label ${start}</h3>
          <p class="muted small">Using a sheet with labels already gone? Click the first label that is still on the sheet.</p>
          <div class="start-grid">${Array.from({ length: 20 }, (_, i) => `<button data-start="${i + 1}" class="${i + 1 < start ? "used" : i + 1 === start ? "first" : ""}">${i + 1}</button>`).join("")}</div>
        </div>
        <div class="card">
          <div class="row"><button class="btn primary grow" id="lb-print" ${pns.length ? "" : "disabled"}>Print ${pns.length} label${pns.length === 1 ? "" : "s"} (${sheets} sheet${sheets === 1 ? "" : "s"})</button></div>
          <div class="row" style="margin-top:12px"><button class="btn grow" id="lb-done" ${pns.length ? "" : "disabled"}>Mark as printed</button></div>
          ${pns.length ? `<p class="muted small">After the labels print, press Mark as printed. If ${(pns.length + start - 1) % 20 ? 20 - (pns.length + start - 1) % 20 : 0} labels stay on the last sheet, keep the sheet for next time.</p>` : ""}
          ${printed.length ? `<h3>Printed before</h3>${printed.map(j => `<div class="row small" style="padding:4px 0"><span class="grow">${esc(j.note || "Labels")} · ${j.labels.length} · ${when(j.t)}</span><button class="linkbtn" data-reprint="${j.id}">Print again</button></div>`).join("")}` : ""}
        </div>
      </div>
      <div class="grow sheet-wrap" id="lb-preview" style="min-width:300px">${pns.length ? sheetsHtml(pns, start) : `<p class="muted">The label preview shows here.</p>`}</div>
    </div>`;
  const pv = $("#lb-preview", main);
  const fit = () => { const sc = Math.min(1, (pv.clientWidth - 32) / 816); $$(".sheet", pv).forEach(sh => { sh.style.transform = `scale(${sc})`; sh.style.marginBottom = `${-1056 * (1 - sc) + 16}px`; }); };
  fit(); window.onresize = () => page === "labels" && fit();
  $$("[data-job]", main).forEach(c => c.addEventListener("change", () => { ui.selectedJobs = c.checked ? [...ui.selectedJobs, c.dataset.job] : ui.selectedJobs.filter(x => x !== c.dataset.job); renderLabels(main); }));
  $$("[data-start]", main).forEach(b => b.addEventListener("click", () => { ui.labelStart = +b.dataset.start; renderLabels(main); }));
  $("#lb-add", main).addEventListener("click", () => { const n = Math.max(1, Math.min(200, parseInt($("#lb-n").value) || 1)); saveSession("msinv.manualLabels", [...manual, ...Array(n).fill($("#lb-pn").value)]); renderLabels(main); });
  $("#lb-man-clear", main)?.addEventListener("click", () => { saveSession("msinv.manualLabels", []); renderLabels(main); });
  $("#lb-print", main).addEventListener("click", () => printLabels(pns, start));
  $("#lb-done", main).addEventListener("click", () => {
    const ids = ui.selectedJobs.slice();
    store.apply(s => { for (const j of s.labelJobs) if (ids.includes(j.id)) { j.printed = true; j.printedAt = new Date().toISOString(); } }, "Labels printed");
    saveSession("msinv.manualLabels", []);
    const used = (pns.length + start - 1) % 20; ui.labelStart = used ? used + 1 : 1; ui.selectedJobs = null;
    toast(used ? `Done. Next time, start at label ${ui.labelStart}.` : "Done."); renderLabels(main);
  });
  $$("[data-reprint]", main).forEach(b => b.addEventListener("click", () => { const j = S().labelJobs.find(x => x.id === b.dataset.reprint); if (j) printLabels(j.labels, start); }));
}

// ---------- HISTORY ----------
const EVENT_WORDS = { receive: "Received", use: "Used", count: "Counted", adjust: "Corrected", order: "Ordered" };
function renderHistory(main) {
  const q = ui.histSearch.toLowerCase();
  const ev = S().events.slice().reverse().filter(e => !q || `${e.pn} ${S().items[e.pn]?.name || ""} ${e.user}`.toLowerCase().includes(q)).slice(0, 300);
  main.innerHTML = `<h2>History</h2><p class="lead">Every change, newest first.</p>
    <div class="card"><div class="row"><input type="search" id="h-q" placeholder="Part or person" value="${esc(ui.histSearch)}"><div class="grow"></div><button class="btn small" id="h-csv">Export for Excel</button></div>
    <table><thead><tr><th>When</th><th>Who</th><th>What</th><th>Part</th><th class="num">Pieces</th></tr></thead><tbody>
    ${ev.map(e => `<tr><td class="small">${when(e.t)}</td><td>${esc(e.user)}</td><td>${EVENT_WORDS[e.type] || esc(e.type)}</td><td>${esc(S().items[e.pn]?.name || e.pn)} <span class="pn">${esc(e.pn)}</span></td>
      <td class="num">${e.type === "count" || e.type === "adjust" ? `${e.qty} <span class="muted small">(${e.delta > 0 ? "+" : ""}${e.delta})</span>` : e.qty}</td></tr>`).join("")}
    </tbody></table>${ev.length ? "" : `<p class="muted">Nothing yet.</p>`}</div>`;
  const qb = $("#h-q", main);
  qb.addEventListener("input", () => { ui.histSearch = qb.value; renderHistory(main); const n = $("#h-q"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
  $("#h-csv", main).addEventListener("click", () => {
    const rows = [["Time", "Who", "What", "Part Name", "Part Number", "Pieces", "Change"], ...S().events.map(e => [e.t, e.user, EVENT_WORDS[e.type] || e.type, S().items[e.pn]?.name || "", e.pn, e.qty, e.delta ?? ""])];
    download(`Makerspace_Inventory_History_${new Date().toISOString().slice(0, 10)}.csv`, "\ufeff" + rows.map(r => r.map(csvCell).join(",")).join("\r\n"), "text/csv");
  });
}

// ---------- SETTINGS ----------
function renderSettings(main) {
  const st = S().settings, c = config;
  main.innerHTML = `
    <h2>Settings</h2>
    <div class="card">
      <h3 style="margin-top:0">Where the data is saved</h3>
      <p class="muted small">Now: <b>${esc(store.adapter.label())}</b>${store.adapter.kind === "github" && !store.adapter.canWrite ? " (view only: no access key on this computer)" : ""}. This setting is for this computer only. Do it once on each computer.</p>
      <div class="row" style="margin-bottom:16px">
        <label class="row small"><input type="radio" name="mode" value="local" ${c.mode !== "github" ? "checked" : ""}> This browser only (for a test)</label>
        <label class="row small"><input type="radio" name="mode" value="github" ${c.mode === "github" ? "checked" : ""}> Shared GitHub repo</label>
      </div>
      <div class="grid2" id="gh-fields">
        <label class="field"><span>Owner</span><input type="text" id="gh-owner" value="${esc(c.owner || "Yazaki-Makerspace")}"></label>
        <label class="field"><span>Data repo</span><input type="text" id="gh-repo" value="${esc(c.repo || "inventory-data")}"></label>
        <label class="field"><span>Branch</span><input type="text" id="gh-branch" value="${esc(c.branch || "main")}"></label>
        <label class="field"><span>File</span><input type="text" id="gh-path" value="${esc(c.path || "inventory.json")}"></label>
        <label class="field" style="grid-column:1/-1"><span>Access key (fine-grained token)</span><input type="password" id="gh-token" autocomplete="off" placeholder="${c.token ? "A key is saved. Paste a new one to replace it." : "github_pat_…   Leave empty to view only."}"></label>
      </div>
      <div class="actions" style="justify-content:flex-start"><button class="btn primary" id="gh-save">Connect and save</button>${c.token ? `<button class="btn danger" id="gh-forget">Remove the key from this computer</button>` : ""}</div>
    </div>
    <div class="card">
      <h3 style="margin-top:0">Ordering</h3>
      <div class="grid2">
        <label class="field"><span>Delivery time, days</span><input type="number" min="1" id="s-lead" value="${st.leadDays}"></label>
        <label class="field"><span>Order enough for, days</span><input type="number" min="7" id="s-cover" value="${st.coverDays}"></label>
        <label class="field"><span>Look back at use for, days</span><input type="number" min="30" id="s-hist" value="${st.historyDays}"></label>
      </div>
      <p class="muted small">A part goes on the order list when its stock is at its minimum. For parts that get used, the minimum is the larger of the set minimum and 1.5 × the delivery time × the daily use. The order quantity brings stock to that point plus the use in "Order enough for".</p>
      <div class="actions" style="justify-content:flex-start"><button class="btn" id="s-save" ${me ? "" : "disabled"}>Save</button></div>
    </div>
    <div class="card">
      <h3 style="margin-top:0">People</h3>
      <p class="muted small">The names in the "You are" list. Removing a name keeps that person's history.</p>
      ${S().people.length ? S().people.slice().sort().map(p => `<div class="row small" style="padding:4px 0"><span class="grow">${esc(p)}</span><button class="linkbtn" data-rm="${esc(p)}">Remove</button></div>`).join("") : `<p class="muted">No names yet. Use "Add a name" in the list at the top.</p>`}
    </div>
    <div class="card">
      <h3 style="margin-top:0">Backup</h3>
      <p class="muted small">GitHub keeps every version of the data. A backup file is an extra copy, for example before a big change.</p>
      <div class="row"><button class="btn" id="b-down">Download a backup</button>
        <label class="btn">Restore from a backup<input type="file" id="b-up" accept=".json,application/json" class="hidden"></label></div>
    </div>`;
  const toggle = () => $("#gh-fields", main).style.opacity = $("input[name=mode]:checked", main).value === "github" ? 1 : .4;
  $$("input[name=mode]", main).forEach(r => r.addEventListener("change", toggle)); toggle();
  $("#gh-save", main).addEventListener("click", async () => {
    const mode = $("input[name=mode]:checked", main).value;
    const next = { ...config, mode, owner: $("#gh-owner").value.trim(), repo: $("#gh-repo").value.trim(), branch: $("#gh-branch").value.trim() || "main", path: $("#gh-path").value.trim() || "inventory.json" };
    const tok = $("#gh-token").value.trim(); if (tok) next.token = tok;
    await connect(next);
  });
  $("#gh-forget", main)?.addEventListener("click", async () => { const next = { ...config }; delete next.token; await connect(next); });
  $("#s-save", main).addEventListener("click", () => {
    const v = { leadDays: Math.max(1, +$("#s-lead").value || 7), coverDays: Math.max(7, +$("#s-cover").value || 60), historyDays: Math.max(30, +$("#s-hist").value || 90) };
    store.apply(s => { Object.assign(s.settings, v); }, "Change ordering settings"); toast("Saved.");
  });
  $$("[data-rm]", main).forEach(b => b.addEventListener("click", () => { const p = b.dataset.rm; store.apply(s => { s.people = s.people.filter(x => x !== p); }, `Remove ${p}`); renderSettings(main); }));
  $("#b-down", main).addEventListener("click", () => download(`Makerspace_Inventory_Backup_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(S(), null, 1), "application/json"));
  $("#b-up", main).addEventListener("change", async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text()); if (!data.items) throw new Error();
      if (!await confirmDlg("RESTORE THIS BACKUP?", `All data is replaced with the backup from the file ${f.name}. Everyone sees the change.`)) return;
      store.apply(s => { for (const k of Object.keys(s)) delete s[k]; Object.assign(s, emptyState(), data); }, "Restore from backup");
      toast("Backup restored."); render();
    } catch { toast("That file is not an inventory backup.", true); }
  });
}

// Switch storage. If the shared file does not exist yet, offer to start it from this browser's data.
async function connect(next) {
  const adapter = makeAdapter(next);
  try {
    const { data } = await adapter.read();
    if (!data && next.mode === "github") {
      if (!adapter.canWrite) { toast("No data file was found. Paste the access key to start one.", true); return; }
      const useLocal = Object.keys(S().items).length && await confirmDlg("START THE SHARED DATA", "The shared repo has no data yet. Copy the data from this browser into it? Choose No to start from the parts list.", "Copy my data", "No, use the parts list");
      if (useLocal) await adapter.write(S(), null, "Start shared inventory");
    }
  } catch (e) { toast(e.message, true); return; }
  config = next; saveConfig(config);
  store = new Store(adapter, CATALOG_URL); store.on(onStoreChange);
  await store.load().catch(() => {});
  toast(adapter.canWrite ? "Connected." : "Connected. View only."); render();
}

// ---------- dialogs ----------
const dlg = $("#dlg");
function openDialog(html, wire) {
  return new Promise(resolve => {
    dlg.innerHTML = html; let result;
    const done = (v) => { result = v; dlg.close(); };
    dlg.onclose = () => resolve(result);
    wire(done);
    dlg.showModal();
    (dlg.querySelector("[autofocus]") || dlg.querySelector("input, select, button")).focus();
  });
}
function confirmDlg(title, text, yes = "Yes", no = "Cancel") {
  return openDialog(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="actions"><button class="btn" id="d-no">${esc(no)}</button><button class="btn primary" id="d-yes" autofocus>${esc(yes)}</button></div>`,
    done => { $("#d-no", dlg).onclick = () => done(false); $("#d-yes", dlg).onclick = () => done(true); });
}
function promptText(title, text) {
  return openDialog(`<h2>${esc(title)}</h2><p class="muted">${esc(text)}</p><input type="text" id="d-in" style="width:100%" autofocus><div class="actions"><button class="btn" id="d-no">Cancel</button><button class="btn primary" id="d-yes">Add</button></div>`,
    done => { const ok = () => done($("#d-in", dlg).value.trim()); $("#d-no", dlg).onclick = () => done(""); $("#d-yes", dlg).onclick = ok; $("#d-in", dlg).onkeydown = e => e.key === "Enter" && ok(); });
}

// First scan of a barcode: ask which item it is.
function newBarcodeDialog(code) {
  const opts = sortedItems().map(it => `<option value="${esc(it.pn)}">${esc(it.name)} · ${esc(it.pn)}</option>`).join("");
  return openDialog(`
    <div class="eyebrow" style="color:var(--lab-3d)">New barcode</div>
    <h2>Which part is this box?</h2>
    <p class="muted">The app does not know the barcode <b class="mono">${esc(code)}</b> yet. Tell it the part one time. After that, every scan of this barcode is that part.</p>
    <label class="field"><span>Find the part</span><input type="search" id="nb-q" placeholder="Name or part number" autofocus></label>
    <select id="nb-pn" size="7" style="width:100%;margin-top:8px">${opts}</select>
    <label class="field" style="margin-top:12px;max-width:200px"><span>Pieces in one box</span><input type="number" id="nb-per" min="1" value="1"></label>
    <div class="actions"><button class="btn" id="nb-cancel">Cancel</button><button class="btn" id="nb-new">It is a new item</button><button class="btn primary" id="nb-ok">Save barcode</button></div>`,
    done => {
      const sel = $("#nb-pn", dlg), q = $("#nb-q", dlg), per = $("#nb-per", dlg);
      const setPer = () => { const it = S().items[sel.value]; if (it) per.value = it.perBox || 1; };
      q.oninput = () => { const t = q.value.toLowerCase(); for (const o of sel.options) o.hidden = !o.textContent.toLowerCase().includes(t); const f = [...sel.options].find(o => !o.hidden); if (f) { sel.value = f.value; setPer(); } };
      q.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); $("#nb-ok", dlg).click(); } };
      sel.onchange = setPer;
      $("#nb-cancel", dlg).onclick = () => done(null);
      $("#nb-ok", dlg).onclick = () => {
        const pn = sel.value, perBox = Math.max(1, parseInt(per.value) || 1);
        if (!pn) return;
        const prev = Object.entries(S().barcodes).find(([, b]) => b.pn === pn);
        store.apply(s => { s.barcodes[code] = { pn, perBox }; if (s.items[pn]) s.items[pn].perBox = perBox; }, `Barcode ${code} is ${pn}`);
        if (prev) toast(`Note: ${pn} already had barcode ${prev[0]}. Both barcodes now work.`);
        done({ kind: "item", pn, perBox, code });
      };
      $("#nb-new", dlg).onclick = () => { dlg.onclose = null; dlg.close(); itemDialog(null, code).then(pn => done(pn ? { kind: "item", pn, perBox: S().items[pn].perBox || 1, code } : null)); };
    });
}

// Add or change an item. Resolves to the part number, or null.
function itemDialog(pn, newBarcode = null) {
  const it = pn ? S().items[pn] : { pn: "", name: "", category: CATEGORIES[0], printers: [], url: "", price: null, perBox: 1, min: 1, labelBarcode: !newBarcode, photo: "" };
  const cats = [...new Set([...CATEGORIES, ...Object.values(S().items).map(i => i.category).filter(Boolean)])];
  const printers = [...new Set([...PRINTERS, ...Object.values(S().items).flatMap(i => i.printers || [])])];
  const codes = pn ? Object.entries(S().barcodes).filter(([, b]) => b.pn === pn).map(([c]) => c) : [];
  return openDialog(`
    <div class="eyebrow" style="color:var(--lab-3d)">${pn ? "Change item" : "New item"}</div>
    <h2>${pn ? esc(it.name) : "Add an item"}</h2>
    <div class="grid2" style="margin-top:16px">
      <label class="field"><span>Name</span><input type="text" id="i-name" value="${esc(it.name)}" autofocus></label>
      <label class="field"><span>Part number or SKU</span><input type="text" id="i-pn" value="${esc(it.pn)}" ${pn ? "readonly" : ""}></label>
      <label class="field"><span>Category</span><input type="text" id="i-cat" list="i-cats" value="${esc(it.category || "")}"><datalist id="i-cats">${cats.map(c => `<option>${esc(c)}</option>`).join("")}</datalist></label>
      <label class="field"><span>Price per box, $</span><input type="number" step="0.01" min="0" id="i-price" value="${it.price ?? ""}"></label>
      <label class="field"><span>Pieces in one box</span><input type="number" min="1" id="i-per" value="${it.perBox || 1}"></label>
      <label class="field"><span>Minimum pieces</span><input type="number" min="0" id="i-min" value="${it.min ?? 1}"></label>
      <label class="field" style="grid-column:1/-1"><span>Store link</span><input type="url" id="i-url" value="${esc(it.url || "")}"></label>
      <label class="field" style="grid-column:1/-1"><span>Photo (a link, or img/parts/NAME.jpg in the repo)</span><input type="text" id="i-photo" value="${esc(it.photo || "")}"></label>
    </div>
    <div class="field" style="margin-top:12px"><span>Printers</span><div class="row">${printers.map(p => `<label class="row small"><input type="checkbox" class="i-pr" value="${esc(p)}" ${(it.printers || []).includes(p) ? "checked" : ""}> ${esc(p)}</label>`).join("")}</div></div>
    <label class="row small" style="margin-top:12px"><input type="checkbox" id="i-code" ${it.labelBarcode ? "checked" : ""}> Print a barcode on this item's label. Use this when the item has no barcode of its own.</label>
    ${pn ? `<label class="row small" style="margin-top:8px"><input type="checkbox" id="i-ret" ${it.retired ? "checked" : ""}> Stop tracking this item. It stays in the history.</label>` : ""}
    ${newBarcode ? `<p class="small muted">The barcode <b class="mono">${esc(newBarcode)}</b> will belong to this item.</p>` : ""}
    ${codes.length ? `<div class="field" style="margin-top:12px"><span>Barcodes</span>${codes.map(c => `<div class="row small"><span class="mono grow">${esc(c)}</span><button class="linkbtn" data-rmcode="${esc(c)}">Remove</button></div>`).join("")}</div>` : ""}
    ${pn ? `<div class="field" style="margin-top:12px"><span>Correct the stock</span><div class="row"><input type="number" min="0" id="i-stock" placeholder="${S().stock[pn] || 0}" style="width:110px"><span class="muted small">Leave empty to keep ${S().stock[pn] || 0}. For a full shelf count, use the Count page.</span></div></div>` : ""}
    <div class="actions"><button class="btn" id="i-cancel">Cancel</button><button class="btn primary" id="i-save" ${me ? "" : "disabled title='Pick your name first'"}>Save</button></div>`,
    done => {
      const rmCodes = new Set();
      $$("[data-rmcode]", dlg).forEach(b => b.onclick = () => { rmCodes.add(b.dataset.rmcode); b.parentElement.remove(); });
      $("#i-cancel", dlg).onclick = () => done(null);
      $("#i-save", dlg).onclick = () => {
        const v = {
          name: $("#i-name", dlg).value.trim(), pn: pn || $("#i-pn", dlg).value.trim().toUpperCase(),
          category: $("#i-cat", dlg).value.trim(), price: $("#i-price", dlg).value === "" ? null : +$("#i-price", dlg).value,
          perBox: Math.max(1, parseInt($("#i-per", dlg).value) || 1), min: Math.max(0, parseInt($("#i-min", dlg).value) || 0),
          url: $("#i-url", dlg).value.trim(), photo: $("#i-photo", dlg).value.trim(),
          printers: $$(".i-pr", dlg).filter(c => c.checked).map(c => c.value), labelBarcode: $("#i-code", dlg).checked,
          retired: $("#i-ret", dlg)?.checked || false,
        };
        if (!v.name || !v.pn) { toast("Type a name and a part number.", true); return; }
        if (!pn && S().items[v.pn]) { toast(`${v.pn} is already in the list.`, true); return; }
        const fix = $("#i-stock", dlg)?.value, who = me;
        store.apply(s => {
          s.items[v.pn] = { ...(s.items[v.pn] || { created: new Date().toISOString() }), ...v };
          if (s.stock[v.pn] == null) s.stock[v.pn] = 0;
          for (const c of rmCodes) delete s.barcodes[c];
          if (newBarcode) s.barcodes[newBarcode] = { pn: v.pn, perBox: v.perBox };
          if (fix !== undefined && fix !== "") { const was = s.stock[v.pn] || 0, now = Math.max(0, parseInt(fix) || 0); s.stock[v.pn] = now; addEvent(s, { type: "adjust", pn: v.pn, qty: now, delta: now - was, user: who }); }
        }, `${pn ? "Change" : "Add"} item ${v.pn} (${who})`);
        done(v.pn);
      };
    });
}

// ---------- main ----------
function render() {
  renderHeader(); renderSync();
  const main = $("#main"), notice = $("#notice");
  ({ receive: renderReceive, use: renderUse, count: renderCount, stock: renderStock, order: renderOrder, labels: renderLabels, history: renderHistory, settings: renderSettings }[page] || renderReceive)(main);
  notice.innerHTML = "";
  if (store.status === "err" && store.error) notice.insertAdjacentHTML("afterbegin", `<div class="banner err"><b>Not saved.</b> ${esc(store.error)} <button class="linkbtn" id="retry">Try again</button></div>`);
  else if (store.adapter.kind === "local") notice.insertAdjacentHTML("afterbegin", `<div class="banner">The data is saved in this browser only. Other computers cannot see it. To share it, connect the GitHub data repo in Settings.</div>`);
  else if (!store.adapter.canWrite) notice.insertAdjacentHTML("afterbegin", `<div class="banner">This computer can only view. To scan, add the access key in Settings.</div>`);
  $("#retry")?.addEventListener("click", () => { store.pending.length ? store.flush() : store.load().then(render, render); });
}
function onStoreChange() {
  renderSync();
  // Do not redraw while someone types in a dialog. Redraw when data from another computer arrives.
  if (store.status !== "busy" && !dlg.open) {
    const active = document.activeElement;
    if (active && active.matches("input:not(#scan-input), select, textarea")) { renderHeader(); return; }
    render();
  }
}
store.on(onStoreChange);
render();
store.load().catch(() => {}).finally(render);
setInterval(() => { if (document.visibilityState === "visible") store.refresh(); }, 60000);
window.addEventListener("focus", () => store.refresh());
window.addEventListener("beforeunload", e => { if (store.pending.length) { e.preventDefault(); e.returnValue = ""; } });
