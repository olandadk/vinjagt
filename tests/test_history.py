import json
from datetime import date, timedelta

from vinjagt.db import DB
from vinjagt.scoring import evaluate


def _day(n):
    return (date.today() - timedelta(days=n)).isoformat()


def test_price_series_and_never_seen_before_price(tmp_path):
    db = DB(str(tmp_path / "t.sqlite"))
    db.c.execute("INSERT INTO wines(id, retailer_id, url, name, in_stock, price_1, before_price, last_seen) "
                 "VALUES(1,'a','u1','Vin',1,149,299,strftime('%s','now'))")
    # 60 dage til 199 kr., så tilbud til 149 kr. de sidste 5 dage – med en "førpris" på 299 kr.
    for n in range(60, 0, -1):
        p, b = (199, None) if n > 5 else (149, 299)
        db.c.execute("INSERT INTO price_history VALUES(1,?,?,NULL,?)", (_day(n), p, b))
    db.c.execute("INSERT INTO price_history VALUES(1,?,5,NULL,NULL)", (_day(70),))  # fejlaflæst pris ignoreres
    db.commit()
    s = db.price_series([1])[1]
    assert [x[1:] for x in s] == [[199, None], [199, None], [149, 299], [149, 299]]
    assert s[0][0] == _day(60) and s[1][0] == _day(6) and s[2][0] == _day(5)
    h = db.history_summary()
    assert h[1]["lo_all"] == 149 and h[1]["hi_all"] == 199 and h[1]["first"] == _day(60)
    w = {"id": 1, "name": "Vin", "retailer_id": "a", "url": "u1", "in_stock": 1, "price_1": 149, "price_6": None,
         "before_price": 299, "before_kind": "førpris", "critic": json.dumps([])}
    deals, _ = evaluate([w], {}, h, [], {"a": {}}, {"min_discount": 0.0, "min_value_points": -99})
    assert "førpris aldrig set" in deals[0]["fl"]
