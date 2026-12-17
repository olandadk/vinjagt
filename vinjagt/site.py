"""Bygger den statiske hjemmeside: kopierer web/ og skriver data/*.json."""
from __future__ import annotations

import glob
import json
import logging
import os
import shutil
import time
from datetime import datetime

from .config import ROOT
from .matching import group_wines
from .scoring import evaluate

log = logging.getLogger(__name__)


def _iso(ts):
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="minutes") if ts else None


def build(db, cfg: dict, retailers_cfg: list[dict]) -> dict:
    t0 = time.time()
    from .models import revalidate
    wines = revalidate(db.current_wines(max_products_api=int(cfg["max_products_api"])))
    groups = group_wines(wines)
    history = db.history_summary()
    ext = db.ext_ratings()
    rmap = {r["id"]: r for r in retailers_cfg}
    deals, stats = evaluate(wines, groups, history, ext, rmap, cfg["scoring"])
    deals = deals[: int(cfg["site"]["max_deals"])]
    historik = _price_history(db, deals, wines, groups)
    from .platforms.generic import url_key
    mail_subjects = {url_key(m["url"]): m["subject"] for m in db.mail_links(float((cfg.get("mail") or {}).get("keep_days", 14)))}
    for d in deals:
        subj = mail_subjects.get(url_key(d["u"]))
        if subj is not None:
            d["fl"].insert(0, "fra nyhedsbrev")
            d["ml"] = subj

    # forhandleroversigt
    db_r = {r["id"]: r for r in db.retailers()}
    deal_count: dict[str, int] = {}
    for d in deals:
        if not d.get("of"):
            continue
        deal_count[d["r"]] = deal_count.get(d["r"], 0) + 1
    shops = []
    for r in retailers_cfg:
        x = db_r.get(r["id"], {})
        shops.append({
            "id": r["id"], "name": r["name"], "url": r["url"], "city": r.get("city"), "note": r.get("note"),
            "foreign": bool(r.get("foreign")), "currency": r.get("currency") or "DKK",
            "enabled": r.get("enabled", True), "platform": x.get("platform") or r.get("platform"),
            "last_scan": _iso(x.get("last_scan")), "last_ok": _iso(x.get("last_ok")), "status": x.get("last_status") or ("deaktiveret" if not r.get("enabled", True) else "ikke scannet"),
            "products": x.get("products") or 0, "wines": x.get("wines") or 0, "deals": deal_count.get(r["id"], 0),
            "error": x.get("error"), "offer_products": x.get("offer_products") or 0,
            "offer_pages": json.loads(x.get("offer_pages") or "[]"),
            "shipping": r.get("shipping"), "free_shipping_over": r.get("free_shipping_over"),
        })

    # kvalitetskilder: hvor mange vine og tilbud hver kilde vurderer
    in_deals: dict[tuple, int] = {}
    for d in deals:
        for r in {(r["s"], bool(r.get("own"))) for r in d["rt"]}:
            in_deals[r] = in_deals.get(r, 0) + 1
    kal = stats.get("kalibrering") or {}
    sources = sorted(({**k, "tilbud": in_deals.get((k["s"], k["own"]), 0),
                       "kal": (kal.get(k["s"]) or {}).get("offset")} for k in stats.pop("kilder", [])),
                     key=lambda k: (-k["vine"], k["s"]))
    rcfg = cfg.get("ratings") or {}
    csv_dir = rcfg.get("csv_dir") or ""
    vivino_on = bool((rcfg.get("vivino") or {}).get("enabled"))
    vivino_status = {"status": "slået fra"}
    if vivino_on:
        try:
            with open(os.path.join(cfg["data_dir"], "vivino_status.json"), encoding="utf-8") as f:
                st = json.load(f)
            vivino_status = {"status": st.get("status"), "detail": st.get("detail"), "saved": st.get("saved"),
                             "time": _iso(st.get("time"))}
        except (OSError, ValueError):
            vivino_status = {"status": "ikke hentet endnu"}
    kilder = {"sources": sources, "vivino": vivino_on, "vivino_status": vivino_status,
              "csv_files": len(glob.glob(os.path.join(csv_dir, "*.csv"))) if csv_dir else 0,
              "min_vivino_ratings": int((cfg["scoring"] or {}).get("min_vivino_ratings", 25))}

    site = cfg["site_dir"]
    web = os.path.join(ROOT, "web")
    os.makedirs(site, exist_ok=True)
    shutil.copytree(web, site, dirs_exist_ok=True)
    os.makedirs(os.path.join(site, "data"), exist_ok=True)
    meta = {
        "generated": _iso(time.time()), "title": cfg["site"]["title"], "subtitle": cfg["site"]["subtitle"],
        "stats": stats, "shops": len([s for s in shops if s["enabled"]]),
        "sources": sorted({r["s"] for d in deals for r in d["rt"]}),
    }
    _dump(os.path.join(site, "data", "deals.json"), deals)
    _dump(os.path.join(site, "data", "retailers.json"), shops)
    _dump(os.path.join(site, "data", "meta.json"), meta)
    _dump(os.path.join(site, "data", "kilder.json"), kilder)
    _dump(os.path.join(site, "data", "historik.json"), historik)
    log.info("Side bygget: %d tilbud ud af %d vine på %.1fs", len(deals), stats.get("vine", 0), time.time() - t0)
    return meta


def _price_history(db, deals: list[dict], wines: list[dict], groups: dict[int, int]) -> dict:
    """Prisforløb for tilbudenes vine – samme vin hos alle forhandlere – til grafen på siden (hentes først,
    når man åbner den). Tilføjer laveste pris nogensinde set (le/lr/ld) og første dag med data (hs) til tilbuddet."""
    by_id = {w["id"]: w for w in wines}
    members: dict[int, list[int]] = {}
    for wid, gid in groups.items():
        members.setdefault(gid, []).append(wid)
    gids = {d["g"] for d in deals}
    series = db.price_series([wid for g in gids for wid in members.get(g, [g])])
    out: dict[str, list] = {}
    for g in gids:
        rows = [{"r": by_id[wid]["retailer_id"], "id": wid, "s": series[wid]}
                for wid in members.get(g, [g]) if wid in by_id and series.get(wid)]
        if rows:
            out[str(g)] = rows
    for d in deals:
        rows = out.get(str(d["g"])) or []
        pts = [(p, day, x["r"]) for x in rows for day, p, _b in x["s"]]
        if pts:
            p, day, r = min(pts, key=lambda t: (t[0], t[1]))
            d.update(le=p, ld=day, lr=r, hs=min(day for _, day, _ in pts))
    return out


def _dump(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)
