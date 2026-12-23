"""Server navbatidan yorliq pechati (📦 Mahsulot qo'shish boti bilan bog'lanish).

Server (Hetzner) yangi mahsulot / kirimdan keyin yorliq ishini navbatga qo'yadi.
Bu kompyuter har bir necha soniyada navbatni so'rab oladi, bot.py dagi print_product()
bilan chiqaradi va natijani serverga qaytaradi. Port ochish shart emas.

config.ini:
    [server]
    url = https://.../api/addbot-print
    token = (dashboard -> 📦 Mahsulot qo'shish -> 🖨 Yorliq pechati)
    interval = 3
"""
import logging
import threading
import time

import requests

log = logging.getLogger("server_queue")


def start(cfg, print_product, who="Mahsulot boti"):
    """config.ini da [server] url va token bo'lsa, orqa fonda ishga tushadi. Aks holda — hech narsa."""
    url = cfg.get("server", "url", fallback="").strip()
    token = cfg.get("server", "token", fallback="").strip()
    if not url or not token:
        return False
    interval = max(1, cfg.getint("server", "interval", fallback=3))
    t = threading.Thread(target=_loop, args=(url, token, interval, print_product, who), daemon=True)
    t.start()
    log.info("Server navbati yoqildi: har %d soniyada %s", interval, url)
    return True


def _loop(url, token, interval, print_product, who):
    s = requests.Session()
    s.headers.update({"X-Print-Token": token, "User-Agent": "bito-print-bot"})
    fails = 0
    while True:
        try:
            r = s.get(url, timeout=20)
            if r.status_code in (401, 403):
                if fails % 100 == 0:
                    log.warning("Server navbati: ruxsat yo'q (%s) — dashboarddagi token va rejimni tekshiring: %s",
                                r.status_code, r.text[:200])
                fails += 1
                time.sleep(30)
                continue
            r.raise_for_status()
            jobs = (r.json() or {}).get("jobs") or []
            if fails:
                log.info("Server navbati: aloqa tiklandi")
            fails = 0
            for job in jobs:
                _do(s, url, job, print_product, who)
        except Exception as e:  # internet uzilsa ham bot ishlayveradi
            if fails % 20 == 0:
                log.warning("Server navbati: %s", e)
            fails += 1
            time.sleep(min(60, interval * (1 + fails)))
            continue
        time.sleep(interval)


def _do(s, url, job, print_product, who):
    res = {"id": job.get("id"), "ok": False}
    try:
        info = print_product(job["pid"], int(job.get("copies") or 1), who) or {}
        res.update(ok=True, name=info.get("name") or job.get("name") or "")
        log.info("Server navbati: chiqarildi %s × %s", job.get("sku") or job.get("pid"), job.get("copies"))
    except Exception as e:
        res["error"] = str(e)[:300]
        log.warning("Server navbati: pechat xatosi %s: %s", job.get("sku") or job.get("pid"), e)
    for _ in range(3):
        try:
            s.post(url, json=res, timeout=20)
            return
        except Exception:
            time.sleep(3)
