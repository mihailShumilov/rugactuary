/**
 * Program / instruction allowlist for Jupiter `/swap/v2/build` output (ADR 008, security review B1).
 *
 * Program ids, discriminators and account orders were checked on 3 Dec 2026 against the generated Codama clients
 * (`solana-program/system`, `solana-program/token` incl. `associatedToken`, `solana-program/token-2022`) and the
 * Jupiter CPI crate (`jup-ag/jupiter-cpi`, `declare_id!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4")`).
 * Jupiter's `/build` docs list setup as "pre-swap setup (e.g. create ATAs)" and cleanup as "post-swap cleanup";
 * with `wrapAndUnwrapSol` (default true) that is ATA creation, a SOL transfer into the taker's wSOL ATA,
 * SyncNative, and CloseAccount of the wSOL ATA. Anything else is refused (fail closed).
 */
import { type Address, address, getAddressEncoder, getBase64Encoder, getProgramDerivedAddress } from "@solana/kit";
import type { JupiterBuildResponse, JupiterInstruction } from "./jupiter";
import { WSOL_MINT_ADDRESS } from "./jupiter";
import { InvalidSwapBuild } from "./swap-tx";

export const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
export const SYSVAR_RENT_ADDRESS = address("SysvarRent111111111111111111111111111111111");
export const TOKEN_PROGRAM_ADDRESS = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM_ADDRESS = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS = address("AddressLookupTab1e1111111111111111111111111");
/** Jupiter aggregator (Metis router) program; the only program allowed for `swapInstruction`. */
export const JUPITER_AGGREGATOR_PROGRAM_ADDRESS = address("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");

/** System `TransferSol` (u32 LE discriminator 2, then u64 lamports). */
const SYSTEM_TRANSFER = 2;
/** Associated Token `CreateAssociatedTokenIdempotent`. */
const ATA_CREATE_IDEMPOTENT = 1;
/** Token / Token-2022 `CloseAccount` and `SyncNative`. */
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_SYNC_NATIVE = 17;

const TOKEN_PROGRAMS: ReadonlySet<string> = new Set([TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS]);
/** Rent-exempt minimum of a 165-byte token account: (165 + 128) × 3480 × 2 lamports. */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;

const enc = getAddressEncoder();

export async function associatedTokenAddress(owner: Address, mint: Address, tokenProgram: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)],
  });
  return pda;
}

/** The taker's candidate token accounts: wSOL (Token program) and the output mint under both token programs. */
export async function takerTokenAccounts(taker: Address, outputMint: Address) {
  const [wsol, outToken, out2022] = await Promise.all([
    associatedTokenAddress(taker, address(WSOL_MINT_ADDRESS), TOKEN_PROGRAM_ADDRESS),
    associatedTokenAddress(taker, outputMint, TOKEN_PROGRAM_ADDRESS),
    associatedTokenAddress(taker, outputMint, TOKEN_2022_PROGRAM_ADDRESS),
  ]);
  return { wsol, outToken, out2022 };
}

const b64 = getBase64Encoder();
function bytesOf(ix: JupiterInstruction): Uint8Array {
  return new Uint8Array(b64.encode(ix.data));
}

const reject = (why: string): never => {
  throw new InvalidSwapBuild(why);
};

function accountsAre(ix: JupiterInstruction, expected: readonly (string | null)[], what: string): void {
  if (ix.accounts.length !== expected.length) reject(`${what}: unexpected accounts`);
  ix.accounts.forEach((a, i) => {
    const want = expected[i];
    if (want !== null && want !== undefined && a.pubkey !== want) reject(`${what}: account ${i} not allowed`);
  });
}

type Ctx = { taker: Address; outputMint: Address; lamports: bigint; wsolAta: Address };

async function checkHelper(ix: JupiterInstruction, c: Ctx, where: string): Promise<void> {
  const data = bytesOf(ix);
  switch (ix.programId) {
    case SYSTEM_PROGRAM_ADDRESS: {
      // TransferSol taker → taker's wSOL ATA, at most the capped lamports.
      if (data.length !== 12) reject(`${where}: system instruction not allowed`);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (view.getUint32(0, true) !== SYSTEM_TRANSFER) reject(`${where}: system instruction not allowed`);
      accountsAre(ix, [c.taker, c.wsolAta], `${where}: SOL transfer`);
      if (view.getBigUint64(4, true) > c.lamports) reject(`${where}: SOL transfer above the capped amount`);
      return;
    }
    case ASSOCIATED_TOKEN_PROGRAM_ADDRESS: {
      // CreateIdempotent: payer = wallet = taker, mint ∈ {wSOL, output}, ATA derived under a token program.
      if (data.length !== 1 || data[0] !== ATA_CREATE_IDEMPOTENT) reject(`${where}: ATA instruction not allowed`);
      const [payer, ata, owner, mint, system, tokenProgram] = ix.accounts.map((a) => a.pubkey);
      if (ix.accounts.length !== 6 || payer !== c.taker || owner !== c.taker) reject(`${where}: ATA not for the taker`);
      if (mint !== WSOL_MINT_ADDRESS && mint !== c.outputMint) reject(`${where}: ATA for a foreign mint`);
      if (system !== SYSTEM_PROGRAM_ADDRESS || !tokenProgram || !TOKEN_PROGRAMS.has(tokenProgram))
        reject(`${where}: ATA programs not allowed`);
      const derived = await associatedTokenAddress(c.taker, address(mint ?? ""), address(tokenProgram ?? ""));
      if (ata !== derived) reject(`${where}: ATA address mismatch`);
      return;
    }
    case TOKEN_PROGRAM_ADDRESS:
    case TOKEN_2022_PROGRAM_ADDRESS: {
      if (data.length === 1 && data[0] === TOKEN_SYNC_NATIVE) {
        if (ix.accounts[0]?.pubkey !== c.wsolAta) reject(`${where}: SyncNative on a foreign account`);
        if (ix.accounts.length === 2 && ix.accounts[1]?.pubkey !== SYSVAR_RENT_ADDRESS)
          reject(`${where}: SyncNative accounts not allowed`);
        if (ix.accounts.length > 2) reject(`${where}: SyncNative accounts not allowed`);
        return;
      }
      if (data.length === 1 && data[0] === TOKEN_CLOSE_ACCOUNT) {
        // Close the taker's wSOL ATA back to the taker, signed by the taker (no multisig).
        accountsAre(ix, [c.wsolAta, c.taker, c.taker], `${where}: CloseAccount`);
        return;
      }
      return reject(`${where}: token instruction not allowed`); // Approve, SetAuthority, Transfer…
    }
    default:
      return reject(`${where}: program ${ix.programId} not allowed`);
  }
}

/**
 * Fail-closed allowlist over every Jupiter instruction we put in the transaction. Compute-budget instructions are
 * checked separately (`jupiterComputeUnitPrice`); tips are refused in `validateSwapBuild`.
 */
export async function assertAllowedSwapInstructions(
  b: JupiterBuildResponse,
  x: { taker: Address; outputMint: string; lamports: bigint },
): Promise<void> {
  const outputMint = address(x.outputMint);
  const { wsol } = await takerTokenAccounts(x.taker, outputMint);
  const c: Ctx = { taker: x.taker, outputMint, lamports: x.lamports, wsolAta: wsol };
  if (b.swapInstruction.programId !== JUPITER_AGGREGATOR_PROGRAM_ADDRESS)
    reject("swap instruction is not the Jupiter aggregator");
  for (const ix of b.setupInstructions) await checkHelper(ix, c, "setup");
  if (b.cleanupInstruction) await checkHelper(b.cleanupInstruction, c, "cleanup");
  for (const ix of b.otherInstructions) await checkHelper(ix, c, "other");
  // At most the capped lamports may be wrapped in total.
  let wrapped = 0n;
  for (const ix of [
    ...b.setupInstructions,
    ...(b.cleanupInstruction ? [b.cleanupInstruction] : []),
    ...b.otherInstructions,
  ])
    if (ix.programId === SYSTEM_PROGRAM_ADDRESS) wrapped += new DataView(bytesOf(ix).buffer).getBigUint64(4, true);
  if (wrapped > x.lamports) reject("SOL transfers above the capped amount");
}
