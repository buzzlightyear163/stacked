// STACKED engine run: scan, give verdicts, claim, stack, value. Writes stack.json.
//
// Run: node engine/stack.cjs <path-to-stack.json>
// Env: STACK_KEY (secret, base58 or JSON array), RPC_URL (optional), DRY_RUN=1 (scan only)

const fs = require("node:fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58").default || require("bs58");
const { OnlinePumpSdk } = require("@pump-fun/pump-sdk");
const { CONFIG, RULE, RPC, H, log, sleep, scanRunes, verdict, wbtcBalance, claimIxs, sendIxs, quote, buy, runePrices, launchlabClaims, wsolToWbtc, solToWbtc } = require("./lib.cjs");

const STATE_PATH = process.argv[2] || "stack.json";
const DRY = process.env.DRY_RUN === "1";
const day = () => new Date().toISOString().slice(0, 10);

function loadState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) } catch (e) { }
  return { version: 1, feesInSats: 0, claims: [], stack: [], verdicts: {}, slab: null, queue: [], ...s };
}

(async () => {
  const state = loadState();
  const run = { at: new Date().toISOString(), notes: [] };

  /* scan */
  const { runes, btcUsd, sources } = await scanRunes();
  run.sources = sources;
  if (btcUsd) state.btcUsd = btcUsd;
  if (sources.migrated === 0) throw new Error("Etchy returned no migrated Runes; keeping the old state");
  const bought = new Set(state.stack.map(s => s.mint));
  const tickers = new Set(state.stack.map(s => s.t));
  const recent = runes.filter(r => r.hAgo != null && r.hAgo <= RULE.buyWindowH + 2);

  /* verdicts, once, at the first run 24 h after migration */
  for (const r of recent) {
    if (r.hAgo < RULE.checkAfterH || state.verdicts[r.mint] || bought.has(r.mint)) continue;
    const v = verdict(r, runes, tickers);
    state.verdicts[r.mint] = { t: r.t, at: run.at, gradAt: r.gradAt, mcap: r.mcap, org: r.org, ok: v.ok, why: v.why };
    log(`verdict ${r.t}: ${v.ok ? "made it" : "out (" + v.why + ")"} at $${r.mcap}`);
  }
  // keep verdicts for 10 days
  for (const [m, v] of Object.entries(state.verdicts)) if (Date.now() - Date.parse(v.gradAt || v.at) > 240 * H) delete state.verdicts[m];

  /* in line for a slab: made it, not bought yet, still inside the window and still over the line */
  const line = recent.filter(r => state.verdicts[r.mint]?.ok && !bought.has(r.mint) && r.hAgo <= RULE.buyWindowH)
    .sort((a, b) => Date.parse(state.verdicts[a.mint].at) - Date.parse(state.verdicts[b.mint].at));
  log(`${recent.length} Runes migrated in ${RULE.buyWindowH} h, ${line.length} in line: ${line.map(r => r.t).join(", ")}`);

  const key = process.env.STACK_KEY;
  if (DRY || !key || !CONFIG.mint || !CONFIG.wallet) {
    run.notes.push(DRY ? "dry run" : "scan only: wallet key or mint not set yet");
  } else {
    const kp = Keypair.fromSecretKey(key.trim().startsWith("[") ? Uint8Array.from(JSON.parse(key)) : bs58.decode(key.trim()));
    if (kp.publicKey.toBase58() !== CONFIG.wallet) throw new Error("STACK_KEY does not match config.wallet");
    const conn = new Connection(RPC, "confirmed");
    const online = new OnlinePumpSdk(conn);

    /* claim */
    if (CONFIG.venue === "pump" && Date.now() - Date.parse(state.lastClaimAt || 0) >= (CONFIG.claimEveryMin || 15) * 6e4) {
      // pump.fun: claim every 15 minutes; SOL fees are swapped into WBTC in the same run
      try {
        const before = await wbtcBalance(conn, kp.publicKey);
        const ixs = await claimIxs(conn, online, kp.publicKey, new PublicKey(CONFIG.mint));
        const sig = await sendIxs(conn, kp, ixs);
        state.lastClaimAt = new Date().toISOString();
        state.pair = ixs.isSol ? "SOL" : ixs.isWbtc ? "WBTC" : ixs.quote.toBase58();
        if (ixs.isSol) {
          const t = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
          const got = t ? t.meta.postBalances[0] - t.meta.preBalances[0] + t.meta.fee : 0;
          state.feesInLamports = (state.feesInLamports || 0) + Math.max(0, got);
          state.solToSwap = (state.solToSwap || 0) + Math.max(0, got);
          if (got > 0) state.claims.push({ kind: "creator fee", lamports: got, tx: sig, at: state.lastClaimAt });
          log(`claimed ${got / 1e9} SOL`, sig);
        } else {
          const got = Number(await wbtcBalance(conn, kp.publicKey) - before);
          if (got > 0) { state.feesInSats += got; state.claims.push({ kind: "creator fee", sats: got, tx: sig, at: state.lastClaimAt }) }
          log(`claimed ${got} sats`, sig);
        }
      } catch (e) { run.notes.push("claim: " + e.message.slice(0, 160)); log("claim failed", e.message) }
      if ((state.solToSwap || 0) >= (CONFIG.minSwapLamports || 10000000)) {
        try {
          const w = await solToWbtc(conn, kp, state.solToSwap);
          state.feesInSats += w.sats; state.solToSwap = 0;
          state.claims.push({ kind: "to WBTC", lamports: w.lamports, sats: w.sats, tx: w.tx, at: new Date().toISOString() });
          log(`swapped ${w.lamports / 1e9} SOL into ${w.sats} sats`, w.tx);
        } catch (e) { run.notes.push("to WBTC: " + e.message.slice(0, 160)); log("swap to WBTC failed", e.message) }
      }
      state.claims = state.claims.slice(-300);
    } else if (CONFIG.venue === "launchlab") {
      // Raydium LaunchLab: fees are owed in SOL; claim them, then swap all of it into WBTC
      try {
        const c = await launchlabClaims(conn, kp, new PublicKey(CONFIG.mint));
        state.launchlab = { platform: c.platform, migrated: c.migrated };
        for (const d of c.done) state.claims.push({ kind: d.kind, tx: d.tx, at: new Date().toISOString() });
      } catch (e) { run.notes.push("claim: " + e.message.slice(0, 160)); log("claim failed", e.message) }
      try {
        const w = await wsolToWbtc(conn, kp);
        if (w) {
          state.feesInSats += w.sats; state.feesInLamports = (state.feesInLamports || 0) + w.lamports;
          state.claims.push({ kind: "to WBTC", lamports: w.lamports, sats: w.sats, tx: w.tx, at: new Date().toISOString() });
          log(`swapped ${w.lamports / 1e9} SOL into ${w.sats} sats`, w.tx);
        }
      } catch (e) { run.notes.push("to WBTC: " + e.message.slice(0, 160)); log("swap to WBTC failed", e.message) }
      state.claims = state.claims.slice(-300);
    }

    /* the slab: one size for every Rune stacked that day */
    let pot = Number(await wbtcBalance(conn, kp.publicKey));
    if (!state.slab || state.slab.day !== day()) {
      if (pot > 0) state.slab = { day: day(), sats: Math.min(CONFIG.slab.maxSats, Math.max(CONFIG.slab.minSats, Math.floor(pot / CONFIG.slab.slotsPerDay))) };
    }
    const slab = state.slab?.day === day() ? state.slab.sats : CONFIG.slab.minSats;

    /* stack */
    let n = 0;
    for (const r of line) {
      if (n >= CONFIG.maxBuysPerRun) break;
      if (pot < slab) { run.notes.push(`waiting for fees: ${pot} sats, slab is ${slab}`); break }
      if (r.mcap < RULE.minMcapUsd) { state.verdicts[r.mint].ok = false; state.verdicts[r.mint].why = "fell under the line before its slab"; continue }
      try {
        const liqSats = r.liq / (state.btcUsd || 1) * 1e8;
        if (slab > liqSats * CONFIG.maxPoolShare) { run.notes.push(`${r.t}: slab is over ${CONFIG.maxPoolShare * 100}% of its pool, waits`); continue }
        const q = await quote(r, slab);
        if (+q.priceImpactPct > CONFIG.maxImpact) { run.notes.push(`${r.t}: impact ${(+q.priceImpactPct * 100).toFixed(2)}%, waits`); continue }
        const sig = await buy(conn, kp, q);
        const s = {
          n: state.stack.length + 1, t: r.t, name: r.name, mint: r.mint, venue: r.venue, img: r.img, rune: r.rune, runeId: r.runeId,
          sats: +q.inAmount, tokens: +q.outAmount / 10 ** (r.decimals ?? 6), mcapIn: r.mcap, gradAt: r.gradAt, tx: sig, at: new Date().toISOString()
        };
        state.stack.push(s); bought.add(r.mint); tickers.add(r.t); pot -= s.sats; n++;
        log(`slab ${s.n}: ${r.t} for ${s.sats} sats`, sig);
        await sleep(1500);
      } catch (e) { run.notes.push(`${r.t}: ${e.message.slice(0, 160)}`); log("buy failed", r.t, e.message) }
    }
    state.wbtcSats = Number(await wbtcBalance(conn, kp.publicKey));
  }

  /* value the stack in BTC */
  if (state.stack.length) {
    try {
      const { by, btcUsd: b } = await runePrices();
      if (b) state.btcUsd = b;
      for (const s of state.stack) {
        const p = by[s.mint];
        if (p?.priceSats != null) { s.valueSats = Math.round(s.tokens * p.priceSats); s.mcapNow = p.marketCapUsd ?? s.mcapNow }
      }
    } catch (e) { run.notes.push("prices: " + e.message.slice(0, 100)) }
  }
  const cost = state.stack.reduce((a, s) => a + s.sats, 0), value = state.stack.reduce((a, s) => a + (s.valueSats ?? s.sats), 0);
  state.totals = { runes: state.stack.length, costSats: cost, valueSats: value };

  /* on deck, for the site: waiting for their 24 h check, in line, and fresh verdicts */
  state.queue = recent.filter(r => !bought.has(r.mint)).map(r => {
    const v = state.verdicts[r.mint];
    const status = !v ? "waiting" : v.ok ? "in line" : "out";
    return { t: r.t, mint: r.mint, venue: r.venue, gradAt: r.gradAt, checkAt: new Date(Date.parse(r.gradAt) + RULE.checkAfterH * H).toISOString(), mcap: r.mcap, org: r.org, liq: r.liq, img: r.img, status, why: v?.why || "", checkedAt: v?.at || null };
  }).filter(q => q.status !== "out" || Date.now() - Date.parse(q.checkAt) < 24 * H)
    .sort((a, b) => Date.parse(a.checkAt) - Date.parse(b.checkAt));

  state.rule = RULE;
  state.slabCap = CONFIG.slab.maxSats;
  state.mint = CONFIG.mint || null;
  state.wallet = CONFIG.wallet || null;
  state.updated = new Date().toISOString();
  state.lastRun = run;
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
  log("state written", STATE_PATH, run.notes.join(" | "));
})().catch(e => { console.error(e); process.exit(1) });
