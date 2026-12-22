#!/usr/bin/env python3
# satlog.py - satellite cloud by distance toward the sun, read from the sat-archive branch (research only; changes no app).
#
#   python3 -I satlog.py day [--date YYYY-MM-DD] [--archive DIR] [--cams cams.json] [--out FILE]
#       One record per camera and for home: the sun's azimuth, and for the scans nearest event -30, 0 and +30 minutes the
#       high cloud and low/mid cloud at 0..240 km along the sun's line. --date is the LOCAL date of each place (default: the
#       local date of "12 hours ago", so a run in the small hours covers the day that just ended everywhere in the lower 48).
#   python3 -I satlog.py ratings FILE.json [--archive DIR] [--md]
#       FILE is the Worker's /ratings answer ({"ratings": [...]}) or a plain list of {lat, lon, eventIso, tz, mode, band}.
#       Prints one record per rating (JSON lines, or a markdown table with --md): by-distance numbers from the scans nearest the event.
#   python3 -I satlog.py one LAT LON EVENT_LOCAL_ISO TZ sunrise|sunset [--archive DIR]
#       Same for a single place and event (for example a home rating made in chat).
#
# Scans: --archive DIR is a checkout of the sat-archive branch (DIR/YYYY-MM-DD/HHMM.json.gz). Without it the scans are read over
# the network from the test repo's sat-archive branch (GitHub API listing, then raw.githubusercontent.com).
# Numbers match the app: high = max(high, top); low/mid = max(low, mid) as read (the app hides low/mid under a solid high layer:
# high >= 90 and low/mid >= 60; apply that rule when comparing). null = no data there. The archive keeps 14 days.
import sys, os, re, json, gzip, math, base64, argparse, urllib.request, datetime as dt
from zoneinfo import ZoneInfo

REPO = "JohnstonAerial/afterglow-test"
KM = [0, 40, 80, 120, 160, 200, 240]          # 240 km is about 150 miles
OFFS = [-30, 0, 30]                            # minutes from the event
UA = {"User-Agent": "afterglow-satlog"}

def get(url, timeout=30):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout).read()

# ---- sun (same NOAA equations as camcheck.py) ----
def sun_event(lat, lon, day, event):
    n = day.timetuple().tm_yday
    g = 2 * math.pi / 365 * (n - 1)
    eqt = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g) - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    decl = 0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g) - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g)
    la = math.radians(lat)
    ha = math.degrees(math.acos(math.cos(math.radians(90.833)) / (math.cos(la) * math.cos(decl)) - math.tan(la) * math.tan(decl)))
    mins = 720 - 4 * (lon + (ha if event == "sunrise" else -ha)) - eqt
    t = dt.datetime(day.year, day.month, day.day, tzinfo=dt.timezone.utc) + dt.timedelta(minutes=mins)
    az = math.degrees(math.acos((math.sin(decl) - math.sin(la) * math.cos(math.radians(90.833))) / (math.cos(la) * math.sin(math.radians(90.833)))))
    return t, (360 - az if event == "sunset" else az)

def project(lat, lon, az, km):
    b = math.radians(az); p1 = math.radians(lat); l1 = math.radians(lon); d = km / 6371
    p2 = math.asin(math.sin(p1) * math.cos(d) + math.cos(p1) * math.sin(d) * math.cos(b))
    l2 = l1 + math.atan2(math.sin(b) * math.sin(d) * math.cos(p1), math.cos(d) - math.sin(p1) * math.sin(p2))
    return math.degrees(p2), math.degrees(l2)

# ---- scan access ----
_cache = {}
def day_list(archive, day):
    """Sorted [(datetime UTC, name)] of the scans archived for a UTC date."""
    key = (archive, day)
    if key in _cache: return _cache[key]
    names = []
    try:
        if archive:
            names = os.listdir(os.path.join(archive, day))
        else:
            j = json.loads(get(f"https://api.github.com/repos/{REPO}/contents/{day}?ref=sat-archive"))
            names = [x["name"] for x in j]
    except Exception:
        names = []
    out = []
    for n in names:
        m = re.match(r"(\d{2})(\d{2})\.json\.gz$", n)
        if m: out.append((dt.datetime.fromisoformat(day).replace(hour=int(m[1]), minute=int(m[2]), tzinfo=dt.timezone.utc), n))
    _cache[key] = sorted(out)
    return _cache[key]

def load_scan(archive, day, name):
    key = ("scan", archive, day, name)
    if key in _cache: return _cache[key]
    raw = open(os.path.join(archive, day, name), "rb").read() if archive else get(f"https://raw.githubusercontent.com/{REPO}/sat-archive/{day}/{name}")
    j = json.loads(gzip.decompress(raw))
    L = {k: base64.b64decode(v) for k, v in j["layers"].items()}
    _cache[key] = (j, L)
    return _cache[key]

def nearest_scan(archive, when, max_gap=20):
    """The archived scan closest to `when` (UTC). Returns (json, layers, gap_minutes) or None when none is within max_gap minutes."""
    cands = []
    for d in {(when - dt.timedelta(minutes=max_gap)).date(), when.date(), (when + dt.timedelta(minutes=max_gap)).date()}:
        for t, n in day_list(archive, d.isoformat()): cands.append((abs((t - when).total_seconds()) / 60, d.isoformat(), n))
    if not cands: return None
    gap, day, name = min(cands)
    if gap > max_gap: return None
    try:
        j, L = load_scan(archive, day, name)
    except Exception:
        return None
    return j, L, round((dt.datetime.fromisoformat(j["scan"].replace("Z", "+00:00")) - when).total_seconds() / 60)

def sample(scan, lat, lon, az):
    j, L = scan[0], scan[1]; g = j["grid"]; hi = []; lm = []
    for km in KM:
        la, lo = (lat, lon) if km == 0 else project(lat, lon, az, km)
        i = int((la - g["lat0"]) // g["step"]); k = int((lo - g["lon0"]) // g["step"])
        v = None
        if 0 <= i < g["nlat"] and 0 <= k < g["nlon"]:
            n = i * g["nlon"] + k; v = {x: L[x][n] for x in L}
            if 255 in v.values(): v = None
        hi.append(None if v is None else max(v["high"], v["top"])); lm.append(None if v is None else max(v["low"], v["mid"]))
    return hi, lm

def record(archive, lat, lon, ev_utc, az):
    """Scans nearest event -30, 0 and +30 minutes; one entry per distinct scan."""
    out = []; seen = set()
    for off in OFFS:
        s = nearest_scan(archive, ev_utc + dt.timedelta(minutes=off))
        if not s or s[0]["scan"] in seen: continue
        seen.add(s[0]["scan"])
        hi, lm = sample(s, lat, lon, az)
        out.append({"off": off, "scan": s[0]["scan"], "min_vs_event": s[2], "high": hi, "lowmid": lm})
    return out

def cmd_day(a):
    cams = json.load(open(a.cams)); now = dt.datetime.now(dt.timezone.utc); res = {}
    for c in cams:
        tz = ZoneInfo(c["tz"])
        day = dt.date.fromisoformat(a.date) if a.date else (now - dt.timedelta(hours=12)).astimezone(tz).date()
        ev, az = sun_event(c["lat"], c["lon"], day, c["event"])
        res[c["id"]] = {"date": day.isoformat(), "event": c["event"], "ev_utc": ev.strftime("%Y-%m-%dT%H:%MZ"), "az": round(az), "scans": record(a.archive, c["lat"], c["lon"], ev, az)}
    doc = {"v": 1, "made": now.strftime("%Y-%m-%dT%H:%MZ"), "km": KM, "note": "high = max(high, top); lowmid = max(low, mid) as read (null = no data). Scans nearest event -30, 0, +30 min; off = the minutes asked for, min_vs_event = the scan's own time minus the event.", "cams": res}
    s = json.dumps(doc, separators=(",", ":"))
    if a.out: open(a.out, "w").write(s)
    miss = [k for k, v in res.items() if not v["scans"]]
    print(f"{len(res)} places, {sum(len(v['scans']) for v in res.values())} scan readings, {len(s)} bytes; no scan for {len(miss)}: {', '.join(miss[:12])}")

def one(a, lat, lon, ev_local, tz, mode, extra=None):
    ev_l = dt.datetime.fromisoformat(ev_local[:16]).replace(tzinfo=ZoneInfo(tz or "UTC")) if tz else dt.datetime.fromisoformat(ev_local[:16]).replace(tzinfo=dt.timezone.utc)
    ev = ev_l.astimezone(dt.timezone.utc)
    _, az = sun_event(lat, lon, ev_l.date(), "sunrise" if mode in ("morning", "sunrise") else "sunset")
    r = {"lat": lat, "lon": lon, "event_utc": ev.strftime("%Y-%m-%dT%H:%MZ"), "az": round(az), "scans": record(a.archive, lat, lon, ev, az)}
    if extra: r.update(extra)
    return r

def cmd_ratings(a):
    d = json.load(open(a.file)); rows = d["ratings"] if isinstance(d, dict) else d; out = []
    for x in rows:
        try:
            out.append(one(a, x["lat"], x["lon"], x["eventIso"], x.get("tz"), x["mode"], {"band": x.get("band"), "v": x.get("v")}))
        except Exception as e:
            out.append({"error": str(e)[:80], "eventIso": x.get("eventIso")})
    if a.md:
        print("| Event (UTC) | Place | Band | Scan vs event (min) | High by km | Low/mid by km |\n|---|---|---|---|---|---|")
        for r in out:
            if "error" in r: print(f"| {r.get('eventIso')} | error: {r['error']} | | | | |"); continue
            s = next((q for q in r["scans"] if q["off"] == 0), r["scans"][0] if r["scans"] else None)
            f = lambda L: " ".join(f"{k}:{'-' if v is None else v}" for k, v in zip(KM, L))
            print(f"| {r['event_utc']} | {r['lat']:.2f}, {r['lon']:.2f} | {r.get('band','')} | {s['min_vs_event'] if s else 'no scan'} | {f(s['high']) if s else ''} | {f(s['lowmid']) if s else ''} |")
    else:
        for r in out: print(json.dumps(r, separators=(",", ":")))

if __name__ == "__main__":
    p = argparse.ArgumentParser(); sub = p.add_subparsers(dest="cmd", required=True)
    for n in ("day", "ratings", "one"): s = sub.add_parser(n); s.add_argument("--archive")
    sub.choices["day"].add_argument("--date"); sub.choices["day"].add_argument("--cams", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "cams.json")); sub.choices["day"].add_argument("--out")
    sub.choices["ratings"].add_argument("file"); sub.choices["ratings"].add_argument("--md", action="store_true")
    for k in ("lat", "lon", "event", "tz", "mode"): sub.choices["one"].add_argument(k)
    a = p.parse_args()
    if a.cmd == "day": cmd_day(a)
    elif a.cmd == "ratings": cmd_ratings(a)
    else: print(json.dumps(one(a, float(a.lat), float(a.lon), a.event, a.tz, a.mode), separators=(",", ":")))
