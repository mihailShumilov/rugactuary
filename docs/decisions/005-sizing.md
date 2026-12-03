# ADR 005 — Sizing: expected loss over both outcomes

Date: 2026-12-03. Status: accepted, revised the same day (revision 2: two limits, see the end). Basis: BUILD_SPEC §7.8–§7.10, protocol P1 §3, model-critic review of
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

## Revision 2 (3 Dec 2026): two limits, the tail limit binds

### Problem

A cold judge review found the input "risk budget (usd I can lose)" sized by expected loss (`EL(S) ≤ B`). With
B = $50 and p = 0.44 (LGD 0.85, LGD_p90 0.97, Ls 0.15, reserve_t0 $40k, fee 0.25%) it suggested about $107 and
"if it dies you lose ≈ $104": twice what the user said they could lose. The label promised a cap on the loss; the
math capped only the average.

### Decision

Two limits. The formulas for EL and Tail are unchanged (compounding slippage, `LGD_p90_eff`, `S_cap`).

- **T, "max I can lose if it dies"**, is the primary input and always binds: `Tail(S*) ≤ T`.
- **B, "average loss I'm ok with"**, is optional and not set by default. When set, `EL(S*) ≤ B` too.

```
S* = max S ∈ [0, S_cap] with Tail(S) ≤ T and (B = null or EL(S) ≤ B)
```

EL and Tail are both non-decreasing in S, so the feasible sizes are `[0, S*]` and the same fixed-step bisection finds
S*. It is rounded down to cents, so both limits hold at S*. `S* = 0` when `S_min = $1` already breaks a limit. The
result carries `binding ∈ {tail, el, cap}` so the UI can say which limit set the size.

**One S\* function** (unchanged invariant): the page, the Blink and the server buy cap all call
`sizeFromPrediction(prediction, { tailLimitUsd: T, elLimitUsd: B, … })`. Inputs: the token page and
`/api/token/:mint/size?max_loss=T&avg_loss=B` (the old `budget` param is read as T); the Blink's `budget` param is T
(backward compatible) plus an optional `avg_loss`; `POST /api/buy/build` takes `max_loss_usd` and optional
`avg_loss_usd`. The M0 rule is unchanged: no `LGD_p90`, no sizing, no buy.

### What this means, said plainly

Tail does not depend on p. Under the tail rule alone, S* is set by LGD_p90, slippage and T, and **p does not move the
size at all**. Where LGD_p90 ≈ 1, a death takes almost the whole position, so `S* ≈ T`. For the review example:

| limits | S* | Tail(S*) | EL(S*) | binding |
|---|---|---|---|---|
| T $50 (B not set), p = 0.44 | $51.53 | $50.00 | $23.87 | tail |
| T $50 (B not set), p = 0.10 | $51.53 | $50.00 | $11.73 | tail |
| T $50 (B not set), p = 0.80 | $51.53 | $50.00 | $36.73 | tail |
| T $50, B $20, p = 0.44 | $43.20 | $41.91 | $20.00 | el |

So under the default (T only), the model's p shows in the expected-loss figure and in the hero odds, not in the size.
The UI states this next to the numbers ("your max loss sets this size … the odds of death show in the expected loss,
not in the size") and always shows EL next to Tail (CLAUDE.md rule 6). Users who want p to shrink the size set B.
This is a deliberate trade: the number the user types is the number they can lose, and a size that "uses the model"
more would break that promise.

### Properties (fast-check, `packages/core/src/sizing.test.ts`)

`Tail(S*) ≤ T`; `EL(S*) ≤ B` when B is set; `S* ∈ {0} ∪ [S_min, S_cap]`; one more cent breaks the binding limit;
S* non-decreasing in T, B (unset ≥ any B) and reserve; non-increasing in p, and independent of p when B is not set;
`S*(T, B) ≤ S*(T)` and `≤ S*(B)`; EL and Tail non-decreasing in S; Tail ≥ EL.

### Consequences

- Every displayed size changes. For the review example the size drops from $107.28 (EL rule, B $50) to $51.53 (T $50).
- The landing page's invented sample (`sample-hero.tsx`) was computed under the old rule and must be updated to the
  table above (T $50 → S* $51.53, EL $23.87, Tail $50.00).
- Model-critic must review before these numbers ship.
