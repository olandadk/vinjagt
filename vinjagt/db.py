"""SQLite-lager: produkter, prishistorik, sidestatus og eksterne vurderinger."""
from __future__ import annotations

import json
import sqlite3
import time
from datetime import date
from statistics import median

from .models import Wine

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS retailers(
  id TEXT PRIMARY KEY, name TEXT, url TEXT, platform TEXT, last_scan REAL, last_status TEXT,
  products INTEGER DEFAULT 0, wines INTEGER DEFAULT 0, error TEXT, duration REAL);
CREATE TABLE IF NOT EXISTS wines(
  id INTEGER PRIMARY KEY, retailer_id TEXT, url TEXT UNIQUE, name TEXT, producer TEXT, vintage INTEGER,
  volume_cl REAL, wine_type TEXT, country TEXT, in_stock INTEGER, price_1 REAL, price_6 REAL,
  before_price REAL, before_kind TEXT, critic TEXT, image TEXT, gtin TEXT, wine_key TEXT,
  first_seen REAL, last_seen REAL);
CREATE INDEX IF NOT EXISTS wines_ret ON wines(retailer_id);
CREATE INDEX IF NOT EXISTS wines_key ON wines(wine_key, vintage);
CREATE TABLE IF NOT EXISTS price_history(
  wine_id INTEGER, day TEXT, price_1 REAL, price_6 REAL, before_price REAL, PRIMARY KEY(wine_id, day));
CREATE TABLE IF NOT EXISTS pages(
  url TEXT PRIMARY KEY, retailer_id TEXT, last_fetched REAL, is_product INTEGER, status TEXT);
CREATE TABLE IF NOT EXISTS ext_ratings(
  source TEXT, ext_id TEXT, name TEXT, producer TEXT, vintage INTEGER, wine_type TEXT, rating REAL, scale REAL,
  count INTEGER, price REAL, url TEXT, wine_key TEXT, fetched REAL, PRIMARY KEY(source, ext_id, vintage));
CREATE INDEX IF NOT EXISTS ext_key ON ext_ratings(wine_key);
CREATE TABLE IF NOT EXISTS mail_links(
  url TEXT PRIMARY KEY, retailer_id TEXT, subject TEXT, received REAL, first_seen REAL);
CREATE TABLE IF NOT EXISTS mail_seen(
  message_id TEXT PRIMARY KEY, subject TEXT, received REAL, links INTEGER);
"""


def url_group(u: str) -> tuple:
    """Grupperer adresser efter form: (første mappe, dybde, filendelse)."""
    from urllib.parse import urlparse
    import re as _re
    path = urlparse(u).path
    segs = [s for s in path.split("/") if s]
    ext = _re.search(r"\.[a-z]{2,5}$", path)
    if len(segs) <= 1:
        return ("*", len(segs), ext.group(0) if ext else "")
    return (segs[0].lower(), len(segs), ext.group(0) if ext else "")


class DB:
    def __init__(self, path: str):
        self.c = sqlite3.connect(path, timeout=60, check_same_thread=False)
        self.c.row_factory = sqlite3.Row
        self._pending = 0
        self.c.executescript(SCHEMA)
        for table, col, typ in (("wines", "on_offer", "INTEGER DEFAULT 0"), ("wines", "grape", "TEXT"),
                                ("wines", "region", "TEXT"), ("retailers", "offer_pages", "TEXT"), ("retailers", "last_ok", "REAL"),
                                ("retailers", "offer_products", "INTEGER DEFAULT 0")):
            cols = {r[1] for r in self.c.execute(f"PRAGMA table_info({table})")}
            if col not in cols:
                self.c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {typ}")

    def commit(self):
        self.c.commit()

    # ---------------------------------------------- forhandlere
    def upsert_retailer(self, r: dict):
        self.c.execute(
            "INSERT INTO retailers(id,name,url,platform) VALUES(?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, "
            "platform=COALESCE(excluded.platform, retailers.platform)",
            (r["id"], r["name"], r["url"], r.get("platform")))

    def retailer(self, rid: str):
        return self.c.execute("SELECT * FROM retailers WHERE id=?", (rid,)).fetchone()

    def set_platform(self, rid: str, platform: str | None):
        self.c.execute("UPDATE retailers SET platform=? WHERE id=?", (platform, rid))

    def finish_scan(self, rid: str, status: str, products: int, wines: int, error: str | None, duration: float,
                    info: dict | None = None):
        info = info or {}
        if status == "ok":
            self.c.execute("UPDATE retailers SET last_scan=?, last_ok=?, last_status=?, products=?, wines=?, error=?, "
                           "duration=?, offer_pages=?, offer_products=? WHERE id=?",
                           (time.time(), time.time(), status, products, wines, error, duration,
                            json.dumps(info.get("offer_pages") or []), info.get("offer_products"), rid))
        else:
            # Fejl: behold tallene fra seneste vellykkede scanning – vinene vises stadig på siden
            self.c.execute("UPDATE retailers SET last_scan=?, last_status=?, error=?, duration=? WHERE id=?",
                           (time.time(), status, error, duration, rid))
        self.commit()

    def retailers(self):
        return [dict(r) for r in self.c.execute("SELECT * FROM retailers ORDER BY name")]

    # ---------------------------------------------- vine
    def save_wine(self, w: Wine, wine_key: str):
        now = time.time()
        row = self.c.execute("SELECT id FROM wines WHERE url=?", (w.url,)).fetchone()
        vals = (w.retailer_id, w.name, w.producer, w.vintage, w.volume_cl, w.wine_type, w.country, int(w.in_stock),
                w.price_1, w.price_6, w.before_price, w.before_kind, json.dumps(w.critic, ensure_ascii=False),
                w.image, w.gtin, wine_key, int(w.on_offer), w.grape, w.region, now)
        if row:
            wid = row["id"]
            self.c.execute("UPDATE wines SET retailer_id=?,name=?,producer=?,vintage=?,volume_cl=?,wine_type=?,country=?,"
                           "in_stock=?,price_1=?,price_6=?,before_price=?,before_kind=?,critic=?,image=?,gtin=?,wine_key=?,"
                           "on_offer=?,grape=?,region=?,last_seen=? WHERE id=?", vals + (wid,))
        else:
            cur = self.c.execute("INSERT INTO wines(retailer_id,name,producer,vintage,volume_cl,wine_type,country,in_stock,"
                                 "price_1,price_6,before_price,before_kind,critic,image,gtin,wine_key,on_offer,grape,region,last_seen,url,"
                                 "first_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", vals + (w.url, now))
            wid = cur.lastrowid
        self.c.execute("INSERT OR REPLACE INTO price_history(wine_id,day,price_1,price_6,before_price) VALUES(?,?,?,?,?)",
                       (wid, date.today().isoformat(), w.price_1, w.price_6, w.before_price))
        return wid

    def current_wines(self, max_age_days: float = 10, max_products_api: int | None = None):
        """Vine set inden for de sidste `max_age_days` dage.

        Shopify/WooCommerce-shops hentes helt hver nat. Gik seneste scanning godt og nåede hele kataloget,
        er en vin, der ikke kom med, udsolgt eller fjernet – så kræves det, at den blev set i den scanning.
        Generiske shops roteres over flere nætter og beholder de `max_age_days` dage."""
        cutoff = time.time() - max_age_days * 86400
        full_scan: dict[str, float] = {}
        for r in self.c.execute("SELECT id, platform, last_scan, duration, last_status, products FROM retailers"):
            if (r["platform"] in ("shopify", "woocommerce") and r["last_status"] == "ok" and r["last_scan"]
                    and (max_products_api is None or (r["products"] or 0) < max_products_api)):
                full_scan[r["id"]] = r["last_scan"] - (r["duration"] or 0) - 300
        return [dict(r) for r in self.c.execute("SELECT * FROM wines WHERE last_seen>=?", (cutoff,))
                if r["last_seen"] >= full_scan.get(r["retailer_id"], 0)]

    def history(self, wine_id: int, days: int = 120):
        return [dict(r) for r in self.c.execute(
            "SELECT day, price_1, price_6, before_price FROM price_history WHERE wine_id=? "
            "AND day >= date('now', ?) ORDER BY day", (wine_id, f"-{days} days"))]

    def price_series(self, wine_ids, days: int = 400, floor: float = 20.0) -> dict[int, list]:
        """Prisforløb pr. vin som knækpunkter: [[dag, pris, førpris], ...]. Kun dage hvor prisen eller førprisen
        ændrede sig kommer med, plus den sidste dag vinen blev set – så filen forbliver lille."""
        out: dict[int, list] = {}
        ids = sorted(set(wine_ids))
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            last: dict[int, list] = {}
            for wid, day, p, b in self.c.execute(
                    f"SELECT wine_id, day, price_1, before_price FROM price_history WHERE wine_id IN "
                    f"({','.join('?' * len(chunk))}) AND day >= date('now', ?) AND price_1 >= ? ORDER BY wine_id, day",
                    (*chunk, f"-{days} days", floor)):
                pts = out.setdefault(wid, [])
                b = b if b and b > p else None
                if pts and pts[-1][1] == p and pts[-1][2] == b:
                    last[wid] = [day, p, b]
                    continue
                if wid in last:  # afslut forrige periode på dens sidste dag
                    pts.append(last.pop(wid))
                pts.append([day, p, b])
            for wid, pt in last.items():
                out[wid].append(pt)
        return out

    def price_extremes(self, floor: float = 20.0) -> dict[int, dict]:
        """Laveste og højeste pris nogensinde set pr. vin (1 fl.), første dag og antal dage med pris."""
        return {r[0]: {"lo_all": r[1], "hi_all": r[2], "first": r[3], "days": r[4]} for r in self.c.execute(
            "SELECT wine_id, MIN(price_1), MAX(price_1), MIN(day), COUNT(*) FROM price_history WHERE price_1 >= ? "
            "GROUP BY wine_id", (floor,))}

    def history_summary(self, max_age_days: float = 10, days: int = 120) -> dict[int, dict]:
        """Prishistorik opsummeret pr. vin (kun vine set inden for `max_age_days`).

        Rækkerne læses én vin ad gangen i (wine_id, day)-orden, så hukommelsen ikke vokser med historikken
        – at holde alle rækker i hukommelsen kostede ca. 45 MB pr. 1.000 vine.
          n      dage med pris før i dag          med90  median af de seneste 90 af dem
          n30    heraf dage inden for 30 dage      min30  laveste pris inden for 30 dage
          lo90   laveste pris de sidste 90 dage (inkl. i dag)
          since  første dag i den nuværende periode med (højst) den nuværende pris
          weeks  laveste pris pr. uge, 13 uger, ældste først (None = ingen data)
          lo_all/hi_all/first/days  laveste/højeste pris nogensinde, første dag og antal dage (hele historikken)
        """
        today = date.today()
        cutoff = time.time() - max_age_days * 86400
        out: dict[int, dict] = {}
        cur_id, rows, cur_price = None, [], None

        def flush():
            if cur_id is None:
                return
            before = [(d, p) for d, p in rows if d < today]
            last90 = [p for _, p in before[-90:]]
            recent = [p for d, p in before if (today - d).days <= 30]
            weeks: list[float | None] = [None] * 13
            since = None
            for d, p in rows:
                w = (today - d).days // 7
                if w < 13:
                    i = 12 - w
                    weeks[i] = p if weeks[i] is None else min(weeks[i], p)
                if cur_price and p > cur_price * 1.005:
                    since = None  # prisen var højere – perioden med den nuværende pris starter senere
                elif since is None:
                    since = d
            out[cur_id] = {
                "n": len(before), "med90": median(last90) if last90 else None,
                "n30": len(recent), "min30": min(recent) if recent else None,
                "lo90": min((p for d, p in rows if (today - d).days <= 90), default=None),
                "since": (since or today).isoformat(), "weeks": weeks,
            }

        for wid, day, p, cur in self.c.execute(
                "SELECT h.wine_id, h.day, h.price_1, w.price_1 FROM price_history h JOIN wines w ON w.id = h.wine_id "
                "WHERE w.last_seen >= ? AND h.day >= date('now', ?) AND h.price_1 > 0 ORDER BY h.wine_id, h.day",
                (cutoff, f"-{days} days")):
            if wid != cur_id:
                flush()
                cur_id, rows, cur_price = wid, [], cur
            rows.append((date.fromisoformat(day), p))
        flush()
        for wid, x in self.price_extremes().items():
            if wid in out:
                out[wid].update(x)
        return out

    def set_wine_key(self, wid: int, key: str):
        self.c.execute("UPDATE wines SET wine_key=? WHERE id=?", (key, wid))

    # ---------------------------------------------- sider (generisk crawler)
    def page_order(self, rid: str, priority: list[str], urls: list[str]) -> list[str]:
        """Prioritet: tilbudssider -> aldrig hentet -> ældst hentet. Ikke-produkter springes over i 30 dage."""
        known = {r["url"]: dict(r) for r in self.c.execute(
            "SELECT url,last_fetched,is_product FROM pages WHERE retailer_id=?", (rid,))}
        now = time.time()

        def skip(u):
            k = known.get(u)
            return k is not None and k["is_product"] == 0 and now - (k["last_fetched"] or 0) < 30 * 86400

        # Lær af tidligere kørsler: hvilke slags adresser (første mappe + dybde) er produkter?
        stats: dict[tuple, list[int]] = {}
        for u, k in known.items():
            if k["is_product"] is None:
                continue
            st = stats.setdefault(url_group(u), [0, 0])
            st[0] += k["is_product"]
            st[1] += 1

        def rate(u):
            p, n = stats.get(url_group(u), (0, 0))
            return (p + 1) / (n + 2)

        def dead_group(u):  # mange forsøg og aldrig et produkt – ellers kommer de bare sidst i køen
            p, n = stats.get(url_group(u), (0, 0))
            return n >= 60 and p == 0

        pri = [u for u in dict.fromkeys(priority) if not skip(u)]
        pset = set(pri)
        rest = [u for u in dict.fromkeys(urls) if u not in pset and not skip(u) and not dead_group(u)]
        rest.sort(key=lambda u: (-round(rate(u), 1), known.get(u, {}).get("last_fetched") or 0))
        return pri + rest

    # ---------------------------------------------- nyhedsbreve
    def mail_seen_ids(self) -> set[str]:
        return {r[0] for r in self.c.execute("SELECT message_id FROM mail_seen")}

    def mark_mail_seen(self, mid: str, subject: str, received: float, links: int):
        self.c.execute("INSERT OR REPLACE INTO mail_seen VALUES(?,?,?,?)", (mid, subject, received, links))

    def save_mail_link(self, url: str, rid: str, subject: str, received: float):
        self.c.execute("INSERT INTO mail_links(url,retailer_id,subject,received,first_seen) VALUES(?,?,?,?,?) "
                       "ON CONFLICT(url) DO UPDATE SET subject=excluded.subject, received=MAX(received, excluded.received)",
                       (url, rid, subject, received, time.time()))

    def clean_mail_links(self, clean, is_junk):
        """Ryd op i tidligere gemte links: fjern sporingsparametre, billeder og ikke-vinsider."""
        for row in list(self.c.execute("SELECT * FROM mail_links")):
            u = row["url"]
            if is_junk(u):
                self.c.execute("DELETE FROM mail_links WHERE url=?", (u,))
                continue
            cu = clean(u)
            if cu != u:
                self.c.execute("DELETE FROM mail_links WHERE url=?", (u,))
                self.c.execute("INSERT OR IGNORE INTO mail_links VALUES(?,?,?,?,?)",
                               (cu, row["retailer_id"], row["subject"], row["received"], row["first_seen"]))
        self.commit()

    def mail_links(self, days: float = 14) -> list[dict]:
        cutoff = time.time() - days * 86400
        return [dict(r) for r in self.c.execute("SELECT * FROM mail_links WHERE received>=? ORDER BY received DESC", (cutoff,))]

    def known_non_products(self, rid: str) -> set[str]:
        return {r[0] for r in self.c.execute("SELECT url FROM pages WHERE retailer_id=? AND is_product=0", (rid,))}

    def mark_page(self, url: str, rid: str, is_product, status: str):
        try:
            self.c.execute("INSERT OR REPLACE INTO pages(url,retailer_id,last_fetched,is_product,status) VALUES(?,?,?,?,?)",
                           (url, rid, time.time(), None if is_product is None else int(is_product), status))
            self._pending += 1
            if self._pending >= 25:  # gem løbende, så databasen ikke holdes låst under en hel scanning
                self.c.commit()
                self._pending = 0
        except sqlite3.OperationalError as e:  # fx 'database is locked' – sidestatus er ikke kritisk
            import logging
            logging.getLogger(__name__).warning("Kunne ikke gemme sidestatus for %s: %s", url, e)

    # ---------------------------------------------- eksterne vurderinger
    def save_ext(self, source: str, ext_id: str, name: str, producer: str | None, vintage: int | None,
                 wine_type: str | None, rating: float, scale: float, count: int | None, price: float | None,
                 url: str | None, wine_key: str):
        self.c.execute("INSERT OR REPLACE INTO ext_ratings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (source, ext_id, name, producer, vintage or 0, wine_type, rating, scale, count, price, url,
                        wine_key, time.time()))

    def ext_ratings(self, max_age_days: float = 120):
        cutoff = time.time() - max_age_days * 86400
        return [dict(r) for r in self.c.execute("SELECT * FROM ext_ratings WHERE fetched>=?", (cutoff,))]
