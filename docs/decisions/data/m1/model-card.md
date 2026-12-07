# Model card: M1 (`44d2bbbbf0ace26821294dc94bdbf27d0be55a2f4166fa057d203c6484495610`)

First trained model (ADR 010). Files: `model.json` (hashed, includes the full card), `golden.json` (200 parity
vectors), `loss.json`, `notes.json` (copied into `card.notes`), `data-manifest.json` (training data export).

| | |
|---|---|
| Kind | LightGBM + isotonic (24 h head); 72 h and 7 d heads: baseline A placeholders |
| Data | 914 resolved forward records, export 2026-12-07 (sha256 of JSONL `e504cda8…`) |
| Cuts | `a4-latest`: T_a 2026-12-05 14:00, T_cut = T_end 2026-12-07 02:00 UTC |
| 24 h train fold | 202 rows, 181 pools, 28 survivals (100 trees, no early stopping: inner train empty after purge) |
| 24 h calibration fold | 195 rows, 173 pools, 5 survivals (isotonic, 3 levels: 0.2, 0.833, 1.0 → clip 0.999) |
| Validation | empty: "not yet evaluable" (§6); evidence is the forward track record |
| Losses (24 h train fold) | LGD 0.338, LGD p90 ≈ 1.0, survivor loss 0.102 |

Caveats: single regime (train about 17 h of records, calibration about 11 h); most tokens get p = 0.999, shown as
"≥98%"; baseline A cell 24|pumpswap|24 is thin (13 rows) and offset 72 h is unseen in train. Rug Actuary estimate;
interim numbers are descriptive until the confirmatory analysis on 15 Dec 2026.
