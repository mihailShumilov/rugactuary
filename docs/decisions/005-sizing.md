# ADR 005 — Sizing: expected loss over both outcomes

Date: 2026-12-03. Status: accepted. Basis: BUILD_SPEC §7.8–§7.10, protocol P1 §3, model-critic review of
`feat/core-math`.

## Context

The first sizing formula, `EL(S) = S·(p·LGD + (1−p)·Ls + slip_in(S) + slip_out_dead(S))`, was not an expectation:
the exit at the collapse threshold entered with weight 1 instead of p, it was charged on the full notional S
although a dead position is worth S·(1−LGD), and a surviving position paid no exit cost at all. `Tail(S)` ignored
the exit entirely.

## Decision

With `Ls⁺ = max(Ls, 0)`:

```
H(S)    = S·(1 − slip_in(S))
EL(S)   = S·[ slip_in(S) + (1 − slip_in(S))·( p·(LGD + (1−LGD)·slip_out_dead(H·(1−LGD)))
                                         + (1−p)·(Ls⁺ + (1−Ls⁺)·slip_out(H·(1−Ls⁺))) ) ]
Tail(S) = S·[ slip_in(S) + (1 − slip_in(S))·( LGD_p90 + (1−LGD_p90)·slip_out_dead(H·(1−LGD_p90)) ) ]
```

- Losses compound (3 Dec revision): entry slippage shrinks the value held to H; price loss and exit slippage apply
  to H. So EL(S) ≤ S and Tail(S) ≤ S (the earlier additive form let Tail exceed S at LGD_p90 = 1).
- `slip_in`, `slip_out` are constant-product slippage at `reserve_t0`; `slip_out_dead` at the collapse threshold
  `reserve_t0 × 0.15` (the L1 liquidity-collapse fraction). Reserves are split half/half between the two sides.
- Pool fee: `pool_fee_percentage`; when null, the declared DEX default (PumpSwap 0.25%, Meteora DAMM v2 1%), with a
  `feeAssumed` flag for the UI.
- `S* = max S ∈ [0, S_cap]` with `EL(S) ≤ B`, by fixed-step bisection, rounded down to cents; `S* = 0` when
  `EL(S_min = $1) > B`.

Properties (fast-check tests in `packages/core/src/sizing.test.ts`): EL non-decreasing in S, LGD and p; S*
non-decreasing in B and reserve, non-increasing in p, ≤ S_cap; Tail ≥ EL (see the loss-ordering rule below).

**Loss ordering is enforced, not assumed** (model-critic re-review). Cohort tables can come out with LGD < Ls⁺ or
LGD_p90 < LGD in thin cells. Sizing uses `LGD_eff = max(LGD, Ls⁺)` in EL and `LGD_p90_eff = max(LGD_p90, LGD_eff)`
in Tail, and returns `lossesAdjusted = true` when either was raised. With this, EL is non-decreasing in p and
Tail ≥ EL for any LGD, LGD_p90 and Ls; both are unconditional property tests.

**One UI entry point.** `sizeFromPrediction(prediction, market)` is the only sizing call the UI may use; its result
always carries both `EL(S*)` and `Tail(S*)`. It returns null when `prediction.lgdP90` is null, which is the case for
M0 (a rates model has no p90 table). The UI then shows "Sizing available with the first trained model". No p90 is
borrowed from another model, cohort or default.

## Cohort curves (BUILD_SPEC §7.10)

- Alive rows are censored at `min(e − s, 7 d)`, not at 7 d. One row per (pool, offset): the longest resolved head,
  so no pool is counted twice. L1 dates reserve and delisted deaths at `e`, so the curve steps at the head lengths.
- Reserve tiers are {25–100k, 100k+}; the 10–25k tier is dropped because reserve < $25k is out of scope.

## Consequences

Sizing numbers change for every token; none were published before this ADR. Model-critic must pass again before
sizing numbers appear in the UI.
