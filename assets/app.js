(async () => {
  const $ = id => document.getElementById(id);
  const PAGE = 60;
  const DEFAULTS = {q: "", sort: "s", country: "", grape: "", shop: "", min: "", max: "", minq: "", types: [], basis: "1",
                    own: true, rated: false, cheapest: false, multi: false, fresh: false, favs: false};
  const st = {...DEFAULTS, types: new Set(), shown: PAGE};
  const CHIPS = ["own", "rated", "cheapest", "multi", "fresh", "favs"];

  const [meta, deals, shops] = await Promise.all([
    V.header(), V.json("data/deals.json").catch(() => []), V.json("data/retailers.json").catch(() => []),
  ]);
  const shopName = Object.fromEntries(shops.map(s => [s.id, s.name]));
  const shopById = Object.fromEntries(shops.map(s => [s.id, s]));
  if (meta) {
    $("meta").textContent = `Opdateret ${V.when(meta.generated)} · ${deals.length.toLocaleString("da-DK")} tilbud ud af ` +
      `${(meta.stats.vine || 0).toLocaleString("da-DK")} vine fra ${meta.shops} forhandlere`;
  } else $("meta").textContent = "Ingen data endnu – kør scanneren først.";

  // søgning uden hensyn til accenter: "chateau" finder "Château", "rose" finder "Rosé"
  const fold = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const built = meta ? Date.parse(meta.generated) : Date.now();
  for (const d of deals) {
    d._s = fold([d.n, d.pr, d.c, d.rg, d.gr, shopName[d.r], d.y, d.t, V.typeName(d.t)].join(" "));
    d._new = !!d.sd && built - Date.parse(d.sd) < 36 * 3600e3;  // tilbuddet startede inden for det seneste døgn
  }

  // favoritter gemmes kun i denne browser
  const FAV_KEY = "vinjagt:favoritter";
  let favs = new Set();
  try { favs = new Set(JSON.parse(localStorage.getItem(FAV_KEY) || "[]")); } catch (e) { /* privat vindue o.l. */ }
  const saveFavs = () => { try { localStorage.setItem(FAV_KEY, JSON.stringify([...favs])); } catch (e) { /* ignoreres */ } };

  // filtre
  // Land med regioner under: værdien er "Land" eller "Land|Region"
  const byCountry = new Map();
  for (const d of deals) if (d.c) {
    if (!byCountry.has(d.c)) byCountry.set(d.c, new Set());
    if (d.rg) byCountry.get(d.c).add(d.rg);
  }
  const cmp = (a, b) => a.localeCompare(b, "da");
  $("country").insertAdjacentHTML("beforeend", [...byCountry.keys()].sort(cmp).map(c =>
    `<option value="${V.esc(c)}">${V.esc(c)}</option>` +
    [...byCountry.get(c)].sort(cmp).map(r => `<option value="${V.esc(c + "|" + r)}">&nbsp;&nbsp;– ${V.esc(r)}</option>`).join("")
  ).join(""));
  const grapes = [...new Set(deals.map(d => d.gr).filter(Boolean))].sort((a, b) => a.localeCompare(b, "da"));
  $("grape").insertAdjacentHTML("beforeend", grapes.map(g => `<option>${V.esc(g)}</option>`).join(""));
  const shopIds = [...new Set(deals.map(d => d.r))].sort((a, b) => (shopName[a] || a).localeCompare(shopName[b] || b, "da"));
  $("shop").insertAdjacentHTML("beforeend", shopIds.map(s => `<option value="${V.esc(s)}">${V.esc(shopName[s] || s)}</option>`).join(""));
  $("types").innerHTML = V.types.map(([k, n]) =>
    `<button class="chip" data-t="${k}"><span class="dot" style="background:${V.typeColor(k)}"></span>${n} <small></small></button>`).join("");

  // tilstand i URL'en, så et filter kan deles/bogmærkes
  const url = new URLSearchParams(location.hash.slice(1));
  for (const k of ["q", "sort", "country", "grape", "shop", "min", "max", "minq", "basis"]) if (url.get(k)) st[k] = url.get(k);
  for (const k of CHIPS) if (k !== "own") st[k] = url.get(k) === "1";
  st.own = url.get("own") !== "0";
  (url.get("types") || "").split(",").filter(Boolean).forEach(t => st.types.add(t));

  const active = () => ["q", "country", "grape", "shop", "min", "max", "minq"].filter(k => st[k]).length + st.types.size +
    CHIPS.filter(k => st[k] !== DEFAULTS[k]).length + (st.sort !== DEFAULTS.sort) + (st.basis !== DEFAULTS.basis);
  const sync = () => {
    for (const k of ["q", "sort", "country", "grape", "shop", "min", "max", "minq"]) $(k).value = st[k];
    document.querySelectorAll("#types .chip").forEach(b => b.classList.toggle("on", st.types.has(b.dataset.t)));
    document.querySelectorAll("#basis button").forEach(b => b.classList.toggle("on", b.dataset.v === st.basis));
    for (const k of CHIPS) $(k).classList.toggle("on", st[k]);
    $("favn").textContent = favs.size || "";
    const n = active();
    $("reset").hidden = !n;
    $("ftoggle").textContent = n ? `Filtre (${n})` : "Filtre";
    $("ftoggle").classList.toggle("active", n > 0);
  };
  const save = () => {
    const p = new URLSearchParams();
    for (const k of ["q", "country", "grape", "shop", "min", "max", "minq"]) if (st[k]) p.set(k, st[k]);
    if (st.sort !== "s") p.set("sort", st.sort);
    if (st.basis !== "1") p.set("basis", st.basis);
    for (const k of CHIPS) if (k !== "own" && st[k]) p.set(k, "1");
    if (st.types.size) p.set("types", [...st.types].join(","));
    if (!st.own) p.set("own", "0");
    history.replaceState(null, "", p.toString() ? "#" + p : location.pathname);
  };

  const price = d => st.basis === "6" ? d.p6 : d.p1;
  const sorters = {
    s: (a, b) => b.s - a.s,
    d: (a, b) => (b.de - a.de) || (b.s - a.s),
    p: (a, b) => price(a) - price(b),
    "-p": (a, b) => price(b) - price(a),
    q: (a, b) => ((b.q ?? -1) - (a.q ?? -1)) || (b.s - a.s),
    v: (a, b) => ((b.v ?? -99) - (a.v ?? -99)) || (b.s - a.s),
    n: (a, b) => a.n.localeCompare(b.n, "da"),
    fs: (a, b) => (b.sd || "").localeCompare(a.sd || "") || (b.s - a.s),
  };

  // alle filtre undtagen vintype – så knapperne kan vise, hvor mange hver type giver med de øvrige filtre
  function matches(d, words, min, max, minq) {
    const [fc, fr] = st.country.split("|");
    return (!st.country || (d.c === fc && (!fr || d.rg === fr))) &&
      (!st.grape || d.gr === st.grape) &&
      (!st.shop || d.r === st.shop) &&
      (!min || price(d) >= min) &&
      (!max || price(d) <= max) &&
      (!minq || (d.q != null && d.q >= minq)) &&
      (!st.own || d.of) &&
      (!st.rated || d.q != null) &&
      (!st.cheapest || d.fl.includes("billigst i DK")) &&
      (!st.multi || d.mn > 0) &&
      (!st.fresh || d._new) &&
      (!st.favs || favs.has(d.u)) &&
      words.every(w => d._s.includes(w));
  }

  function filtered() {
    const words = fold(st.q).split(/\s+/).filter(Boolean);
    const min = parseFloat(st.min), max = parseFloat(st.max), minq = parseFloat(st.minq);
    const base = deals.filter(d => matches(d, words, min, max, minq));
    const counts = {};
    for (const d of base) counts[d.t] = (counts[d.t] || 0) + 1;
    document.querySelectorAll("#types .chip").forEach(b => { b.querySelector("small").textContent = counts[b.dataset.t] || 0; });
    const rows = base.filter(d => !st.types.size || st.types.has(d.t)).sort(sorters[st.sort] || sorters.s);
    // samme vin på tilbud hos flere forhandlere -> ét kort (det bedste efter den valgte sortering)
    const groups = new Map();
    for (const d of rows) {
      const g = groups.get(d.g);
      if (g) g.also.push(d); else groups.set(d.g, {d, also: []});
    }
    return {groups: [...groups.values()], offers: rows.length};
  }

  const scoreColor = s => s >= 70 ? "var(--ok)" : s >= 50 ? "var(--gold)" : "var(--muted)";

  // prisudvikling: laveste pris pr. uge de sidste 13 uger
  function spark(d) {
    const pts = (d.h || []).map((p, i) => [i, p]).filter(([, p]) => p != null);
    if (pts.length < 3) return "";
    const ps = pts.map(([, p]) => p), lo = Math.min(...ps), hi = Math.max(...ps), W = 120, H = 26;
    const x = i => 2 + i * (W - 4) / 12, y = p => hi === lo ? H / 2 : 3 + (hi - p) * (H - 6) / (hi - lo);
    const line = pts.map(([i, p]) => `${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(" ");
    const [li, lp] = pts[pts.length - 1];
    const title = `Laveste pris pr. uge de sidste 13 uger: ${V.kr(lo)} – ${V.kr(hi)}`;
    return `<svg class="spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${title}"><title>${title}</title>
      <polyline points="${line}" fill="none" stroke="var(--muted)" stroke-width="1.5" stroke-linejoin="round"/>
      <circle cx="${x(li).toFixed(1)}" cy="${y(lp).toFixed(1)}" r="2.5" fill="var(--wine)"/></svg>`;
  }

  // ---------------------------------------------------------------- prishistorik (dialog med graf)
  let histData = null;
  const loadHist = () => histData ||= V.json("data/historik.json").catch(() => ({}));
  const dealById = new Map(deals.map(d => [d.id, d]));
  const DAY = 864e5, PALETTE = ["#3b6ea8", "#2f7d4f", "#b5651d", "#6a4c93", "#8a7f84", "#c0577a"];
  const day = s => Date.parse(s + "T00:00:00Z");
  const dShort = t => new Date(t).toLocaleDateString("da-DK", {day: "numeric", month: "short", timeZone: "UTC"});
  const trackedDays = d => d.hs ? Math.round((built - day(d.hs)) / DAY) : 0;

  function histChart(d, rows, width) {
    const W = Math.max(300, Math.min(640, Math.round(width || 640))), H = W < 480 ? 220 : 260, L = 62, R = 12, T = 12, B = 28;
    const main = rows.find(x => x.id === d.id) || rows[0];
    const all = rows.flatMap(x => x.s.map(([t, p]) => [day(t), p]));
    const bps = main.s.filter(s => s[2]).map(([t, , b]) => [day(t), b]);
    const ts = all.map(a => a[0]), ps = [...all, ...bps].map(a => a[1]);
    let x0 = Math.min(...ts), x1 = Math.max(Math.max(...ts), built - (built % DAY));
    if (x1 - x0 < 7 * DAY) x0 = x1 - 7 * DAY;
    let y0 = Math.min(...ps), y1 = Math.max(...ps);
    const pad = Math.max((y1 - y0) * 0.08, y1 * 0.03); y0 = Math.max(0, y0 - pad); y1 += pad;
    const X = t => L + (t - x0) * (W - L - R) / (x1 - x0), Y = p => T + (y1 - p) * (H - T - B) / (y1 - y0);
    const step = pts => pts.map(([t, p], i) => (i ? `H${X(t).toFixed(1)}V${Y(p).toFixed(1)}` : `M${X(t).toFixed(1)},${Y(p).toFixed(1)}`)).join("");
    // akser
    const yt = [], stepY = (y1 - y0) / 4;
    for (let i = 0; i <= 4; i++) yt.push(y0 + i * stepY);
    let g = yt.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end">${Math.round(v).toLocaleString("da-DK")} kr.</text>`).join("");
    const span = (x1 - x0) / DAY, every = span <= 21 ? 1 : span <= 70 ? 7 : 0;
    const xt = [];
    if (every) for (let t = x0; t <= x1; t += every * DAY) xt.push([t, dShort(t)]);
    else for (let m = new Date(x0); m <= x1; m.setUTCMonth(m.getUTCMonth() + 1, 1)) {
      const t = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), 1);
      if (t >= x0) xt.push([t, new Date(t).toLocaleDateString("da-DK", {month: "short", year: "2-digit", timeZone: "UTC"})]);
    }
    const skip = Math.ceil(xt.length / (W < 480 ? 4 : 7));
    g += xt.filter((_, i) => i % skip === 0).map(([t, s]) => `<text x="${X(t).toFixed(1)}" y="${H - 8}" text-anchor="middle">${s}</text>`).join("");
    // laveste pris nogensinde
    if (d.le) g += `<line x1="${L}" x2="${W - R}" y1="${Y(d.le).toFixed(1)}" y2="${Y(d.le).toFixed(1)}" stroke="var(--ok)" stroke-dasharray="2 3"/>`;
    // førpris hos forhandleren
    if (bps.length) {
      const segs = []; let cur = [];
      main.s.forEach(([t, , b]) => { if (b) cur.push([day(t), b]); else if (cur.length) { segs.push(cur); cur = []; } });
      if (cur.length) segs.push(cur);
      g += segs.map(s => `<path d="${step(s.length > 1 ? s : [s[0], [s[0][0] + DAY / 2, s[0][1]]])}" fill="none" stroke="var(--gold)" stroke-width="1.5" stroke-dasharray="6 4"/>`).join("");
    }
    // forhandlernes priser – den valgte forhandler til sidst, så den ligger øverst
    const others = rows.filter(x => x !== main);
    [...others, main].forEach(x => {
      const col = x === main ? "var(--wine)" : PALETTE[others.indexOf(x) % PALETTE.length];
      const pts = x.s.map(([t, p]) => [day(t), p]);
      g += `<path d="${step(pts)}" fill="none" stroke="${col}" stroke-width="${x === main ? 2.5 : 1.6}" stroke-linejoin="round"/>`;
      g += pts.map(([t, p]) => `<circle cx="${X(t).toFixed(1)}" cy="${Y(p).toFixed(1)}" r="${x === main ? 3 : 2.2}" fill="${col}">
        <title>${dShort(t)}: ${V.kr(p)} – ${V.esc(shopName[x.r] || x.r)}</title></circle>`).join("");
    });
    const legend = [...[main, ...others].map((x, i) => `<span><i style="background:${x === main ? "var(--wine)" : PALETTE[(i - 1) % PALETTE.length]}"></i>${V.esc(shopName[x.r] || x.r)}</span>`),
      bps.length ? `<span><i class="dash" style="border-color:var(--gold)"></i>førpris (${V.esc(shopName[main.r] || main.r)})</span>` : "",
      d.le ? `<span><i class="dot" style="border-color:var(--ok)"></i>laveste pris set</span>` : ""].join("");
    return `<svg class="hchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Prisudvikling">${g}</svg><div class="legend">${legend}</div>`;
  }

  async function openHist(id) {
    const d = dealById.get(id), dlg = $("hist");
    if (!d) return;
    $("histTitle").textContent = d.n;
    $("histBody").innerHTML = `<p class="empty">Henter prishistorik …</p>`;
    dlg.showModal();
    const rows = (await loadHist())[String(d.g)] || [];
    if (!rows.length) { $("histBody").innerHTML = `<p class="empty">Ingen prishistorik for denne vin endnu.</p>`; return; }
    const days = trackedDays(d);
    const main = rows.find(x => x.id === d.id) || rows[0];
    const table = rows.map(x => {
      const ps = x.s.map(s => s[1]), now = x.s[x.s.length - 1];
      return `<tr${x === main ? ' class="me"' : ""}><td>${V.esc(shopName[x.r] || x.r)}</td><td class="num">${V.kr(now[1])}</td>
        <td class="num">${V.kr(Math.min(...ps))}</td><td class="num hide-m">${V.kr(Math.max(...ps))}</td>
        <td class="num">${now[2] ? V.kr(now[2]) : "–"}</td><td class="num hide-m">${dShort(day(now[0]))}</td></tr>`;
    }).join("");
    const notes = [];
    notes.push(`Fulgt i ${days.toLocaleString("da-DK")} ${days === 1 ? "dag" : "dage"} (siden ${dShort(day(d.hs))})`);
    if (d.le) notes.push(`Laveste pris set: <b>${V.kr(d.le)}</b> hos ${V.esc(shopName[d.lr] || d.lr)} (${dShort(day(d.ld))})`);
    if (d.fl.includes("førpris aldrig set")) {
      const hi = Math.max(...main.s.map(s => s[1]));
      notes.push(`<span class="warnt">Førprisen ${V.kr(d.bp)} har vi aldrig set hos ${V.esc(shopName[d.r] || d.r)} – højeste pris i perioden er ${V.kr(hi)}</span>`);
    }
    if (days < 30) notes.push(`<span class="muted">Historikken er stadig kort – den bliver mere sigende efter et par måneders scanninger.</span>`);
    $("histBody").innerHTML = histChart(d, rows, $("histBody").clientWidth) + `<p class="hnotes">${notes.join("<br>")}</p>
      <table class="htable"><thead><tr><th>Forhandler</th><th class="num">Nu</th><th class="num">Laveste</th><th class="num hide-m">Højeste</th>
      <th class="num">Førpris</th><th class="num hide-m">Sidst set</th></tr></thead><tbody>${table}</tbody></table>`;
  }

  function shipping(r) {
    const s = shopById[r] || {};
    if (s.free_shipping_over != null) return `fri fragt over ${V.kr(s.free_shipping_over)}`;
    if (s.shipping != null) return `fragt ${V.kr(s.shipping)}`;
    return "";
  }

  function card({d, also}) {
    const main = price(d), alt = st.basis === "6" ? d.p1 : d.p6;
    const altLabel = st.basis === "6" ? "ved 1 fl." : "ved 6 fl.";
    const rt = d.rt.map(r => {
      const label = `${V.esc(r.s)} ${V.esc(r.v)}${r.n && !r.own ? ` <small>(${r.n.toLocaleString("da-DK")})</small>` : ""}`;
      const title = r.own ? `Oplyst af forhandleren${r.n > 1 ? ` (${r.n} forhandlere)` : ""}` : `Ekstern kilde${r.m ? `, match ${Math.round(r.m * 100)} %` : ""}${r.yr ? "" : ", alle årgange"}`;
      const kal = r.k ? `, kalibreret ${r.k > 0 ? "+" : "−"}${Math.abs(r.k).toLocaleString("da-DK")} p → ${r.pt.toLocaleString("da-DK")} p` : "";
      return `<span class="tag" title="${title}${kal}">${r.u ? `<a href="${V.esc(r.u)}" target="_blank" rel="noopener">${label}</a>` : label}${r.own ? " *" : ""}</span>`;
    }).join("");
    const fxTag = d.fx ? `<span class="tag warn" title="Udenlandsk webshop: pris omregnet til kroner, uden dansk vinafgift, moms-forskel og fragt">${V.esc(d.fx)}-shop · omregnet, uden dansk afgift</span>` : "";
    const everLow = d.le && trackedDays(d) >= 30 && d.p1 <= d.le * 1.005;
    const lowest = !everLow && d.lo && (d.h || []).filter(p => p != null).length >= 4 && d.p1 <= d.lo * 1.005;
    const flags = (d._new ? `<span class="tag new" title="Tilbuddet startede ${V.esc(d.sd)}">ny</span>` : "") + fxTag +
      (d.of ? `<span class="tag good" title="Forhandleren har selv sat varen ned">forhandlertilbud</span>` : "") +
      (everLow ? `<span class="tag good" title="Den laveste pris vinjagten har set for vinen hos nogen forhandler (fulgt siden ${V.esc(d.hs)})">laveste pris set</span>` : "") +
      (lowest ? `<span class="tag good" title="Ingen lavere pris hos forhandleren de sidste 90 dage">laveste pris i 90 dage</span>` : "") +
      d.fl.map(f => `<span class="tag ${/ikke|aldrig|usikker/.test(f) ? "warn" : "good"}"${f === "fra nyhedsbrev" && d.ml ? ` title="${V.esc(d.ml)}"` : ""}>${V.esc(f)}</span>`).join("");
    const was = d.bp ? `<div class="was">${d.bk === "vejledende" ? "Vejl." : "Før"} <s>${V.kr(d.bp)}</s></div>` : "";
    const mkt = d.m1 ? `<div class="was">Andre (${d.mn}): ${V.kr(d.m1)}</div>` : "";
    const lo = d.lo && !lowest && d.lo < d.p1 ? `<div class="was" title="Laveste pris hos forhandleren de sidste 90 dage">Laveste 90 dage: ${V.kr(d.lo)}</div>` : "";
    const ship = shipping(d.r);
    const img = d.img ? `<img class="thumb" src="${V.esc(d.img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
    const alsoHtml = also.length ? `<div class="also">Også på tilbud hos ${also.map(a =>
      `<a href="${V.esc(a.u)}" target="_blank" rel="noopener">${V.esc(shopName[a.r] || a.r)}</a> ${V.kr(price(a))}`).join(", ")}</div>` : "";
    const fav = favs.has(d.u);
    return `<article class="card">
      <div class="score" style="background:${scoreColor(d.s)}" title="Samlet tilbudsscore 0–100">${d.s}<small>score</small></div>
      <div class="main">${img}<div>
        <h3 class="name"><a href="${V.esc(d.u)}" target="_blank" rel="noopener">${V.esc(d.n)}</a>
          <button class="fav${fav ? " on" : ""}" data-u="${V.esc(d.u)}" aria-pressed="${fav}" title="${fav ? "Fjern fra favoritter" : "Gem som favorit"}">${fav ? "♥" : "♡"}</button></h3>
        <div class="sub"><span class="tdot" style="background:${V.typeColor(d.t)}"></span>${V.typeName(d.t)}
          ${d.y ? `· ${d.y}` : ""} ${d.c ? `· ${V.esc(d.c)}${d.rg ? `, ${V.esc(d.rg)}` : ""}` : ""} ${d.gr ? `· ${V.esc(d.gr)}` : ""} ${d.pr ? `· ${V.esc(d.pr)}` : ""}
          · <b>${V.esc(shopName[d.r] || d.r)}</b>${ship ? ` · ${ship}` : ""}${d.vol && d.vol !== 75 ? ` · ${d.vol} cl (pris omregnet til 75 cl)` : ""}</div>
        <div class="tags">${d.q != null ? `<span class="tag q" title="Samlet kvalitet på 100-point skala">${d.q} p</span>` : ""}
          ${d.v != null ? `<span class="tag ${d.v >= 2 ? "good" : ""}" title="Point over/under hvad vine til samme pris typisk får">${d.v > 0 ? "+" : ""}${d.v} p for prisen</span>` : ""}
          ${rt}${flags}</div>
        ${alsoHtml}
      </div></div>
      <div class="price"><div class="big">${V.kr(main)} <small>/fl.</small></div>
        <div class="alt">${V.kr(alt)} ${altLabel}</div>${was}${mkt}${lo}${d.hs ? `<button class="histbtn" data-id="${d.id}" title="Vis prisudviklingen hos alle forhandlere">${spark(d)}<span>Prishistorik ›</span></button>` : spark(d)}</div>
      <div class="deal">${d.d > 0 ? `<span class="badge${d.d < 10 ? " small" : ""}">−${Math.round(d.d)} %</span>` : ""}
        <div class="ref">${d.ref ? `ift. ${V.esc(d.ref)}` : "god værdi for pengene"}</div>
        ${d.ch && d.ch.p < d.p1 ? `<div class="ref">Billigere hos <a href="${V.esc(d.ch.u)}" target="_blank" rel="noopener">${V.esc(shopName[d.ch.r] || d.ch.r)}</a>: ${V.kr(d.ch.p)}</div>` : ""}
        <a class="go" href="${V.esc(d.u)}" target="_blank" rel="noopener">Til butik →</a></div>
    </article>`;
  }

  function render() {
    save(); sync();
    const {groups, offers} = filtered();
    $("count").textContent = groups.length === offers
      ? `${offers.toLocaleString("da-DK")} tilbud`
      : `${groups.length.toLocaleString("da-DK")} vine · ${offers.toLocaleString("da-DK")} tilbud`;
    const empty = st.favs && !favs.size ? "Du har ingen favoritter endnu – tryk ♡ ved en vin for at gemme den."
      : "Ingen tilbud matcher filtrene.";
    $("list").innerHTML = groups.length ? groups.slice(0, st.shown).map(card).join("") : `<div class="empty">${empty}</div>`;
    $("more").hidden = groups.length <= st.shown;
  }

  const reset = () => { st.shown = PAGE; render(); };
  let t;
  $("q").addEventListener("input", e => { st.q = e.target.value; clearTimeout(t); t = setTimeout(reset, 150); });
  for (const k of ["sort", "country", "grape", "shop", "minq"]) $(k).addEventListener("change", e => { st[k] = e.target.value; reset(); });
  for (const k of ["min", "max"]) $(k).addEventListener("input", e => { st[k] = e.target.value; clearTimeout(t); t = setTimeout(reset, 250); });
  $("types").addEventListener("click", e => {
    const b = e.target.closest(".chip"); if (!b) return;
    st.types.has(b.dataset.t) ? st.types.delete(b.dataset.t) : st.types.add(b.dataset.t); reset();
  });
  $("basis").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return; st.basis = b.dataset.v; reset(); });
  for (const k of CHIPS) $(k).addEventListener("click", () => { st[k] = !st[k]; reset(); });
  $("reset").addEventListener("click", () => { Object.assign(st, {...DEFAULTS, types: new Set()}); reset(); });
  $("ftoggle").addEventListener("click", () => {
    const open = $("filters").classList.toggle("open");
    $("ftoggle").setAttribute("aria-expanded", open);
  });
  $("list").addEventListener("click", e => {
    const h = e.target.closest(".histbtn"); if (h) { openHist(Number(h.dataset.id)); return; }
    const b = e.target.closest(".fav"); if (!b) return;
    favs.has(b.dataset.u) ? favs.delete(b.dataset.u) : favs.add(b.dataset.u);
    saveFavs(); render();
  });
  $("histClose").addEventListener("click", () => $("hist").close());
  $("hist").addEventListener("click", e => { if (e.target === $("hist")) $("hist").close(); });
  $("more").addEventListener("click", () => { st.shown += PAGE; render(); });
  render();
})();
