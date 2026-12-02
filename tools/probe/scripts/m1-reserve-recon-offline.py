# M1 item 6, estimator B: y_i = y0 + F_i, x_i = x0 - B_i, y_i = p_i x_i  -> LS for (y0, x0) from trade flows.
# Usage: python3 -I m1-reserve-recon-offline.py <trades_cache.json> <out.json>   (cache written by m1-fetch-trades.ts)
import json, sys
SOL = "So11111111111111111111111111111111111111112"
d = json.load(open(sys.argv[1])); out = []
def lstsq2(A, b):
    s11 = sum(a[0]*a[0] for a in A); s12 = sum(a[0]*a[1] for a in A); s22 = sum(a[1]*a[1] for a in A)
    t1 = sum(a[0]*y for a, y in zip(A, b)); t2 = sum(a[1]*y for a, y in zip(A, b))
    det = s11*s22 - s12*s12
    return None if abs(det) < 1e-30 else ((t1*s22 - t2*s12)/det, (s11*t2 - s12*t1)/det)
for p in d:
    if p["trunc"]: continue
    pts = []
    for x in sorted(p["trades"], key=lambda x: x["bn"]):
        buy = x["k"] == "buy"
        if (x["fa"] if buy else x["ta"]) != SOL: continue
        q = float(x["fm"] if buy else x["tm"]); b = float(x["tm"] if buy else x["fm"])
        if b <= 0 or q <= 0: continue
        pts.append((q/b, q if buy else -q, b if buy else -b, float(x["pf"] if buy else x["pt"])))
    if len(pts) < 10: continue
    F = B = 0.0; A = []; r = []
    for pr, fq, bo, qu in pts:
        F += fq; B += bo; A.append((1.0, -pr)); r.append(-F - pr*B)
    z = lstsq2(A, r)
    if not z: continue
    y0, x0 = z; rec = 2*(y0+F)*pts[-1][3]; obs = p["obs"]["reserve"]
    out.append({"pool": p["id"], "n_trades": len(pts), "obs_reserve_usd": round(obs, 2), "rec_reserve_usd": round(rec, 2), "rel_err": round((rec-obs)/obs, 3), "y0_sol": round(y0, 2)})
json.dump(out, open(sys.argv[2], "w"), indent=0)
ae = sorted(abs(o["rel_err"]) for o in out); print(len(out), "median_abs_err", ae[len(ae)//2], "within15%", sum(a < .15 for a in ae), "within5%", sum(a < .05 for a in ae))
