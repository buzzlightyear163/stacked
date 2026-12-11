// STACKED engine: claims $STACKED creator fees (paid in WBTC) and stacks every
// Etchy Rune that makes it: still standing 24 h after it migrates. One equal
// slab per rune, never sold. State lives in stack.json on the data branch.
//
// Shared by stack.cjs (live) and selftest.cjs (simulation only).

const fs = require("node:fs");
const path = require("node:path");
const { VersionedTransaction, TransactionMessage, ComputeBudgetProgram } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PUMP_SDK, canonicalPumpPoolPdaWithQuote } = require("@pump-fun/pump-sdk");
const { PUMP_AMM_SDK } = require("@pump-fun/pump-swap-sdk");
const { PublicKey } = require("@solana/web3.js");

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

async function claimIxs(conn, online, wallet, mint) {
  const ixs = [];
  const bc = await online.fetchBondingCurve(mint);
  if (!bc.quoteMint.equals(WBTC)) throw new Error("mint is not paired with WBTC");
  ixs.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: wallet, mint, creator: bc.creator, quoteMint: WBTC, quoteTokenProgram: TOKEN_PROGRAM_ID }));
  if (bc.complete) {
    const poolKey = canonicalPumpPoolPdaWithQuote(mint, WBTC);
    const info = await conn.getAccountInfo(poolKey);
    if (info) {
      const pool = PUMP_AMM_SDK.decodePool(info);
      ixs.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: wallet, mint, coinCreator: pool.coinCreator, quoteMint: WBTC, quoteTokenProgram: TOKEN_PROGRAM_ID }));
    }
  }
  ixs.push(...await online.collectCoinCreatorFeeV2Instructions(wallet, WBTC, TOKEN_PROGRAM_ID, wallet));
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

/* ---------- 4. buy a slab of the Rune with WBTC ---------- */
// Etchy Runes trade against WBTC on PumpSwap, Meteora or Raydium. Jupiter finds
// the pool; at most two hops, so the WBTC really lands in the Rune's market.
async function quote(rune, sats) {
  const q = await getJSON(`${JUP}/swap/v1/quote?inputMint=${WBTC.toBase58()}&outputMint=${rune.mint}&amount=${sats}&slippageBps=${CONFIG.slippageBps}&maxAccounts=40`);
  if (!q.routePlan?.length || q.routePlan.length > 2) throw new Error(`no clean route to ${rune.t}`);
  return q;
}

async function buy(conn, kp, q) {
  const s = await getJSON(`${JUP}/swap/v1/swap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteResponse: q, userPublicKey: kp.publicKey.toBase58(), wrapAndUnwrapSol: false, dynamicComputeUnitLimit: true, prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 300000, priorityLevel: "high" } } }) });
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

module.exports = { CONFIG, RULE, WBTC, JUP, ETCHY, RPC, H, log, sleep, getJSON, scanRunes, verdict, wbtcBalance, claimIxs, sendIxs, quote, buy, runePrices };
