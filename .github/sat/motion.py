"""High-cloud movement (test copy). Compares three scans about 30 minutes apart.

Grids are 2-D arrays (lat from south, lon from west) of high-cloud percent, NaN = no data.
For every point on a coarse 2 degree lattice an 8 degree window is matched against the
scan 30 minutes earlier. A vector is kept only when both 30-minute steps agree.
"""
import math
import numpy as np

HALF = 16        # window half-width in 0.25 degree cells (8 degrees across)
MAX_KMH = 200.0
MIN_CORR = 0.6
EVERY = 8        # lattice spacing in cells (2 degrees)


def _corr(a, b):
    ok = np.isfinite(a) & np.isfinite(b)
    if ok.sum() < a.size * 0.7:
        return -1.0
    x = a[ok] - a[ok].mean(); y = b[ok] - b[ok].mean()
    d = math.sqrt(float((x * x).sum()) * float((y * y).sum()))
    return float((x * y).sum()) / d if d > 0 else -1.0


def _peak(c_lo, c_mid, c_hi):
    d = c_lo - 2 * c_mid + c_hi
    return 0.0 if d >= 0 else max(-0.5, min(0.5, 0.5 * (c_lo - c_hi) / d))


def _step(prev, cur, i, j, hours, lat, step):
    """(east km/h, north km/h) of the cloud in the window at cell (i, j), or None."""
    w = cur[i - HALF:i + HALF, j - HALF:j + HALF]
    ok = w[np.isfinite(w)]
    if ok.size < w.size * 0.7 or ok.std() < 15:      # needs edges to follow: not all clear, not solid
        return None
    dy_km = step * 111.32; dx_km = dy_km * math.cos(math.radians(lat))
    ri = int(math.ceil(MAX_KMH * hours / dy_km)); rj = int(math.ceil(MAX_KMH * hours / dx_km))
    if i - HALF - ri < 0 or j - HALF - rj < 0 or i + HALF + ri > cur.shape[0] or j + HALF + rj > cur.shape[1]:
        return None
    c = np.full((2 * ri + 1, 2 * rj + 1), -1.0)
    for di in range(-ri, ri + 1):
        for dj in range(-rj, rj + 1):   # cloud moved (di, dj): it was at this offset back in the earlier scan
            c[di + ri, dj + rj] = _corr(w, prev[i - HALF - di:i + HALF - di, j - HALF - dj:j + HALF - dj])
    a, b = np.unravel_index(np.argmax(c), c.shape)
    if c[a, b] < MIN_CORR or a in (0, 2 * ri) or b in (0, 2 * rj):
        return None
    fi = a - ri + _peak(c[a - 1, b], c[a, b], c[a + 1, b])
    fj = b - rj + _peak(c[a, b - 1], c[a, b], c[a, b + 1])
    return fj * dx_km / hours, fi * dy_km / hours


def motion(g60, g30, g0, hours1, hours2, lat0, lon0, step):
    nlat, nlon = g0.shape
    rows = range(EVERY // 2, nlat, EVERY); cols = range(EVERY // 2, nlon, EVERY)
    uv = []
    for i in rows:
        lat = lat0 + (i + 0.5) * step
        for j in cols:
            v = None
            if HALF <= i <= nlat - HALF and HALF <= j <= nlon - HALF:
                b = _step(g30, g0, i, j, hours2, lat, step)
                a = _step(g60, g30, i, j, hours1, lat, step) if b else None
                if a and b and math.hypot(a[0] - b[0], a[1] - b[1]) <= max(25.0, 0.4 * math.hypot(*b)):
                    v = [round((a[0] + b[0]) / 2), round((a[1] + b[1]) / 2)]
            uv.append(v)
    return {"lat0": lat0 + (EVERY // 2 + 0.5) * step, "lon0": lon0 + (EVERY // 2 + 0.5) * step,
            "step": EVERY * step, "nlat": len(rows), "nlon": len(cols), "uv": uv}
