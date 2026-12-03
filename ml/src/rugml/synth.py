"""Synthetic `rug-actuary-rows/v1` data with a known signal (tests and parity fixtures only; never real data).

Every pool has a latent risk u ~ N(0, 1). The true death probability of a row is
    sigmoid(base[h] + 1.6·dev_sold_frac' + 2.0·max_drawdown − 0.9·(reserve_t0_log − 4.5) + 0.8·u + offset[offset_h])
where dev_sold_frac' is dev_sold_frac with NaN read as 0.5. The other features are noise (some correlated with u).
"""

import math
from typing import Any

import numpy as np

from rugml import SEED
from rugml.dataset import F1_FEATURES, HEADS_H, HOUR, OFFSETS_H, window_end

T_START = 1_793_491_200  # 2026-11-01T00:00:00Z
HEAD_BASE = {24: -1.6, 72: -0.9, 168: -0.3}
OFFSET_EFFECT = {1: 0.3, 6: 0.15, 24: 0.0, 72: -0.2}
QUOTES = ("SOL", "USDC", "stock")


def true_logit(f: dict[str, float], u: float, h: int, offset_h: int) -> float:
    dsf = f["dev_sold_frac"]
    dsf = 0.5 if math.isnan(dsf) else dsf
    return (
        HEAD_BASE[h]
        + 1.6 * dsf
        + 2.0 * f["max_drawdown"]
        - 0.9 * (f["reserve_t0_log"] - 4.5)
        + 0.8 * u
        + OFFSET_EFFECT[offset_h]
    )


def _r6(x: float) -> float | None:
    if math.isnan(x):
        return None
    r = round(x, 6)
    return 0.0 if r == 0 else r


def _features(
    rng: np.random.Generator, created: int, t0: int, offset_h: int, dex: str, quote: str, u: float, has_token_info: bool
) -> dict[str, float]:
    nan = math.nan
    hour = (t0 % 86400) / 3600
    weekday = (t0 // 86400 + 3) % 7  # 1970-01-01 was a Thursday (3 = Thu with Mon = 0)
    dev_known = rng.random() < 0.85
    dev_buys = dev_known and rng.random() < 0.8
    dev_sells = int(rng.poisson(max(0.1, 1.5 + u))) if dev_known else 0
    reserve_log = 4.5 + 0.5 * rng.normal() - 0.25 * u
    vol6 = max(0.0, 4.0 + 0.7 * rng.normal() - 0.3 * u)
    trades6 = float(rng.poisson(200 * math.exp(-0.3 * u)))
    lp_complete = rng.random() < 0.95
    f: dict[str, float] = {
        "age_h": (t0 - created) / HOUR,
        "offset_bucket_1": float(offset_h == 1),
        "offset_bucket_6": float(offset_h == 6),
        "offset_bucket_24": float(offset_h == 24),
        "offset_bucket_72": float(offset_h == 72),
        "dex_pumpswap": float(dex == "pumpswap"),
        "dex_damm_v2": float(dex == "meteora-damm-v2"),
        "quote_sol": float(quote == "SOL"),
        "quote_usdc": float(quote == "USDC"),
        "quote_stock": float(quote == "stock"),
        "gt_category_pumpfun": float(dex == "pumpswap" and rng.random() < 0.9) if has_token_info else nan,
        "launchpad_details_present": float(rng.random() < 0.6) if has_token_info else nan,
        "hour_utc_sin": math.sin(2 * math.pi * hour / 24),
        "hour_utc_cos": math.cos(2 * math.pi * hour / 24),
        "is_weekend": float(weekday >= 5),
        "reserve_t0_log": reserve_log,
        "reserve_growth": 1.0
        if offset_h == 1
        else (math.exp(0.3 * rng.normal() - 0.1 * u) if rng.random() < 0.9 else nan),
        "lp_removed_usd_frac": float(np.clip(rng.beta(1, 8) + 0.05 * max(u, 0), 0, 1)) if lp_complete else nan,
        "lp_events_n": float(rng.poisson(3)) if lp_complete else nan,
        "vol_first_1h_log": max(0.0, 4.2 + 0.6 * rng.normal()),
        "vol_last_1h_log": max(0.0, vol6 - 0.7 + 0.3 * rng.normal()),
        "vol_last_6h_log": vol6,
        "trades_last_1h": float(rng.poisson(trades6 / 6 + 1)),
        "trades_last_6h": trades6,
        "buy_sell_ratio_6h": float(math.exp(0.3 * rng.normal() - 0.1 * u)),
        "net_flow_6h_frac": 0.2 * rng.normal() - 0.05 * u,
        "anomalous_frac": float(rng.beta(1, 30)),
        "uniq_traders_first_1h": float(rng.poisson(80)),
        "uniq_traders_6h": float(rng.poisson(60 * math.exp(-0.2 * u))),
        "top5_buyer_share": float(np.clip(rng.beta(2, 5) + 0.05 * u, 0, 1)),
        "new_buyer_rate_6h": float(rng.gamma(2.0, 3.0)),
        "dev_sold_frac": float(np.clip(1 / (1 + math.exp(-(u + rng.normal()))), 0, 1)) if dev_buys else nan,
        "dev_sell_usd_log": (max(0.0, 2.0 + u + rng.normal()) if dev_sells else 0.0) if dev_known else nan,
        "dev_sells_n": float(dev_sells) if dev_known else nan,
        "dev_first_sell_h": (float(min(72.0, rng.exponential(5))) if dev_sells else -1.0) if dev_known else nan,
        "ret_since_open": float(math.exp(0.8 * rng.normal() - 0.3 * u) - 1),
        "max_drawdown": float(np.clip(rng.beta(2, 4) + 0.1 * u, 0, 1)),
        "vol_realized_1h": float(rng.gamma(2.0, 0.01)) if rng.random() < 0.8 else nan,
        "minutes_since_last_trade": float(rng.exponential(3 * math.exp(0.3 * u))),
    }
    assert tuple(f) == F1_FEATURES
    return f


def generate(
    n_pools: int = 1500, days: int = 40, seed: int = SEED, unresolvable_rate: float = 0.02
) -> list[dict[str, Any]]:
    """Rows sorted by (pool_created_at, pool, offset_h, h). Deterministic for a given seed."""
    rng = np.random.default_rng(seed)
    rows: list[dict[str, Any]] = []
    created_all = np.sort(rng.integers(T_START, T_START + days * 86400, size=n_pools))
    for i, created_np in enumerate(created_all):
        created = int(created_np)
        pool = f"pool{i:05d}"
        dex = "pumpswap" if rng.random() < 0.7 else "meteora-damm-v2"
        quote = str(rng.choice(QUOTES, p=[0.8, 0.15, 0.05]))
        u = float(rng.normal())
        token_info_from = int(rng.choice([1, 6, 99], p=[0.85, 0.1, 0.05]))
        for offset_h in OFFSETS_H:
            if rng.random() > 0.75:
                continue
            t0 = created + offset_h * HOUR + int(rng.integers(0, 600))
            s = t0 + int(rng.integers(60, 1800))
            f = _features(rng, created, t0, offset_h, dex, quote, u, offset_h >= token_info_from)
            features = {k: _r6(v) for k, v in f.items()}
            # The label uses the same rounded values the model sees.
            rounded = {k: (math.nan if v is None else v) for k, v in features.items()}
            for h in HEADS_H:
                p = 1 / (1 + math.exp(-true_logit(rounded, u, h, offset_h)))
                dead = rng.random() < p
                unresolvable = rng.random() < unresolvable_rate
                status = "unresolvable" if unresolvable else ("dead" if dead else "alive")
                delisted = status == "dead" and rng.random() < 0.1
                loss = float(rng.beta(8, 1.5)) if dead else float(rng.beta(1, 6))
                rows.append(
                    {
                        "prediction_id": f"{pool}:{offset_h}:{h}",
                        "pool": pool,
                        "pool_created_at": created,
                        "dex": dex,
                        "quote": quote,
                        "offset_h": offset_h,
                        "t0": t0,
                        "h": h,
                        "s": s,
                        "e": window_end(s, h),
                        "status": status,
                        "death_reason": ("delisted" if delisted else "price") if status == "dead" else None,
                        "model": None,
                        "p_death": None,
                        "p_a": None,
                        "p_b": None,
                        "loss_frac": None if delisted or status == "unresolvable" else round(loss, 6),
                        "features": features,
                    }
                )
    return rows
