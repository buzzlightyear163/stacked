# STACKED ($STACKED)

**Stacks every rune that makes it.**

$STACKED launchas på **Raydium LaunchLab** (Raydiums egen plattform), parad mot **SOL**. Motorn claimar avgifterna som valv-plånboken har rätt till (creator fee på kurvan, creator fee i CPMM-poolen efter migrationen, och plattformsavgiften om coinen ligger på en plattform där valv-plånboken är claim-plånbok), växlar all SOL den claimat till WBTC och köper en lika stor "slab" av varje Etchy-rune som fortfarande står kvar 24 timmar efter att den migrerat. Den säljer aldrig. Hela stacken syns live på sajten.

- Sajt: `site/` (statisk, deployas av Vercel). Källa: `src/index.src.html`, bygg med `python3 build.py`.
- Motor: `engine/` (körs av GitHub Actions var 5:e minut, `.github/workflows/stack.yml`).
- Data: grenen `data` innehåller `stack.json` (stacken, kön, domar, fees) och `selftest.json`.

## Regeln ("made it")
1. Runan finns i Etchys egen lista (`api.etchy.fun/api/coins`) och har migrerat. Adresser som slutar på ETCH räcker inte: 13 av de första 68 migrerade runorna saknar det.
2. Första körningen 24 h efter migrationen får runan sin dom, en gång:
   market cap ≥ **$25k**, organic score ≥ **40**, likviditet ≥ $4k, och den **största** runan med sin ticker (kopior förlorar). En ticker kan bara finnas en gång i stacken.
3. Klarar den sig står den i kön tills det finns en slab (max 72 h efter migration). Faller den under $25k innan dess är den ute.
4. Köpet görs med WBTC via Jupiter (max 2 hopp, max 3 % price impact, max 2 % av poolen). Säljs aldrig.

**Slab-storleken:** varje dag (UTC) delas WBTC som väntar i plånboken i 6 slabs, minst 10 000 sats och högst 150 000 sats. Alla runor som stackas samma dag får samma slab. Resten väntar kvar i valvet.

Allt kan ändras i `engine/config.json`.

## Backtest (Etchys egna candles, i BTC, utan avgifter och slippage)
- Köp varje migration, senaste 48 h: 20 köp, korgen −43 %.
- Made it efter 24 h, senaste 48 h: 5 köp, −19 %, median −3 %.
- Köp varje migration sedan 13 okt: +315 %, men nästan bara tack vare OPCAT och MIM (median −51 %).
- Made it efter 24 h sedan 13 okt: 11 köp, +23 %, median −3 %.

## Launch, steg för steg
CA: `HxdBJ2P4incDpfpPRz2Vm8aME3ZiJhfUFsDbTPpwJFvW`
Valv-plånbok: `Hu8HtmpwMNFe3XCru1ghZk6vN41STE1SKypmc4HcieDE`

1. Launcha på raydium.io/launchpad **från valv-plånboken**, parad mot SOL, med den förgenererade CA:n.
2. Lägg valv-plånbokens privata nyckel som GitHub-secret **STACK_KEY**: repo → Settings → Secrets and variables → Actions → New repository secret. Klistra aldrig in nyckeln i en chatt.
3. Lämna lite SOL kvar i plånboken (~0,05) för transaktionsavgifter. Motorn rör bara SOL den själv claimat, plus WBTC i plånboken.
4. Valfritt: en Helius-RPC som secret **RPC_URL** (stabilare än gratis-RPC).

Utan STACK_KEY skannar motorn bara (sajten visar kön och domarna live), den köper ingenting.

**Avgifterna på Raydiums egen plattform:** skaparen får 0,05 % av varje trade på kurvan och 0,05 % i poolen efter migrationen. Raydium tar 0,75 %. Launchar du i stället via en egen plattform med valv-plånboken som claim-plånbok, claimar motorn plattformsavgiften automatiskt.
