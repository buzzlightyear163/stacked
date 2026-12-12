// STACKED engine: claims $STACKED creator fees (paid in WBTC) and stacks every
// Etchy Rune that makes it: still standing 24 h after it migrates. One equal
// slab per rune, never sold. State lives in stack.json on the data branch.
//
// Shared by stack.cjs (live) and selftest.cjs (simulation only).

const fs = require("node:fs");
const path = require("node:path");
const { VersionedTransaction, TransactionMessage, ComputeBudgetProgram } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PUMP_SDK, canonicalPumpPoolPda, canonicalPumpPoolPdaWithQuote, normalizeQuoteMint, isSolLikeQuoteMint } = require("@pump-fun/pump-sdk");
const { PUMP_AMM_SDK } = require("@pump-fun/pump-swap-sdk");
const { PublicKey } = require("@solana/web3.js");
const RAY = require("@raydium-io/raydium-sdk-v2");
const { Raydium, TxVersion, LAUNCHPAD_PROGRAM, CREATE_CPMM_POOL_PROGRAM, LaunchpadPool, PlatformConfig, CpmmPoolInfoLayout, getPdaLaunchpadPoolId, getPdaCreatorVault, getPdaPlatformVault, getCpmmPdaPoolId } = RAY;
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const RULE = CONFIG.rule;
const WBTC = new PublicKey("3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh");
const JUP = "https://lite-api.jup.ag";
const ETCHY = "https://api.etchy.fun";
const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
const H = 3600e3;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, opts = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { accept: "application/json", "user-agent": "stacked-engine", ...(opts.headers || {}) } });
      if (r.status === 429) { last = new Error("429 " + url.slice(0, 70)); await sleep(4000 * (i + 1)); continue }
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
      return await r.json();
    } catch (e) { last = e; await sleep(1500) }
  }
  throw last || new Error("fetch failed " + url.slice(0, 70));
}

const etchyImg = u => !u ? null : /^https?:/.test(u) ? u : (u.startsWith("/api/") ? ETCHY : "https://etchy.fun") + u;

/* ---------- 1. every Etchy Rune that migrated lately ---------- */
// Etchy's own public API is the list of Runes (an address ending in ETCH is
// only a style: 13 of the first 68 migrated Runes don't have it). Jupiter adds
// when each one migrated, its organic score and its pool liquidity.
async function etchyCoins() {
  const byMint = {};
  const pages = [["mcap", 0], ["mcap", 100], ["mcap", 200], ["new", 0], ["new", 100], ["new", 200], ["new", 300]];
  for (const [sort, off] of pages) {
    try {
      const j = await getJSON(`${ETCHY}/api/coins?sort=${sort}&limit=100&offset=${off}`, {}, 3);
      for (const c of j.coins || []) byMint[c.mint] = c;
    } catch (e) { log("etchy", sort, off, e.message.slice(0, 80)) }
    await sleep(250);
  }
  return Object.values(byMint);
}

async function jupTokens(mints) {
  const out = {};
  for (let i = 0; i < mints.length; i += 50) {
    try { for (const t of await getJSON(`${JUP}/tokens/v2/search?query=${mints.slice(i, i + 50).join(",")}`)) out[t.id] = t } catch (e) { log("jupiter", e.message.slice(0, 80)) }
  }
  return out;
}

async function scanRunes() {
  const coins = await etchyCoins();
  // migrated Runes on Solana: not Mined Runes (no curve), not Robinhood Chain
  const grads = coins.filter(c => c.market?.graduated && c.venue !== "MINED" && c.venue !== "PONS" && !c.mint.startsWith("0x"));
  const jup = await jupTokens(grads.map(c => c.mint));
  const btcUsd = grads.find(c => c.market?.btcUsd)?.market.btcUsd || null;
  const runes = grads.map(c => {
    const t = jup[c.mint] || {};
    const gradAt = t.graduatedAt || null;
    return {
      t: c.ticker, name: c.name, mint: c.mint, venue: c.venue || "METEORA",
      gradAt, hAgo: gradAt ? +((Date.now() - Date.parse(gradAt)) / H).toFixed(2) : null,
      org: +(t.organicScore ?? 0).toFixed(1), liq: Math.round(t.liquidity || 0),
      mcap: Math.round(c.market.marketCapUsd || 0), priceBtc: c.market.priceBtc || 0,
      pool: t.graduatedPool || null, decimals: t.decimals ?? 6, img: etchyImg(c.imageUrl), rune: c.runeName || null, runeId: c.runeId || null
    };
  });
  return { runes, btcUsd, sources: { etchy: coins.length, migrated: grads.length, jupiter: Object.keys(jup).length } };
}

/* ---------- 2. the rule ---------- */
// At the first run 24 h after a Rune migrates it gets its verdict: made it or
// not. Made it = market cap still over the line, organic score over the line,
// enough liquidity, and the biggest Rune with its ticker (copies lose).
function verdict(r, runes, stackTickers) {
  const why = [];
  if (r.mcap < RULE.minMcapUsd) why.push(`$${Math.round(r.mcap / 1000)}k, under $${RULE.minMcapUsd / 1000}k`);
  if (r.org < RULE.minOrg) why.push(`organic ${Math.round(r.org)}, under ${RULE.minOrg}`);
  if (r.liq < RULE.minLiqUsd) why.push(`liquidity $${Math.round(r.liq / 1000)}k`);
  const rival = runes.find(o => o.mint !== r.mint && o.t === r.t && o.mcap > r.mcap);
  if (rival) why.push(`a bigger ${r.t} exists`);
  if (stackTickers.has(r.t)) why.push(`${r.t} is already in the stack`);
  return { ok: !why.length, why: why.join(", ") };
}

/* ---------- 3. claim creator fees in WBTC (same as pump.fun's own claim) ---------- */
async function wbtcBalance(conn, owner) {
  const ata = getAssociatedTokenAddressSync(WBTC, owner, true, TOKEN_PROGRAM_ID);
  try { const b = await conn.getTokenAccountBalance(ata, "confirmed"); return BigInt(b.value.amount) } catch (e) { return 0n }
}

// pump.fun: the claim for whatever $STACKED is paired with, read from its curve.
// SOL pair: fees are paid out as SOL (swapped into WBTC right after). WBTC pair: paid as WBTC.
async function claimIxs(conn, online, wallet, mint) {
  const ixs = [];
  const bc = await online.fetchBondingCurve(mint);
  const quote = normalizeQuoteMint(bc.quoteMint);
  const isSol = isSolLikeQuoteMint(quote);
  ixs.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: wallet, mint, creator: bc.creator, quoteMint: bc.quoteMint, quoteTokenProgram: TOKEN_PROGRAM_ID }));
  if (bc.complete) {
    const poolKey = isSol ? canonicalPumpPoolPda(mint) : canonicalPumpPoolPdaWithQuote(mint, quote);
    const info = await conn.getAccountInfo(poolKey);
    if (info) {
      const pool = PUMP_AMM_SDK.decodePool(info);
      ixs.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: wallet, mint, coinCreator: pool.coinCreator, quoteMint: quote, quoteTokenProgram: TOKEN_PROGRAM_ID }));
    }
  }
  ixs.push(...(isSol ? await online.collectCoinCreatorFeeInstructions(wallet, wallet) : await online.collectCoinCreatorFeeV2Instructions(wallet, quote, TOKEN_PROGRAM_ID, wallet)));
  ixs.quote = quote; ixs.isSol = isSol; ixs.isWbtc = quote.equals(WBTC);
  return ixs;
}

async function sendIxs(conn, kp, ixs, cu = 400000) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50000 }), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign([kp]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("tx failed " + JSON.stringify(res.value.err) + " " + sig);
  return sig;
}

/* ---------- 3b. Raydium LaunchLab: claim what this wallet is owed, in SOL ---------- */
// The wallet that launches $STACKED is its creator. On LaunchLab it can be owed:
//  - the creator fee from the bonding curve (a vault per creator, per quote mint),
//  - the platform fee, if the coin launched on a platform whose claim wallet is this wallet,
//  - the CPMM creator fee once the coin has migrated.
// Each one is read first and only claimed when there is something worth a transaction.
async function tokenBal(conn, acct) {
  try { return BigInt((await conn.getTokenAccountBalance(acct, "confirmed")).value.amount) } catch (e) { return 0n }
}

async function launchlabInfo(conn, mint) {
  const poolId = getPdaLaunchpadPoolId(LAUNCHPAD_PROGRAM, mint, WSOL).publicKey;
  const pi = await conn.getAccountInfo(poolId);
  if (!pi) return null;
  const pool = LaunchpadPool.decode(pi.data);
  const pa = await conn.getAccountInfo(pool.platformId);
  const platform = pa ? PlatformConfig.decode(pa.data) : null;
  let cpmm = null;
  if (platform) {
    for (const [a, b] of [[mint, WSOL], [WSOL, mint]]) {
      const id = getCpmmPdaPoolId(CREATE_CPMM_POOL_PROGRAM, platform.cpConfigId, a, b).publicKey;
      const ci = await conn.getAccountInfo(id);
      if (ci) { cpmm = { id, ...CpmmPoolInfoLayout.decode(ci.data) }; break }
    }
  }
  return { poolId, pool, platform, cpmm };
}

async function launchlabClaims(conn, kp, mint) {
  const done = [], min = BigInt(CONFIG.minClaimLamports || 5000000);
  const info = await launchlabInfo(conn, mint);
  if (!info) throw new Error("no LaunchLab pool for this mint yet");
  const me = kp.publicKey;
  let raydium = null;
  const ray = async () => raydium || (raydium = await Raydium.load({ connection: conn, owner: kp, disableLoadToken: true, cluster: "mainnet", blockhashCommitment: "confirmed" }));
  const send = async (kind, built) => { const { txId } = await built.execute({ sendAndConfirm: true }); done.push({ kind, tx: txId }); log("claimed", kind, txId) };
  const cu = { units: 400000, microLamports: 50000 };

  // 1. creator fee from the curve
  const cv = getPdaCreatorVault(LAUNCHPAD_PROGRAM, me, WSOL).publicKey;
  if (await tokenBal(conn, cv) >= min) {
    try { await send("creator fee", await (await ray()).launchpad.claimCreatorFee({ programId: LAUNCHPAD_PROGRAM, mintB: WSOL, txVersion: TxVersion.V0, computeBudgetConfig: cu })) } catch (e) { log("creator fee claim failed", e.message) }
  }
  // 2. platform fee, only when this wallet is the platform's claim wallet
  if (info.platform && info.platform.platformClaimFeeWallet.equals(me)) {
    if (BigInt(info.pool.platformFee.toString()) >= min) {
      try { await send("platform fee", await (await ray()).launchpad.claimPlatformFee({ programId: LAUNCHPAD_PROGRAM, platformId: info.pool.platformId, platformClaimFeeWallet: me, poolId: info.poolId, mintB: WSOL, vaultB: info.pool.vaultB, txVersion: TxVersion.V0, computeBudgetConfig: cu })) } catch (e) { log("platform fee claim failed", e.message) }
    }
    const pv = getPdaPlatformVault(LAUNCHPAD_PROGRAM, info.pool.platformId, WSOL).publicKey;
    if (await tokenBal(conn, pv) >= min) {
      try { await send("platform vault", await (await ray()).launchpad.claimVaultPlatformFee({ programId: LAUNCHPAD_PROGRAM, platformId: info.pool.platformId, mintB: WSOL, claimFeeWallet: me, txVersion: TxVersion.V0, computeBudgetConfig: cu })) } catch (e) { log("platform vault claim failed", e.message) }
    }
  }
  // 3. after migration: the CPMM creator fee
  if (info.cpmm && info.cpmm.poolCreator.equals(me)) {
    const owed = BigInt(info.cpmm.creatorFeesMintA.toString()) + BigInt(info.cpmm.creatorFeesMintB.toString());
    if (owed > 0n) {
      try {
        const r = await ray();
        const { poolInfo, poolKeys } = await r.cpmm.getPoolInfoFromRpc(info.cpmm.id.toBase58());
        await send("pool creator fee", await r.cpmm.collectCreatorFees({ poolInfo, poolKeys, programId: CREATE_CPMM_POOL_PROGRAM, txVersion: TxVersion.V0, computeBudgetConfig: cu }));
      } catch (e) { log("pool creator fee claim failed", e.message) }
    }
  }
  return { done, migrated: !!info.cpmm, platform: info.platform ? { id: info.pool.platformId.toBase58(), name: Buffer.from(info.platform.name).toString().replace(/\0/g, ''), feeRate: +info.platform.feeRate.toString() / 1e4, creatorFeeRate: +info.platform.creatorFeeRate.toString() / 1e4, mine: info.platform.platformClaimFeeWallet.equals(me) } : null };
}

// Claimed fees land as wrapped SOL. All of it is swapped into WBTC at once, so the vault holds Bitcoin.
async function wsolToWbtc(conn, kp) {
  const ata = getAssociatedTokenAddressSync(WSOL, kp.publicKey, false, TOKEN_PROGRAM_ID);
  const bal = await tokenBal(conn, ata);
  if (bal < BigInt(CONFIG.minSwapLamports || 10000000)) return null;
  const q = await getJSON(`${JUP}/swap/v1/quote?inputMint=${WSOL.toBase58()}&outputMint=${WBTC.toBase58()}&amount=${bal}&slippageBps=100`);
  const sig = await buy(conn, kp, q);
  return { lamports: Number(bal), sats: +q.outAmount, tx: sig };
}

async function solToWbtc(conn, kp, lamports) {
  const q = await getJSON(`${JUP}/swap/v1/quote?inputMint=${WSOL.toBase58()}&outputMint=${WBTC.toBase58()}&amount=${lamports}&slippageBps=100`);
  const sig = await buy(conn, kp, q, true);
  return { lamports, sats: +q.outAmount, tx: sig };
}

/* ---------- 4. buy a slab of the Rune with WBTC ---------- */
// Etchy Runes trade against WBTC on PumpSwap, Meteora or Raydium. Jupiter finds
// the pool; at most two hops, so the WBTC really lands in the Rune's market.
async function quote(rune, sats) {
  const q = await getJSON(`${JUP}/swap/v1/quote?inputMint=${WBTC.toBase58()}&outputMint=${rune.mint}&amount=${sats}&slippageBps=${CONFIG.slippageBps}&maxAccounts=40`);
  if (!q.routePlan?.length || q.routePlan.length > 2) throw new Error(`no clean route to ${rune.t}`);
  return q;
}

async function buy(conn, kp, q, wrap = false) {
  const s = await getJSON(`${JUP}/swap/v1/swap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteResponse: q, userPublicKey: kp.publicKey.toBase58(), wrapAndUnwrapSol: wrap, dynamicComputeUnitLimit: true, prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 300000, priorityLevel: "high" } } }) });
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, "base64"));
  tx.sign([kp]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const bh = await conn.getLatestBlockhash("confirmed");
  const res = await conn.confirmTransaction({ signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: s.lastValidBlockHeight || bh.lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("swap failed " + JSON.stringify(res.value.err) + " " + sig);
  return sig;
}

/* ---------- 5. what the stack is worth now ---------- */
// Etchy's price feed for wallets: one call, every Rune, price per whole Rune in sats.
async function runePrices() {
  const j = await getJSON(`${ETCHY}/api/v1/runes`, {}, 3);
  const by = {};
  for (const r of j.runes || []) if (r.solana?.mint) by[r.solana.mint] = r;
  return { by, btcUsd: j.btcUsd || null };
}

module.exports = { CONFIG, RULE, WBTC, WSOL, JUP, ETCHY, RPC, H, log, sleep, getJSON, scanRunes, verdict, wbtcBalance, claimIxs, sendIxs, quote, buy, runePrices, launchlabInfo, launchlabClaims, wsolToWbtc, solToWbtc, tokenBal, Raydium, TxVersion, LAUNCHPAD_PROGRAM, getPdaCreatorVault };
