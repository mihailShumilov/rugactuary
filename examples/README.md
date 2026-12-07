# Examples

## settle-market.ts: settle survival-market questions against Solana

The survival-market feed (`GET /api/markets`) turns every committed forecast into a binary question: "is this
pool's token dead (label L1) at hour `h` after `t0`?". `p_death` is the committed reference price (a Rug Actuary
estimate, not a quote). This script is what a market's settlement job would run before paying out:

1. reads resolved questions from `/api/markets?state=resolved`;
2. commit side: checks the prediction record's Merkle proof (`commit.proof_url`) against the root in the on-chain
   `RA1|commit` memo, and that the memo landed inside the commit window, before the label window ended, so
   `p_death` is proven to predate the outcome;
3. resolve side: downloads the resolve batch JSONL (`outcome.records_url`), rebuilds its Merkle root, compares it
   with the on-chain `RA1|resolve` memo and finds the outcome record for the question;
4. prints `YES` (died), `NO` (alive) or `VOID` (unresolvable) from the verified record.

Both memos must be paid by the pinned committer address. Hashing, Merkle and memo parsing come from
`packages/core`, `packages/solana` and the public verifier (`tools/verifier`); transactions are read through a
public RPC, no keys needed.

```sh
pnpm settle:example                          # 5 most recent resolved questions
pnpm settle:example --limit 3
pnpm settle:example --id '<batch>:<pool>:<h>'
# options: --base-url https://rugactuary.com  --rpc <public RPC url>  --committer <address>
```

Exit code: 0 all verified, 1 a question failed verification (the line says why), 2 nothing to settle.

Sample output:

```
c-2026-12-06T12:00Z-8d82a067:9nCLXwVM2s9jC3fRG4Xmn8p8buGfamWijnQXiZWk38EA:24  p_death=0.870968  YES   death_reason=inactive  verified
c-2026-12-06T10:00Z-8d82a067:Fsu1pBLn6riJP2npHLR9Ka4tEk8jebFnjhYAfQPSt4ib:24  p_death=0.870968  NO    death_reason=-  verified
```

`settle.ts` holds the pure outcome → side mapping (tested in `settle.test.ts`).
