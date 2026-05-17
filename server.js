import express from 'express';
import cookieParser from 'cookie-parser';
import bs58 from 'bs58';
import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL
} from '@solana/web3.js';

const env = process.env;
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(express.static('public'));

const cfg = {
  password: env.APP_PASSWORD || 'Flowwwww1234',
  sessionSecret: env.SESSION_SECRET || 'dev-secret-change-me',
  dryRun: bool(env.DRY_RUN, true),
  autoTrading: bool(env.AUTO_TRADING_ENABLED, false),
  copyTrading: bool(env.COPYTRADE_ENABLED, false),
  autoPayout: bool(env.AUTO_PAYOUT_ENABLED, false),
  panic: bool(env.PANIC, false),
  rpc: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  jupiterBase: (env.JUPITER_API_BASE || 'https://api.jup.ag').replace(/\/$/, ''),
  jupiterKey: env.JUPITER_API_KEY || '',
  birdeyeKey: env.BIRDEYE_API_KEY || '',
  groqKey: env.GROQ_API_KEY || '',
  groqModel: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  telegramToken: env.TELEGRAM_BOT_TOKEN || '',
  telegramChat: env.TELEGRAM_CHAT_ID || '',
  telegramCommands: bool(env.TELEGRAM_COMMANDS_ENABLED, true),
  watchWallets: csv(env.WATCH_WALLETS),
  pollSeconds: num(env.WATCH_POLL_SECONDS, 8),
  copyOnlyNewTx: bool(env.COPY_ONLY_NEW_TX, true),
  copyMaxTradeSol: num(env.COPY_MAX_TRADE_SOL, 0.0015),
  copyMinSpendSol: num(env.COPY_MIN_WATCHED_SPEND_SOL, 0.05),
  slippageBps: int(env.COPY_SLIPPAGE_BPS, 300),
  copyDelayMaxSeconds: num(env.COPY_DELAY_MAX_SECONDS, 35),
  minWalletSignalScore: int(env.MIN_WALLET_SIGNAL_SCORE, 82),
  minLiquidityUsd: num(env.MIN_LIQUIDITY_USD, 25000),
  minVolume5mUsd: num(env.MIN_VOLUME_5M_USD, 5000),
  maxTokenAgeMinutes: num(env.MAX_TOKEN_AGE_MINUTES, 180),
  maxPriceImpactPct: num(env.MAX_PRICE_IMPACT_PCT, 8),
  maxMarketcapUsd: num(env.MAX_MARKETCAP_USD, 1500000),
  minBuySellRatio5m: num(env.MIN_BUY_SELL_RATIO_5M, 1.05),
  takeProfitPct: num(env.TAKE_PROFIT_PCT, 10),
  stopLossPct: num(env.STOP_LOSS_PCT, 6),
  timeoutMinutes: num(env.POSITION_TIMEOUT_MINUTES, 8),
  maxOpenPositions: int(env.MAX_OPEN_POSITIONS, 1),
  maxDailyLossUsd: num(env.MAX_DAILY_LOSS_USD, 0.75),
  reserveSol: num(env.RESERVE_SOL, 0.006),
  payoutWallet: env.PAYOUT_WALLET || '',
  blacklistMints: new Set(csv(env.BLACKLIST_MINTS))
};

const connection = new Connection(cfg.rpc, { commitment: 'confirmed' });
const SOL_MINT = 'So11111111111111111111111111111111111111112';
let wallet = null;
try {
  if (env.SERVER_WALLET_SECRET_KEY_BASE58) wallet = Keypair.fromSecretKey(bs58.decode(env.SERVER_WALLET_SECRET_KEY_BASE58));
} catch (e) { console.error('SERVER_WALLET_SECRET_KEY_BASE58 invalid:', e.message); }

const state = {
  startedAt: new Date().toISOString(),
  panic: cfg.panic,
  walletWatchRunning: false,
  loop: null,
  telegramLoop: null,
  lastTelegramUpdateId: 0,
  bootstrappedWallets: {},
  lastSeenSig: {},
  walletStats: {},
  events: [],
  alerts: [],
  decisions: [],
  positions: [],
  trades: [],
  daily: { date: today(), lossUsd: 0, copied: 0, rejected: 0, simulated: 0 },
  caches: { dex: new Map(), birdeye: new Map() }
};

function bool(v, d=false){ if(v===undefined || v==='') return d; return ['true','1','yes','on'].includes(String(v).toLowerCase()); }
function num(v,d){ const n=Number(v); return Number.isFinite(n)?n:d; }
function int(v,d){ const n=parseInt(v,10); return Number.isFinite(n)?n:d; }
function csv(v){ return (v||'').split(',').map(s=>s.trim()).filter(Boolean); }
function today(){ return new Date().toISOString().slice(0,10); }
function push(arr,item,max=200){ arr.unshift(item); if(arr.length>max) arr.length=max; }
function nowIso(){ return new Date().toISOString(); }
function short(x){ return x ? `${x.slice(0,5)}…${x.slice(-5)}` : ''; }
function auth(req,res,next){
  if(req.path === '/api/login') return next();
  if(req.cookies?.dream_session === cfg.sessionSecret) return next();
  if(req.path.startsWith('/api/')) return res.status(401).json({ ok:false, error:'unauthorized' });
  return next();
}
app.use(auth);

async function notify(text){
  const msg = `[Dream Engine V6]\n${text}`;
  push(state.alerts, { at: nowIso(), text: msg }, 120);
  if(!cfg.telegramToken || !cfg.telegramChat) return;
  try {
    await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ chat_id: cfg.telegramChat, text: msg, disable_web_page_preview: true })
    });
  } catch(e){ console.error('Telegram error:', e.message); }
}

async function rpc(method, params=[]){
  const r = await fetch(cfg.rpc, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ jsonrpc:'2.0', id:Date.now(), method, params }) });
  const j = await r.json();
  if(j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function getBalanceSol(){
  if(!wallet) return null;
  const lamports = await connection.getBalance(wallet.publicKey, 'confirmed');
  return lamports / LAMPORTS_PER_SOL;
}

async function getSignatures(address){
  return rpc('getSignaturesForAddress', [address, { limit: 10 }]);
}

async function getTransaction(sig){
  return rpc('getTransaction', [sig, { encoding:'jsonParsed', maxSupportedTransactionVersion: 0, commitment:'confirmed' }]);
}

function tokenDeltasForOwner(tx, owner){
  const pre = tx?.meta?.preTokenBalances || [];
  const post = tx?.meta?.postTokenBalances || [];
  const map = new Map();
  for(const b of pre){
    if(b.owner !== owner) continue;
    const key = `${b.mint}:${b.accountIndex}`;
    map.set(key, { mint:b.mint, pre: Number(b.uiTokenAmount?.uiAmount || 0), post:0, decimals:b.uiTokenAmount?.decimals || 0 });
  }
  for(const b of post){
    if(b.owner !== owner) continue;
    const key = `${b.mint}:${b.accountIndex}`;
    const row = map.get(key) || { mint:b.mint, pre:0, post:0, decimals:b.uiTokenAmount?.decimals || 0 };
    row.post = Number(b.uiTokenAmount?.uiAmount || 0);
    map.set(key,row);
  }
  return [...map.values()].map(x=>({ ...x, delta: x.post - x.pre })).filter(x=>Math.abs(x.delta)>0);
}

function solDeltaForAccount(tx, owner){
  const keys = tx?.transaction?.message?.accountKeys || [];
  const idx = keys.findIndex(k => (k.pubkey || k).toString() === owner);
  if(idx < 0) return 0;
  const pre = tx.meta?.preBalances?.[idx] || 0;
  const post = tx.meta?.postBalances?.[idx] || 0;
  return (post - pre) / LAMPORTS_PER_SOL;
}

function classifyTx(tx, owner){
  const deltas = tokenDeltasForOwner(tx, owner).filter(d => d.mint !== SOL_MINT);
  const solDelta = solDeltaForAccount(tx, owner);
  const bought = deltas.filter(d=>d.delta>0).sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta))[0];
  const sold = deltas.filter(d=>d.delta<0).sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta))[0];
  let type = 'UNKNOWN';
  if(bought && solDelta < -0.002) type = 'BUY_DETECTED';
  else if(sold && solDelta > 0.002) type = 'SELL_DETECTED';
  else if(bought) type = 'TOKEN_IN';
  else if(sold) type = 'TOKEN_OUT';
  return { type, mint: bought?.mint || sold?.mint || null, tokenDelta: bought?.delta || sold?.delta || 0, solDelta, deltas };
}

async function dexToken(mint){
  const cached = state.caches.dex.get(mint);
  if(cached && Date.now()-cached.t < 30000) return cached.v;
  const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
  const r = await fetch(url);
  if(!r.ok) throw new Error(`DexScreener ${r.status}`);
  const j = await r.json();
  const pairs = (j.pairs || []).filter(p => p.chainId === 'solana');
  const best = pairs.sort((a,b)=>(Number(b.liquidity?.usd||0)-Number(a.liquidity?.usd||0)))[0] || null;
  const val = { best, pairs };
  state.caches.dex.set(mint, { t:Date.now(), v:val });
  return val;
}

async function birdeyeOverview(mint){
  if(!cfg.birdeyeKey) return null;
  const cached = state.caches.birdeye.get(mint);
  if(cached && Date.now()-cached.t < 120000) return cached.v;
  const r = await fetch(`https://public-api.birdeye.so/defi/token_overview?address=${mint}`, {
    headers: { 'X-API-KEY': cfg.birdeyeKey, 'x-chain': 'solana' }
  });
  if(!r.ok) return { error:`Birdeye ${r.status}` };
  const j = await r.json();
  const v = j?.data || j;
  state.caches.birdeye.set(mint, { t:Date.now(), v });
  return v;
}

async function jupiterQuote(outputMint, solAmount){
  const amount = Math.floor(solAmount * LAMPORTS_PER_SOL);
  const params = new URLSearchParams({ inputMint: SOL_MINT, outputMint, amount: String(amount), slippageBps: String(cfg.slippageBps) });
  const headers = cfg.jupiterKey ? { 'x-api-key': cfg.jupiterKey } : {};
  const urls = [
    `${cfg.jupiterBase}/swap/v1/quote?${params}`,
    `${cfg.jupiterBase}/swap/v2/quote?${params}`,
    `https://quote-api.jup.ag/v6/quote?${params}`
  ];
  let lastErr = '';
  for(const url of urls){
    try{
      const r = await fetch(url, { headers });
      if(!r.ok){ lastErr = `${r.status}`; continue; }
      const j = await r.json();
      if(j?.outAmount) return j;
    }catch(e){ lastErr = e.message; }
  }
  throw new Error(`Jupiter quote failed ${lastErr}`);
}

async function jupiterSwapTx(quote){
  if(!wallet) throw new Error('No server hot wallet');
  const headers = { 'content-type':'application/json', ...(cfg.jupiterKey ? { 'x-api-key': cfg.jupiterKey } : {}) };
  const body = { quoteResponse: quote, userPublicKey: wallet.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' };
  const urls = [`${cfg.jupiterBase}/swap/v1/swap`, `${cfg.jupiterBase}/swap/v2/swap`, `https://quote-api.jup.ag/v6/swap`];
  let lastErr = '';
  for(const url of urls){
    try{
      const r = await fetch(url, { method:'POST', headers, body: JSON.stringify(body) });
      const j = await r.json().catch(()=>({}));
      if(r.ok && j?.swapTransaction) return j.swapTransaction;
      lastErr = j?.error || j?.message || `${r.status}`;
    }catch(e){ lastErr = e.message; }
  }
  throw new Error(`Jupiter swap failed ${lastErr}`);
}

async function executeBuy(mint, solAmount, reason){
  const bal = await getBalanceSol().catch(()=>0);
  if(!wallet) return { ok:false, simulated:true, reason:'No hot wallet set' };
  if(bal !== null && bal - solAmount < cfg.reserveSol) return { ok:false, reason:`Reserve protected. balance=${bal}` };
  const quote = await jupiterQuote(mint, solAmount);
  const priceImpact = Number(quote.priceImpactPct || 0) * 100;
  if(priceImpact > cfg.maxPriceImpactPct) return { ok:false, reason:`Price impact too high ${priceImpact.toFixed(2)}%` };
  if(cfg.dryRun){
    const trade = { at: nowIso(), type:'DRY_RUN_BUY', mint, solAmount, priceImpact, reason };
    push(state.trades, trade, 100); state.daily.simulated++;
    return { ok:true, dryRun:true, trade };
  }
  const swapB64 = await jupiterSwapTx(quote);
  const tx = VersionedTransaction.deserialize(Buffer.from(swapB64, 'base64'));
  tx.sign([wallet]);
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight:false, maxRetries:3 });
  const trade = { at: nowIso(), type:'REAL_BUY', mint, solAmount, sig, reason };
  push(state.trades, trade, 100); state.daily.copied++;
  state.positions.push({ mint, entryAt: nowIso(), solAmount, entrySig:sig, takeProfitPct:cfg.takeProfitPct, stopLossPct:cfg.stopLossPct, status:'OPEN' });
  return { ok:true, sig, trade };
}

function pairMetrics(pair){
  if(!pair) return {};
  const tx5 = pair.txns?.m5 || {};
  const buys = Number(tx5.buys || 0);
  const sells = Number(tx5.sells || 0);
  const ratio = sells > 0 ? buys/sells : (buys > 0 ? 99 : 0);
  const createdAt = pair.pairCreatedAt ? Number(pair.pairCreatedAt) : null;
  const ageMin = createdAt ? (Date.now()-createdAt)/60000 : null;
  return {
    symbol: pair.baseToken?.symbol || 'UNKNOWN',
    name: pair.baseToken?.name || '',
    pairUrl: pair.url,
    liquidityUsd: Number(pair.liquidity?.usd || 0),
    fdv: Number(pair.fdv || pair.marketCap || 0),
    volume5m: Number(pair.volume?.m5 || 0),
    priceChange5m: Number(pair.priceChange?.m5 || 0),
    buys5m: buys,
    sells5m: sells,
    buySellRatio5m: ratio,
    ageMin
  };
}

async function groqJudge(context){
  if(!cfg.groqKey) return { score:null, note:'Groq disabled' };
  try{
    const prompt = `Score this Solana copy-trade from 0-100. Return compact JSON only with score, verdict, reasons. Context: ${JSON.stringify(context).slice(0,5000)}`;
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method:'POST', headers:{ 'content-type':'application/json', authorization:`Bearer ${cfg.groqKey}` },
      body: JSON.stringify({ model: cfg.groqModel, messages:[{role:'user', content:prompt}], temperature:0.1, max_tokens:220 })
    });
    if(!r.ok) return { score:null, note:`Groq ${r.status}` };
    const j = await r.json();
    const text = j.choices?.[0]?.message?.content || '';
    const m = text.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : { score:null, note:text.slice(0,200) };
  } catch(e){ return { score:null, note:e.message }; }
}

async function scoreWalletEvent(event){
  const reasons = [];
  let score = 50;
  if(event.type !== 'BUY_DETECTED') return { score:0, verdict:'IGNORE_NOT_BUY', reasons:['Not a buy'] };
  if(cfg.blacklistMints.has(event.mint)) return { score:0, verdict:'BLACKLISTED', reasons:['Mint blacklisted'] };
  if(Math.abs(event.solDelta) < cfg.copyMinSpendSol){ score -= 18; reasons.push(`watched spend too small ${Math.abs(event.solDelta).toFixed(4)} SOL`); }
  else { score += 10; reasons.push('watched wallet spent meaningful SOL'); }
  if(event.delaySeconds > cfg.copyDelayMaxSeconds){ score -= 25; reasons.push(`late copy delay ${event.delaySeconds}s`); }
  else { score += 8; reasons.push('fresh wallet signal'); }

  let dex = null, bird = null, quote = null, groq = null;
  try { dex = await dexToken(event.mint); } catch(e){ reasons.push(`Dex error ${e.message}`); score -= 15; }
  const m = pairMetrics(dex?.best);
  if(m.liquidityUsd >= cfg.minLiquidityUsd){ score += 10; reasons.push(`liquidity ok $${Math.round(m.liquidityUsd)}`); } else { score -= 18; reasons.push(`liquidity weak $${Math.round(m.liquidityUsd||0)}`); }
  if(m.volume5m >= cfg.minVolume5mUsd){ score += 8; reasons.push(`5m volume ok $${Math.round(m.volume5m)}`); } else { score -= 8; reasons.push(`5m volume low $${Math.round(m.volume5m||0)}`); }
  if(m.buySellRatio5m >= cfg.minBuySellRatio5m){ score += 8; reasons.push(`buy/sell ok ${m.buySellRatio5m.toFixed(2)}`); } else { score -= 10; reasons.push(`sell pressure ratio ${m.buySellRatio5m.toFixed(2)}`); }
  if(m.ageMin !== null && m.ageMin <= cfg.maxTokenAgeMinutes){ score += 6; reasons.push(`fresh token ${m.ageMin.toFixed(1)}m`); }
  if(m.fdv && m.fdv > cfg.maxMarketcapUsd){ score -= 8; reasons.push(`FDV already high $${Math.round(m.fdv)}`); }
  if(m.priceChange5m < -18){ score -= 12; reasons.push(`falling knife 5m ${m.priceChange5m}%`); }
  if(m.priceChange5m > 4){ score += 4; reasons.push(`5m momentum ${m.priceChange5m}%`); }

  bird = await birdeyeOverview(event.mint).catch(e=>({error:e.message}));
  if(bird?.error) reasons.push(`Birdeye skipped: ${bird.error}`);

  try {
    quote = await jupiterQuote(event.mint, Math.min(cfg.copyMaxTradeSol, 0.001));
    const impactPct = Number(quote.priceImpactPct || 0) * 100;
    if(impactPct <= cfg.maxPriceImpactPct){ score += 8; reasons.push(`Jupiter route ok impact ${impactPct.toFixed(2)}%`); }
    else { score -= 20; reasons.push(`Jupiter impact high ${impactPct.toFixed(2)}%`); }
  } catch(e){ score -= 25; reasons.push(`No Jupiter route: ${e.message}`); }

  const hardScore = Math.max(0, Math.min(100, Math.round(score)));
  const ctx = { event, metrics:m, hardScore, reasons, birdeye:bird ? { symbol:bird.symbol, liquidity:bird.liquidity, marketCap:bird.marketCap } : null };
  groq = await groqJudge(ctx);
  let finalScore = hardScore;
  if(Number.isFinite(Number(groq?.score))) finalScore = Math.round((hardScore*0.75) + (Number(groq.score)*0.25));
  const verdict = finalScore >= cfg.minWalletSignalScore ? 'COPY_CANDIDATE' : 'REJECTED';
  return { score:finalScore, hardScore, verdict, reasons, metrics:m, groq, dexUrl:m.pairUrl || null };
}

async function processWalletTx(owner, sigInfo){
  const sig = sigInfo.signature;
  const tx = await getTransaction(sig).catch(e=>null);
  if(!tx?.meta) return;
  const c = classifyTx(tx, owner);
  if(c.type === 'UNKNOWN') return;
  const blockTime = tx.blockTime ? tx.blockTime*1000 : Date.now();
  const event = { at: nowIso(), owner, sig, type:c.type, mint:c.mint, tokenDelta:c.tokenDelta, solDelta:c.solDelta, delaySeconds: Math.round((Date.now()-blockTime)/1000), solscan:`https://solscan.io/tx/${sig}` };
  push(state.events, event, 300);
  const stats = state.walletStats[owner] ||= { buys:0, sells:0, tokenIn:0, tokenOut:0, copied:0, rejected:0, lastSeen:null };
  stats.lastSeen = nowIso();
  if(event.type === 'BUY_DETECTED') stats.buys++;
  if(event.type === 'SELL_DETECTED') stats.sells++;
  if(event.type === 'TOKEN_IN') stats.tokenIn++;
  if(event.type === 'TOKEN_OUT') stats.tokenOut++;

  if(event.type !== 'BUY_DETECTED' || !event.mint) {
    await notify(`${event.type}\nWallet: ${short(owner)}\nSOL delta: ${event.solDelta.toFixed(4)}\nTx: ${event.solscan}`);
    return;
  }
  const decision = await scoreWalletEvent(event);
  const row = { at: nowIso(), event, decision };
  push(state.decisions, row, 200);
  const headline = `${decision.verdict} score=${decision.score}\nWallet: ${short(owner)}\nToken: ${decision.metrics?.symbol || short(event.mint)}\nSpend: ${Math.abs(event.solDelta).toFixed(4)} SOL\nLiq: $${Math.round(decision.metrics?.liquidityUsd||0)} Vol5m: $${Math.round(decision.metrics?.volume5m||0)}\nReasons: ${decision.reasons.slice(0,4).join(' | ')}\n${decision.dexUrl || ''}\n${event.solscan}`;
  await notify(headline);

  if(decision.verdict !== 'COPY_CANDIDATE') { stats.rejected++; state.daily.rejected++; return; }
  if(!cfg.autoTrading || !cfg.copyTrading){ await notify(`COPY SKIPPED: AUTO_TRADING_ENABLED=${cfg.autoTrading}, COPYTRADE_ENABLED=${cfg.copyTrading}`); return; }
  if(state.panic){ await notify('COPY SKIPPED: panic mode enabled'); return; }
  if(state.positions.filter(p=>p.status==='OPEN').length >= cfg.maxOpenPositions){ await notify('COPY SKIPPED: max open positions reached'); return; }
  if(state.daily.lossUsd >= cfg.maxDailyLossUsd){ await notify('COPY SKIPPED: daily loss limit reached'); return; }
  const result = await executeBuy(event.mint, cfg.copyMaxTradeSol, `copy ${short(owner)} ${event.sig}`).catch(e=>({ ok:false, reason:e.message }));
  if(result.ok) stats.copied++;
  await notify(`COPY RESULT: ${JSON.stringify(result).slice(0,900)}`);
}

async function pollWallets(){
  if(state.daily.date !== today()) state.daily = { date: today(), lossUsd: 0, copied: 0, rejected: 0, simulated: 0 };
  for(const owner of cfg.watchWallets){
    try{
      const sigs = await getSignatures(owner);
      if(!sigs?.length) continue;
      if(!state.bootstrappedWallets[owner]){
        state.lastSeenSig[owner] = sigs[0].signature;
        state.bootstrappedWallets[owner] = true;
        state.walletStats[owner] ||= { buys:0, sells:0, tokenIn:0, tokenOut:0, copied:0, rejected:0, lastSeen:null };
        await notify(`Wallet watcher bootstrapped: ${short(owner)}\nLatest tx saved. New tx only from now.`);
        continue;
      }
      const last = state.lastSeenSig[owner];
      const fresh = [];
      for(const s of sigs){ if(s.signature === last) break; fresh.push(s); }
      if(fresh.length) state.lastSeenSig[owner] = sigs[0].signature;
      for(const s of fresh.reverse()) await processWalletTx(owner, s);
    } catch(e){ console.error('wallet poll error', owner, e.message); push(state.alerts, { at:nowIso(), text:`Wallet poll error ${short(owner)}: ${e.message}` }, 100); }
  }
}

function startWatch(){
  if(state.loop) clearInterval(state.loop);
  state.walletWatchRunning = true;
  state.loop = setInterval(pollWallets, Math.max(5,cfg.pollSeconds)*1000);
  pollWallets();
}
function stopWatch(){ if(state.loop) clearInterval(state.loop); state.loop = null; state.walletWatchRunning = false; }

async function pollTelegramCommands(){
  if(!cfg.telegramCommands || !cfg.telegramToken || !cfg.telegramChat) return;
  try{
    const r = await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/getUpdates?timeout=1&offset=${state.lastTelegramUpdateId+1}`);
    const j = await r.json();
    for(const u of j.result || []){
      state.lastTelegramUpdateId = Math.max(state.lastTelegramUpdateId, u.update_id);
      const text = (u.message?.text || '').trim().toLowerCase();
      const chat = String(u.message?.chat?.id || '');
      if(chat !== String(cfg.telegramChat)) continue;
      if(text === '/panic'){ state.panic = true; await notify('PANIC enabled from Telegram'); }
      if(text === '/resume'){ state.panic = false; await notify('PANIC disabled from Telegram'); }
      if(text === '/status'){ await notify(statusText()); }
      if(text === '/scan'){ await pollWallets(); await notify('Manual wallet poll done'); }
      if(text === '/stopwatch'){ stopWatch(); await notify('Wallet watcher stopped'); }
      if(text === '/startwatch'){ startWatch(); await notify('Wallet watcher started'); }
    }
  }catch(e){ console.error('telegram command error', e.message); }
}
function startTelegramLoop(){ if(state.telegramLoop) clearInterval(state.telegramLoop); state.telegramLoop = setInterval(pollTelegramCommands, 5000); }

function publicState(){
  return {
    startedAt:state.startedAt,
    panic:state.panic,
    walletWatchRunning:state.walletWatchRunning,
    loopActive:Boolean(state.loop),
    walletStats:state.walletStats,
    events:state.events.slice(0,60),
    decisions:state.decisions.slice(0,40),
    trades:state.trades.slice(0,40),
    positions:state.positions,
    alerts:state.alerts.slice(0,80),
    daily:state.daily,
    lastSeenSig:state.lastSeenSig
  };
}
function statusText(){
  return `Status\nDryRun=${cfg.dryRun}\nAuto=${cfg.autoTrading}\nCopy=${cfg.copyTrading}\nPanic=${state.panic}\nWallet=${wallet ? wallet.publicKey.toBase58() : 'none'}\nWatch=${cfg.watchWallets.map(short).join(', ')}\nEvents=${state.events.length}\nDecisions=${state.decisions.length}\nTrades=${state.trades.length}`;
}

app.post('/api/login', (req,res)=>{
  if(req.body?.password === cfg.password){ res.cookie('dream_session', cfg.sessionSecret, { httpOnly:true, sameSite:'lax', maxAge: 1000*60*60*24*7 }); return res.json({ ok:true }); }
  res.status(401).json({ ok:false, error:'bad password' });
});
app.post('/api/logout', (req,res)=>{ res.clearCookie('dream_session'); res.json({ok:true}); });
app.get('/api/status', async (req,res)=> res.json({ ok:true, cfg: safeCfg(), balanceSol: await getBalanceSol().catch(()=>null), wallet: wallet?.publicKey?.toBase58() || null, state: publicState() }));
app.post('/api/watch/start', async (req,res)=>{ startWatch(); await notify('Wallet Intelligence watcher started'); res.json({ok:true}); });
app.post('/api/watch/stop', async (req,res)=>{ stopWatch(); await notify('Wallet Intelligence watcher stopped'); res.json({ok:true}); });
app.post('/api/watch/poll', async (req,res)=>{ await pollWallets(); res.json({ok:true, state: publicState()}); });
app.post('/api/panic', async (req,res)=>{ state.panic = true; await notify('PANIC enabled from dashboard'); res.json({ok:true}); });
app.post('/api/resume', async (req,res)=>{ state.panic = false; await notify('PANIC disabled from dashboard'); res.json({ok:true}); });
app.post('/api/payout', async (req,res)=>{
  if(!wallet) return res.status(400).json({ok:false, error:'No hot wallet'});
  if(!cfg.payoutWallet) return res.status(400).json({ok:false, error:'No PAYOUT_WALLET'});
  const balance = await getBalanceSol();
  const requested = num(req.body?.sol, 0.001);
  const amount = Math.max(0, Math.min(requested, balance - cfg.reserveSol));
  if(amount <= 0) return res.json({ ok:false, error:'Reserve protected', balance });
  if(cfg.dryRun) return res.json({ ok:true, dryRun:true, amount, to:cfg.payoutWallet });
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(cfg.payoutWallet), lamports: Math.floor(amount*LAMPORTS_PER_SOL) }));
  const sig = await connection.sendTransaction(tx, [wallet]);
  await notify(`Manual payout sent ${amount} SOL\n${sig}`);
  res.json({ ok:true, sig, amount });
});

function safeCfg(){
  return {
    dryRun:cfg.dryRun, autoTrading:cfg.autoTrading, copyTrading:cfg.copyTrading, autoPayout:cfg.autoPayout,
    watchedWallets:cfg.watchWallets, pollSeconds:cfg.pollSeconds, copyMaxTradeSol:cfg.copyMaxTradeSol,
    minSignalScore:cfg.minWalletSignalScore, minLiquidityUsd:cfg.minLiquidityUsd, minVolume5mUsd:cfg.minVolume5mUsd,
    maxTokenAgeMinutes:cfg.maxTokenAgeMinutes, maxPriceImpactPct:cfg.maxPriceImpactPct, maxOpenPositions:cfg.maxOpenPositions,
    reserveSol:cfg.reserveSol, telegram:Boolean(cfg.telegramToken && cfg.telegramChat), groq:Boolean(cfg.groqKey), birdeye:Boolean(cfg.birdeyeKey), walletLoaded:Boolean(wallet)
  };
}

app.get('*', (req,res)=> res.sendFile(process.cwd() + '/public/index.html'));

const port = process.env.PORT || 8080;
app.listen(port, async ()=>{
  console.log(`Solana Dream Engine V6 Wallet Intelligence running on :${port}`);
  await notify(`V6 online. DryRun=${cfg.dryRun} Auto=${cfg.autoTrading} Copy=${cfg.copyTrading} Watch=${cfg.watchWallets.length}`);
  startWatch(); startTelegramLoop();
});
