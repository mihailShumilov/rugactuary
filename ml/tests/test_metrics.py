import itertools

import numpy as np
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score

from rugml.calibrate import Isotonic, check_isotonic, fit_isotonic, isotonic_eval
from rugml.metrics import auc, brier, ece, equal_mass_bins, pool_bootstrap, sample_check
from rugml.metrics import log_loss as our_log_loss


def test_point_metrics_match_sklearn() -> None:
    rng = np.random.default_rng(1)
    p = np.round(rng.random(500), 2)  # many ties
    y = (rng.random(500) < p).astype(np.float64)
    assert abs(brier(p, y) - brier_score_loss(y, p)) < 1e-15
    assert abs(auc(p, y) - roc_auc_score(y, p)) < 1e-12
    q = np.clip(p, 1e-6, 1 - 1e-6)
    assert abs(our_log_loss(p, y) - log_loss(y, q)) < 1e-12
    assert np.isnan(auc(p, np.zeros(500)))


def test_ece_equal_mass_bins_ties_by_id() -> None:
    p = np.array([0.5] * 7 + [0.1] * 4)
    y = np.array([1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0], dtype=np.float64)
    ids = [f"id{i:02d}" for i in range(11)]
    bins = equal_mass_bins(p, y, ids)
    assert [b.n for b in bins] == [2] + [1] * 9
    assert sum(b.n for b in bins) == 11
    # The first bin holds the two lowest ids among p = 0.1 (id07, id08): both dead.
    assert bins[0].mean_y == 1.0
    reversed_ids = ids[::-1]
    assert equal_mass_bins(p, y, reversed_ids)[0].mean_y == 0.0  # ties really are broken by id
    assert ece(p, y, ids) >= 0


def test_pool_bootstrap_is_seeded_and_groups_pools() -> None:
    pools = [f"p{i // 3}" for i in range(300)]
    v = np.arange(300, dtype=np.float64)
    a = pool_bootstrap(pools, lambda idx: float(np.mean(v[idx])), n_boot=200)
    b = pool_bootstrap(pools, lambda idx: float(np.mean(v[idx])), n_boot=200)
    assert a == b and a["lo"] < 149.5 < a["hi"]
    sizes: list[int] = []
    pool_bootstrap(pools, lambda idx: float(sizes.append(len(idx)) or 0), n_boot=20)
    assert all(s % 3 == 0 for s in sizes)


def test_min_sample() -> None:
    y = np.array([1.0] * 20 + [0.0] * 180)
    assert sample_check(y, [f"p{i // 2}" for i in range(200)])["sufficient"]
    assert not sample_check(y, [f"p{i // 3}" for i in range(200)])["sufficient"]  # 67 pools


def test_isotonic_fit_and_eval() -> None:
    rng = np.random.default_rng(2)
    p = rng.random(400)
    y = (rng.random(400) < p).astype(np.int8)
    c = fit_isotonic(p, y)
    check_isotonic(c)
    one: Isotonic = {"kind": "isotonic", "x": [0.3], "y": [0.4]}
    assert isotonic_eval(one, 0.9) == 0.4
    xs = np.linspace(-0.1, 1.1, 101)
    vals = [isotonic_eval(c, float(x)) for x in xs]
    assert all(b >= a for a, b in itertools.pairwise(vals))
    assert vals[0] == c["y"][0] and vals[-1] == c["y"][-1]
