// Self-test: runs the engine's two moves against mainnet without signing or
// sending anything. (1) the creator-fee claim, built for a real WBTC-paired
// pump.fun coin's creator (Blip), and (2) a WBTC buy of a real migrated Etchy
// Rune, simulated for a wallet that holds WBTC. Writes the result to argv[2].

const fs = require("node:fs");
const { Connection, PublicKey, VersionedTransaction, TransactionMessage, ComputeBudgetProgram, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { OnlinePumpSdk } = require("@pump-fun/pump-sdk");
const { WBTC, WSOL, JUP, RPC, getJSON, claimIxs, quote, scanRunes, launchlabInfo, tokenBal, Raydium, TxVersion, LAUNCHPAD_PROGRAM, getPdaCreatorVault } = require("./lib.cjs");
const RAYDIUM_PLATFORM = "4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4";

const OUT = process.argv[2] || "selftest.json";
const BLIP = { mint: "2V1VcRwbu9qpdfApnZ8iMwX8dTjZJK8eRy55jR5Upump", creator: "431SsmebtbeM7ProVpNxBZotY2rvkppCin2sNZ13vEkM" };

async function simulate(conn, payer, ixs) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), ...ixs] }).compileToV0Message();
  return (await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true })).value;
}

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const online = new OnlinePumpSdk(conn);
  const out = { at: new Date().toISOString(), rpc: RPC.replace(/api-key=.*/, "api-key=…") };

  // 1. claim, exactly as the engine builds it, for Blip's creator
  try {
    const creator = new PublicKey(BLIP.creator);
    const ixs = await claimIxs(conn, online, creator, new PublicKey(BLIP.mint));
    const sim = await simulate(conn, creator, ixs);
    out.claim = { ok: !sim.err, err: sim.err, ixCount: ixs.length, units: sim.unitsConsumed, logs: (sim.logs || []).filter(l => /Instruction:|failed|error/i.test(l)).slice(0, 20) };
  } catch (e) { out.claim = { ok: false, error: e.message } }

  // 1a. the same claim for a SOL-paired pump.fun coin's creator (a trending coin from Jupiter)
  try {
    const trend = await getJSON(`${JUP}/tokens/v2/toptrending/1h?limit=50`);
    let done = null; const skipped = [];
    for (const t of trend.filter(t => t.id.endsWith("pump")).slice(0, 30)) {
      const mint = new PublicKey(t.id);
      const bc = await online.fetchBondingCurve(mint).catch(() => null);
      if (!bc) continue;
      // skip coins whose creator is a fee-sharing account (a program account can't sign or pay fees)
      const acc = await conn.getAccountInfo(bc.creator);
      if (!acc || !acc.owner.equals(SystemProgram.programId) || acc.lamports < 1e7) { skipped.push(`${t.symbol}: creator not a plain wallet`); continue; }
      const ixs = await claimIxs(conn, online, bc.creator, mint);
      if (!ixs.isSol) continue;
      const sim = await simulate(conn, bc.creator, ixs);
      done = { ok: !sim.err, err: sim.err, coin: t.symbol, graduated: bc.complete, ixCount: ixs.length, units: sim.unitsConsumed, skipped, logs: (sim.logs || []).filter(l => /Instruction:|failed|error/i.test(l)).slice(0, 14) };
      break;
    }
    out.claimSol = done || { ok: null, skipped: "no SOL-paired pump coin in the trending list" };
  } catch (e) { out.claimSol = { ok: false, error: e.message } }

  // 1b. Raydium LaunchLab: decode real coins on Raydium's own platform, and claim the
  // creator fee, exactly as the engine builds it, for a creator who is owed some
  try {
    const list = await getJSON(`https://launch-mint-v1.raydium.io/get/list?platformId=${RAYDIUM_PLATFORM}&sort=lastTrade&size=60&mintType=default&includeNsfw=false`);
    const rows = list?.data?.rows || [];
    const decoded = [];
    for (const r of rows.slice(0, 25)) {
      const info = await launchlabInfo(conn, new PublicKey(r.mint)).catch(e => ({ error: e.message }));
      if (info && !info.error) decoded.push({ sym: r.symbol, platform: info.platform ? Buffer.from(info.platform.name).toString().replace(/\0/g, '') : null, creatorFeeRate: info.platform ? +info.platform.creatorFeeRate.toString() / 1e4 : null, migrated: !!info.cpmm, cpmmCreatorOwed: info.cpmm ? info.cpmm.creatorFeesMintB.toString() : null });
      if (decoded.length >= 8) break;
    }
    // candidates: creators who claimed lately (fee payers of recent claims against the
    // creator-fee vault authority), then creators from the lists; vault balances read in batches
    const AUTH = new PublicKey("9sHpTfmVpCfP2zexRNK6j38NBchMv1RWpdXPK5NEcZan");
    const cands = [];
    for (const sg of (await conn.getSignaturesForAddress(AUTH, { limit: 40 })).filter(x => !x.err).slice(0, 20)) {
      const t = await conn.getTransaction(sg.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null);
      const k = t?.transaction?.message?.staticAccountKeys?.[0] || t?.transaction?.message?.accountKeys?.[0];
      if (k) cands.push({ creator: k.toBase58(), symbol: "recent claimer" });
    }
    const wide = (await getJSON(`https://launch-mint-v1.raydium.io/get/list?sort=lastTrade&size=100&mintType=default&includeNsfw=false`).catch(() => null))?.data?.rows || [];
    const uniq = [...new Map([...cands, ...rows, ...wide].map(r => [r.creator, r])).values()];
    const vaults = uniq.map(r => getPdaCreatorVault(LAUNCHPAD_PROGRAM, new PublicKey(r.creator), WSOL).publicKey);
    let sim = null, owedFound = 0;
    for (let i = 0; i < uniq.length && !sim; i += 10) {
      const accs = await conn.getMultipleParsedAccounts(vaults.slice(i, i + 10));
      for (let k = 0; k < accs.value.length && !sim; k++) {
        const amt = BigInt(accs.value[k]?.data?.parsed?.info?.tokenAmount?.amount || 0);
        if (amt <= 0n) continue;
        owedFound++;
        const r = uniq[i + k], creator = new PublicKey(r.creator);
        const ray = await Raydium.load({ connection: conn, owner: creator, disableLoadToken: true, cluster: "mainnet" });
        const { transaction } = await ray.launchpad.claimCreatorFee({ programId: LAUNCHPAD_PROGRAM, mintB: WSOL, txVersion: TxVersion.V0 });
        const res = (await conn.simulateTransaction(transaction, { sigVerify: false, replaceRecentBlockhash: true })).value;
        sim = { ok: !res.err, err: res.err, creator: r.creator, from: r.symbol, owedSol: Number(amt) / 1e9, units: res.unitsConsumed, logs: (res.logs || []).filter(l => /Instruction:|failed|error/i.test(l)).slice(0, 12) };
      }
    }
    const checked = uniq.length;
    const wq = await getJSON(`${JUP}/swap/v1/quote?inputMint=${WSOL.toBase58()}&outputMint=${WBTC.toBase58()}&amount=100000000&slippageBps=100`);
    out.launchlab = { decoded, claimCreatorFee: sim || { ok: null, skipped: `no creator owed fees among ${checked} checked` }, solToWbtc: { inSol: 0.1, outSats: +wq.outAmount, route: wq.routePlan.map(h => h.swapInfo.label) } };
  } catch (e) { out.launchlab = { ok: false, error: e.message } }

  // 2. a WBTC buy of the biggest Rune that migrated in the last 72 h
  try {
    const { runes } = await scanRunes();
    const target = runes.filter(r => r.hAgo != null && r.hAgo <= 72 && r.pool).sort((a, b) => b.liq - a.liq)[0];
    if (!target) throw new Error("no migrated Etchy Rune with a pool in 72 h");
    let user = null, held = 0;
    const sigs = await conn.getSignaturesForAddress(new PublicKey(target.pool), { limit: 40 });
    for (const s of sigs.filter(x => !x.err)) {
      const raw = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [s.signature, { maxSupportedTransactionVersion: 1, encoding: "json" }] }) }).then(r => r.json()).catch(() => null);
      const payer = raw?.result?.transaction?.message?.accountKeys?.[0];
      if (!payer) continue;
      const pk = new PublicKey(payer);
      try {
        const bal = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(WBTC, pk, true));
        if (+bal.value.amount >= 2000 && (await conn.getBalance(pk)) > 1e7) { user = pk; held = +bal.value.amount; break }
      } catch (e) { }
    }
    const amount = user ? Math.min(10000, held) : 10000;
    const q = await quote(target, amount);
    const route = q.routePlan.map(h => h.swapInfo.label + " " + h.swapInfo.ammKey);
    if (!user) { out.buy = { ok: null, skipped: "no wallet holding WBTC to simulate with; route checked by quote only", rune: target.t, route, impact: q.priceImpactPct }; throw null }
    const s = await getJSON(`${JUP}/swap/v1/swap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteResponse: q, userPublicKey: user.toBase58(), wrapAndUnwrapSol: false, dynamicComputeUnitLimit: true }) });
    const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, "base64"));
    const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    out.buy = { ok: !sim.value.err, wallet: user.toBase58(), err: sim.value.err, rune: target.t, mint: target.mint, route, inSats: q.inAmount, out: q.outAmount, impact: q.priceImpactPct, units: sim.value.unitsConsumed, logs: (sim.value.logs || []).filter(l => /Instruction:|failed|error/i.test(l)).slice(0, 20) };
  } catch (e) { if (e) out.buy = { ok: false, error: e.message } }

  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
})();
