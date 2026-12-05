import express from 'express';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { isIPv4 as netIsIPv4, isIPv6 as netIsIPv6 } from 'node:net';
import tls from 'node:tls';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { PDFParse } from 'pdf-parse';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { createFacilitatorConfig } from '@coinbase/x402';

// ---- config ----
const PAY_TO_EVM = process.env.X402_PAY_TO || '0xD7CDd563e8F6A249B076A702b7e2C233CCF3481d'; // Chris's Base wallet
const PAY_TO_SOL = process.env.X402_PAY_TO_SOL || 'E21AWkUtLz4BP7AaT82CF7v86Kmv4YzN4NAR1FQnEmqy'; // Chris's Solana wallet
const PRICE = '$0.005'; // USDC per request (half a cent)
const UTILS_PRICE = '$0.001'; // USDC per utility call (a tenth of a cent — matches X Pay-style pricing)
const VERIFY_PRICE = '$0.01'; // USDC per verification request
const ALPHA_PRICE = '$0.05'; // USDC per whale-alpha request (premium tier)
const VERDICT_PRICE = '$0.02'; // token verdict tier (the market-proven $0.02 price point)
const CHAT_PRICE = '$0.002'; // chat completions tier (the inference-gateway market price point)
const BUNDLE_PRICE = '$0.05'; // USDC per full-bundle call (premium tier)
const PACK_PRICE = '$0.025'; // USDC per mid-tier pack call (topic brief + expiring-soon + SOL spread)
const PORTFOLIO_PRICE = '$0.05'; // USDC per portfolio-generation call (agent portfolio builder)
const ANALYZE_PRICE = '$0.025'; // USDC per trade-analysis call (mechanical bot analysis)
const PANALYZE_PRICE = '$0.05'; // USDC per portfolio-analysis call (grade an existing portfolio)
const CHAIN_PRICE = '$0.003'; // USDC per chain-read request (matches proven x402 price point)
// Disposable-email domain blocklist (public GitHub list, refreshed daily; keyless)
let DISPOSABLE_DOMAINS = new Set();
async function refreshDisposableList() {
  try {
    const t = await fetchText('https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf', 15000);
    const s = new Set(t.split('\n').map(x => x.trim().toLowerCase()).filter(x => x && !x.startsWith('#')));
    if (s.size > 1000) { DISPOSABLE_DOMAINS = s; console.log(`disposable-email blocklist loaded (${s.size} domains)`); }
  } catch (e) { console.log('disposable-email blocklist refresh failed:', String((e && e.message) || e)); }
}
refreshDisposableList();
setInterval(refreshDisposableList, 24 * 3600 * 1000);
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
// EVM networks: the free openx402.ai facilitator only settles exact-scheme
// payments on Base. Other chains (eth/arbitrum/optimism/polygon/bsc) need
// Coinbase CDP facilitator keys — add them here if those are ever configured.
const EVM_NETWORKS = {
  base: 'eip155:8453',
};
const SOL_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'; // Solana mainnet
const API_URL = 'https://workspace-x402-paywall.onrender.com';
// ----------------

// Build the accepts array for a price across every supported network.
// Same EVM wallet works on all EVM chains; Solana uses the SOL wallet.
function acceptsFor(price) {
  const evm = Object.values(EVM_NETWORKS).map(network => ({
    scheme: 'exact', price, network, payTo: PAY_TO_EVM,
  }));
  return [...evm, { scheme: 'exact', price, network: SOL_NETWORK, payTo: PAY_TO_SOL }];
}

// ---- live multi-venue spread: top 5 CEXs + top 5 Solana DEXs, computed per request ----
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const STABLES = new Set(['USDC', 'USDT']);

async function fetchJson(url, timeoutMs = 8000) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      if (i < 2) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr;
}

// 5 major CEXs — each degrades gracefully if unreachable
const CEX_FETCHERS = {
  coinbase: async () => parseFloat((await fetchJson('https://api.coinbase.com/v2/prices/SOL-USD/spot')).data.amount),
  kraken: async () => parseFloat((await fetchJson('https://api.kraken.com/0/public/Ticker?pair=SOLUSD')).result.SOLUSD.c[0]),
  okx: async () => parseFloat((await fetchJson('https://www.okx.com/api/v5/market/ticker?instId=SOL-USDT')).data[0].last),
  bitstamp: async () => parseFloat((await fetchJson('https://www.bitstamp.net/api/v2/ticker/solusd/')).last),
  gateio: async () => parseFloat((await fetchJson('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOL_USDT'))[0].last),
};

async function topDexPrices(limit = 5) {
  const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${SOL_MINT}`);
  const pairs = (d.pairs || []).filter(p =>
    p.chainId === 'solana' && STABLES.has(p.quoteToken?.symbol) && parseFloat(p.priceUsd) > 0
  );
  // top distinct DEXes by 24h volume
  const seen = new Set();
  const out = {};
  for (const p of pairs.sort((a, b) => (b.volume?.h24 || 0) - (a.volume?.h24 || 0))) {
    if (seen.has(p.dexId)) continue;
    seen.add(p.dexId);
    out[p.dexId] = parseFloat(p.priceUsd);
    if (Object.keys(out).length >= limit) break;
  }
  return out;
}

async function latestSpread(notional = 1000) {
  const cexEntries = await Promise.allSettled(
    Object.entries(CEX_FETCHERS).map(async ([name, fn]) => [name, await fn()])
  );
  const cex = {};
  for (const r of cexEntries) {
    if (r.status === 'fulfilled') {
      const [name, price] = r.value;
      if (Number.isFinite(price) && price > 0) cex[name] = +price.toFixed(4);
    }
  }
  let dex = {};
  try { dex = await topDexPrices(5); } catch { /* dex leg optional */ }

  const all = { ...cex, ...Object.fromEntries(Object.entries(dex).map(([k, v]) => [`dex:${k}`, v])) };
  const names = Object.keys(all);
  if (names.length < 2) throw new Error('not enough venues reachable');

  let buy = names[0], sell = names[0];
  for (const n of names) {
    if (all[n] < all[buy]) buy = n;
    if (all[n] > all[sell]) sell = n;
  }
  const gross = (all[sell] - all[buy]) / all[buy] * 100;
  // est. net: ~0.25% round-trip taker costs + $20 fixed move cost amortized over notional
  const estNet = gross - 0.25 - 20 / notional * 100;

  return {
    ts_utc: new Date().toISOString(),
    asset: 'SOL',
    cex,
    dex,
    venues_reporting: names.length,
    widest_spread: {
      buy_at: buy,
      buy_price: all[buy],
      sell_at: sell,
      sell_price: all[sell],
      gross_pct: +gross.toFixed(4),
      gross_bps: +(gross * 100).toFixed(2),
      est_net_pct: +estNet.toFixed(4),
      est_net_bps: +(estNet * 100).toFixed(2),
    },
    notional_usd: notional,
  };
}

// ---- Base chain spreads: cross-DEX spreads for a Base token (DexScreener, no key) ----
const BASE_WETH = '0x4200000000000000000000000000000000000006';

async function baseSpreadSnapshot(token, notional = 1000) {
  const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${token}`, 10000);
  const pairs = (d.pairs || []).filter(p =>
    p.chainId === 'base' && parseFloat(p.priceUsd) > 0
  );
  if (!pairs.length) throw new Error('no Base pairs found for token');
  // top distinct DEXes by 24h volume
  const seen = new Set();
  const dex = {};
  for (const p of pairs.sort((a, b) => (b.volume?.h24 || 0) - (a.volume?.h24 || 0))) {
    if (seen.has(p.dexId)) continue;
    seen.add(p.dexId);
    dex[p.dexId] = parseFloat(p.priceUsd);
    if (Object.keys(dex).length >= 5) break;
  }
  const names = Object.keys(dex);
  if (names.length < 2) throw new Error('fewer than 2 Base DEX venues quoting this token');

  let buy = names[0], sell = names[0];
  for (const n of names) {
    if (dex[n] < dex[buy]) buy = n;
    if (dex[n] > dex[sell]) sell = n;
  }
  const gross = (dex[sell] - dex[buy]) / dex[buy] * 100;
  // est. net: ~0.3% round-trip DEX fees + $20 fixed move cost amortized over notional
  const estNet = gross - 0.3 - 20 / notional * 100;

  return {
    ts_utc: new Date().toISOString(),
    chain: 'base',
    asset: pairs[0].baseToken?.symbol || null,
    token,
    dex: Object.fromEntries(Object.entries(dex).map(([k, v]) => [k, +v.toFixed(6)])),
    venues_reporting: names.length,
    widest_spread: {
      buy_at: buy,
      buy_price: +dex[buy].toFixed(6),
      sell_at: sell,
      sell_price: +dex[sell].toFixed(6),
      gross_pct: +gross.toFixed(4),
      est_net_pct: +estNet.toFixed(4),
    },
    notional_usd: notional,
  };
}

const CDP_KEY_ID = process.env.CDP_API_KEY_ID;
const CDP_KEY_SECRET = process.env.CDP_API_KEY_SECRET;
const facilitatorClient = (CDP_KEY_ID && CDP_KEY_SECRET)
  ? new HTTPFacilitatorClient(createFacilitatorConfig(CDP_KEY_ID, CDP_KEY_SECRET))
  : new HTTPFacilitatorClient({ url: 'https://facilitator.openx402.ai' });
console.log(`facilitator: ${CDP_KEY_ID ? 'CDP (api.cdp.coinbase.com)' : 'openx402.ai (fallback)'}`);
const resourceServer = new x402ResourceServer(facilitatorClient);
for (const net of Object.values(EVM_NETWORKS)) {
  resourceServer.register(net, new ExactEvmScheme());
}
resourceServer.register(SOL_NETWORK, new ExactSvmScheme());
// Bazaar discovery: Coinbase's Bazaar only indexes settlements whose payment
// payload echoes extensions.bazaar, so every route declares it below.
resourceServer.registerExtension(bazaarResourceServerExtension);
// If the client didn't echo the bazaar extension, fill it in server-side.
// These fields sit outside the payment signature, so this is safe.
resourceServer.onBeforeVerify(async ({ paymentPayload, declaredExtensions, transportContext }) => {
  if (!paymentPayload.extensions?.bazaar && declaredExtensions?.bazaar) {
    paymentPayload.extensions = { ...paymentPayload.extensions, bazaar: declaredExtensions.bazaar };
  }
  // Hand-rolled payers (common in agent frameworks) often omit the payload's
  // `resource` object. Bazaar's discovery extraction reads resource.url at
  // settlement and throws without it, so those settlements never index even
  // though the payment succeeds. Fill resource from the matched route's
  // config, mirroring the resource object this server puts in its own 402
  // responses (which spec-compliant clients echo back verbatim).
  if (!paymentPayload.resource?.url) {
    try {
      const reqCtx = transportContext?.request;
      const adapter = reqCtx?.adapter;
      const method = String(reqCtx?.method || adapter?.getMethod?.() || 'GET').toUpperCase();
      const path = String(reqCtx?.path || adapter?.getPath?.() || '').split('?')[0];
      const cfg = PAYWALL_CFG[`${method} ${path}`];
      const url = adapter?.getUrl?.() || (path ? API_URL + path : '');
      if (url) {
        const resource = {
          url,
          description: cfg?.description || '',
          mimeType: cfg?.mimeType || 'application/json',
        };
        if (cfg?.serviceName !== undefined) resource.serviceName = cfg.serviceName;
        if (cfg?.tags !== undefined) resource.tags = cfg.tags;
        if (cfg?.iconUrl !== undefined) resource.iconUrl = cfg.iconUrl;
        paymentPayload.resource = { ...(paymentPayload.resource || {}), ...resource };
      }
    } catch { /* a failed fill must never break verification */ }
  }
});

// Build the Bazaar discovery extension for a route from its query params
// ([{ n, req, d }] -> input schema agents can call).
function bazaarExt(params) {
  const properties = {};
  const required = [];
  const input = {};
  for (const p of params || []) {
    properties[p.n] = { type: 'string', description: p.d || '' };
    if (p.req) required.push(p.n);
    // example value so the Bazaar validator sees required params present
    input[p.n] = p.def !== undefined ? String(p.def) : 'example';
  }
  // declareDiscoveryExtension returns the full { bazaar: { info, schema } } map
  return declareDiscoveryExtension({
    method: 'GET',
    ...(Object.keys(properties).length
      ? {
          input,
          inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
        }
      : {}),
  });
}


// ================= MASTER API (39 endpoints, data-driven) =================
const MASTER_UA = { 'User-Agent': 'x402-master-api/1.0 (contact: ctiernan21@gmail.com)' };
const UA = MASTER_UA; // alias used inside MASTER_APIS
const AI_PRICE = '$0.01'; // master API: AI inference tier

async function fetchUpstream(url, timeoutMs = 12000, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const ct = r.headers.get('content-type') || '';
    return ct.includes('json') ? await r.json() : await r.text();
  } finally {
    clearTimeout(t);
  }
}

// Retry wrapper: transient upstream failures (429/5xx/timeouts) retry with
// backoff instead of immediately 502ing a paid call.
async function fetchUpstreamRetry(url, timeoutMs = 12000, headers = {}, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchUpstream(url, timeoutMs, headers);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

// Simple in-memory cache: avoids re-hitting rate-limited upstreams
// (GeckoTerminal, CoinGecko) on every paid call.
const _cache = new Map();
async function fetchUpstreamCached(url, ttlMs = 300000, timeoutMs = 12000, headers = {}) {
  const now = Date.now();
  const hit = _cache.get(url);
  if (hit && now - hit.t < ttlMs) return hit.d;
  const d = await fetchUpstreamRetry(url, timeoutMs, headers);
  _cache.set(url, { t: now, d });
  // bound cache size
  if (_cache.size > 500) _cache.delete(_cache.keys().next().value);
  return d;
}

const masterNum = (v, dflt, min, max) => {
  let n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < min) n = dflt;
  return Math.min(n, max);
};
const num = masterNum; // alias used inside MASTER_APIS url builders

const asArr = v => { if (Array.isArray(v)) return v; try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } };
const stripTags = s => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const todayPath = () => { const d = new Date(); return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}` };
const KALSHI_GAME_SERIES = { nhl: 'KXNHLGAME', nba: 'KXNBAGAME', nfl: 'KXNFLGAME', mlb: 'KXMLBGAME', fifa: 'KXWCGAME' };
const ESPN_LEAGUES = { nhl: 'hockey/nhl', nba: 'basketball/nba', nfl: 'football/nfl', mlb: 'baseball/mlb', fifa: 'soccer/fifa.world', epl: 'soccer/eng.1', 'fifa-qual': 'soccer/fifa.worldq.uefa' };
const decHtml = s => String(s ?? '').replace(/&#039;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const MASTER_APIS = [
  // AI inference (highest-value x402 category)
  { path: '/ai/ask', price: PRICE, tag: 'AI', summary: 'Ask an LLM anything: sends a text prompt and returns the generated answer as text - general-purpose inference (reasoning, drafting, summarization, Q&A) for agents without their own model key',
    params: [{ n: 'prompt', req: true, d: 'Requires a text string prompt for the LLM' }],
    url: q => `https://text.pollinations.ai/${encodeURIComponent(q.prompt)}`,
    map: d => ({ response: typeof d === 'string' ? d : JSON.stringify(d) }) },
  { path: '/ai/image', price: AI_PRICE, tag: 'AI', summary: 'Generates a 1024x1024 image from a text description and returns a ready-to-use image URL - illustrations, thumbnails and visual assets on demand',
    params: [{ n: 'prompt', req: true, d: 'Requires a text string describing the image to generate' }],
    url: q => `https://image.pollinations.ai/prompt/${encodeURIComponent(q.prompt)}?width=1024&height=1024&nologo=true`,
    map: (d, q) => ({ image_url: `https://image.pollinations.ai/prompt/${encodeURIComponent(q.prompt)}?width=1024&height=1024&nologo=true` }),
    passthrough: true },
  { path: '/ai/models', price: UTILS_PRICE, tag: 'AI', summary: 'Returns a JSON array of the AI models this API can serve (live from the upstream provider), each with name, description and capabilities',
    params: [],
    url: () => 'https://text.pollinations.ai/models',
    map: d => (Array.isArray(d) ? d : []).map(m => ({ name: m.name, description: m.description, reasoning: !!m.reasoning, vision: !!m.vision, audio: !!m.audio, tools: !!m.tools, input: m.input_modalities || [], output: m.output_modalities || [], aliases: m.aliases || [] })) },

  // Prediction markets
  { path: '/markets/polymarket', price: PRICE, tag: 'Markets', summary: 'Returns a JSON array of live Polymarket prediction market events with odds and volume',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of results to return (default 5)', def: 5 }],
    url: q => `https://gamma-api.polymarket.com/events?limit=${num(q.limit, 5, 1, 20)}&active=true&closed=false`,
    map: d => (Array.isArray(d) ? d : []).map(e => ({ title: e.title, slug: e.slug, volume: e.volume, end: e.endDate, markets: (e.markets || []).slice(0, 3).map(m => ({ q: m.question, yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) })) },
// Politics + global pack (added Oct 24, 2026)
  { path: '/politics/markets', price: PRICE, tag: 'Politics', summary: 'Returns a JSON array of live Polymarket politics events (US and global) with odds and volume',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of results to return (default 5)', def: 5 }],
    url: q => `https://gamma-api.polymarket.com/events?limit=${num(q.limit, 5, 1, 20)}&active=true&closed=false&tag_slug=politics`,
    map: d => (Array.isArray(d) ? d : []).map(e => ({ title: e.title, slug: e.slug, volume: e.volume, end: e.endDate, markets: (e.markets || []).slice(0, 3).map(m => ({ q: m.question, yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) })) },
  { path: '/politics/polymarket', price: PRICE, tag: 'Politics', summary: 'Returns a JSON array of live Polymarket politics events (US and global) with odds and volume - same data as /politics/markets, named to mirror /politics/kalshi',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of results to return (default 5)', def: 5 }],
    url: q => `https://gamma-api.polymarket.com/events?limit=${num(q.limit, 5, 1, 20)}&active=true&closed=false&tag_slug=politics`,
    map: d => (Array.isArray(d) ? d : []).map(e => ({ title: e.title, slug: e.slug, volume: e.volume, end: e.endDate, markets: (e.markets || []).slice(0, 3).map(m => ({ q: m.question, yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) })) },
  { path: '/politics/kalshi', price: PRICE, tag: 'Politics', summary: 'Returns a JSON array of Kalshi politics market events with prices in dollars (implied probability) and volume - default series is KXFEDEND (Will Trump end the Federal Reserve); pass any politics series ticker (2,000+ exist, e.g. KXPARTYLEAVE, KXELECTIONBILL)',
    params: [{ n: 'series', req: false, d: 'Kalshi politics series ticker (default KXFEDEND)', def: 'KXFEDEND' }, { n: 'limit', req: false, d: 'Integer 1-20, number of events to return (default 5)', def: 5 }],
    url: q => `https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${encodeURIComponent(q.series || 'KXFEDEND')}&status=open&with_nested_markets=true&limit=${num(q.limit, 5, 1, 20)}`,
    map: d => (d.events || []).map(e => ({ title: e.title, sub: e.sub_title, series: e.series_ticker, markets: (e.markets || []).slice(0, 4).map(m => ({ outcome: m.yes_sub_title, last: m.last_price_dollars, yes_bid: m.yes_bid_dollars, yes_ask: m.yes_ask_dollars, volume: m.volume_fp, close: m.close_time })) })) },
  { path: '/politics/headlines', price: PRICE, tag: 'Politics', summary: 'Returns a JSON array of today\'s top global news stories (Wikipedia In the News - politics, conflicts, elections, diplomacy) with the article topics for each story',
    params: [],
    url: () => `https://api.wikimedia.org/feed/v1/wikipedia/en/featured/${todayPath()}`,
    map: d => (d.news || []).slice(0, 8).map(n => ({ story: stripTags(n.story), topics: (n.links || []).slice(0, 4).map(l => l.titles?.normalized).filter(Boolean) })) },
  { path: '/markets/fear-greed', price: PRICE, tag: 'Markets', summary: 'Returns a JSON object with the current Crypto Fear and Greed Index value (0-100), its classification (Extreme Fear to Extreme Greed) and the reading timestamp',
    params: [{ n: 'days', req: false, d: 'Integer 1-7, include that many recent daily readings (default 1)', def: 1 }],
    url: q => `https://api.alternative.me/fng/?limit=${num(q.days, 1, 1, 7)}`,
    map: d => ({ readings: (d.data || []).map(r => ({ value: Number(r.value), classification: r.value_classification, timestamp: r.timestamp })) }) },
  { path: '/defi/stablecoins', price: PRICE, tag: 'DeFi', summary: 'Returns a JSON array of the top stablecoins by circulating supply with live price and peg type - for peg-deviation and stablecoin market monitoring',
    params: [{ n: 'limit', req: false, d: 'Integer 1-50, number of stablecoins to return (default 25)', def: 25 }],
    url: () => 'https://stablecoins.llama.fi/stablecoins?includePrices=true',
    map: (d, q) => [...(d.peggedAssets || [])].sort((a, b) => (b.circulating?.peggedUSD || 0) - (a.circulating?.peggedUSD || 0)).slice(0, num(q.limit, 25, 1, 50)).map(a => ({ symbol: a.symbol, name: a.name, price: a.price, peg: a.pegType, circulating_usd: a.circulating?.peggedUSD, change_7d_usd: (a.circulating?.peggedUSD || 0) - (a.circulatingPrevWeek?.peggedUSD || 0) })) },
  { path: '/defi/protocols', price: PRICE, tag: 'DeFi', summary: 'Returns a JSON array of the top DeFi protocols by total value locked (TVL) with 1-day and 7-day TVL change percentages and category',
    params: [{ n: 'limit', req: false, d: 'Integer 1-50, number of protocols to return (default 30)', def: 30 }],
    url: () => 'https://api.llama.fi/protocols',
    map: (d, q) => [...(Array.isArray(d) ? d : [])].sort((a, b) => (b.tvl || 0) - (a.tvl || 0)).slice(0, num(q.limit, 30, 1, 50)).map(p => ({ name: p.name, symbol: p.symbol, tvl: p.tvl, change_1d_pct: p.change_1d, change_7d_pct: p.change_7d, category: p.category, chains: (p.chains || []).length })) },
  { path: '/edgar/company', price: PRICE, tag: 'Finance', summary: 'Returns a JSON object resolving a US stock ticker to its SEC EDGAR company record: CIK number, legal company name and the EDGAR submissions URL for filings',
    params: [{ n: 'ticker', req: true, d: 'US stock ticker symbol (e.g. AAPL, NVDA, TSLA)' }],
    headers: { 'User-Agent': 'SpreadPaywallAPI/1.0 ctiernan21@gmail.com' },
    url: () => 'https://www.sec.gov/files/company_tickers.json',
    map: (d, q) => { const t = String(q.ticker || '').toUpperCase(); const hit = Object.values(d || {}).find(x => x.ticker === t); return hit ? { ticker: hit.ticker, cik: hit.cik_str, name: hit.title, submissions_url: `https://data.sec.gov/submissions/CIK${String(hit.cik_str).padStart(10, '0')}.json` } : { error: 'ticker not found in SEC EDGAR company list', ticker: t }; } },
  { path: '/sports/ufc', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of UFC events from the ESPN MMA scoreboard with status and the fight card: each bout with both fighters and the odds summary when ESPN carries one',
    params: [{ n: 'limit', req: false, d: 'Integer 1-10, number of events to return (default 3)', def: 3 }],
    url: () => 'https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard',
    map: (d, q) => (d.events || []).slice(0, num(q.limit, 3, 1, 10)).map(e => ({ name: e.name, date: e.date, status: e.status?.type?.description || null, fights: (e.competitions || []).map(c => ({ fighters: (c.competitors || []).map(x => x.athlete?.displayName).filter(Boolean), status: c.status?.type?.description || null, odds: (c.odds || [])[0]?.details || null })) })) },
  { path: '/sports/ufc-odds', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of live Polymarket UFC markets (fight winner markets and UFC futures) with current Yes/No prices per outcome',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of events to return (default 5)', def: 5 }],
    url: q => `https://gamma-api.polymarket.com/events?limit=${num(q.limit, 5, 1, 20)}&active=true&closed=false&tag_slug=ufc`,
    map: d => (Array.isArray(d) ? d : []).map(e => ({ title: e.title, slug: e.slug, volume: e.volume, markets: (e.markets || []).slice(0, 5).map(m => ({ subject: m.groupItemTitle ?? null, q: m.question, yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) })) },
  { path: '/ref/countries', price: PRICE, tag: 'Reference', summary: 'Returns country profiles from the World Bank: name, capital, region, income level and coordinates for one country by ISO code (e.g. US, DE, JP) or code=all for every country',
    params: [{ n: 'code', req: false, d: 'ISO 3166 country code (2 or 3 letters) or all (default US)', def: 'US' }],
    url: q => String(q.code || 'US').toLowerCase() === 'all' ? 'https://api.worldbank.org/v2/country/all?format=json&per_page=300' : `https://api.worldbank.org/v2/country/${encodeURIComponent(q.code || 'US')}?format=json`,
    map: d => ((Array.isArray(d) ? d[1] : null) || []).filter(c => c.region?.id !== 'NA').map(c => ({ code: c.id, name: c.name, capital: c.capitalCity, region: c.region?.value, income_level: c.incomeLevel?.value, longitude: c.longitude, latitude: c.latitude })) },
  // Kalshi + sports + fun pack (added Oct 24, 2026)
  { path: '/markets/kalshi', price: PRICE, tag: 'Markets', summary: 'Returns a JSON array of live Kalshi prediction market events with prices in dollars (implied probability), volume and close times - politics, economics, sports, climate, tech and more',
    params: [{ n: 'series', req: false, d: 'Optional Kalshi series ticker filter, e.g. KXFED or KXNHLGAME' }, { n: 'limit', req: false, d: 'Integer 1-20, number of events to return (default 5)', def: 5 }],
    url: q => `https://api.elections.kalshi.com/trade-api/v2/events?status=open&with_nested_markets=true&limit=${num(q.limit, 5, 1, 20)}${q.series ? `&series_ticker=${encodeURIComponent(q.series)}` : ''}`,
    map: d => (d.events || []).map(e => ({ title: e.title, sub: e.sub_title, series: e.series_ticker, markets: (e.markets || []).slice(0, 4).map(m => ({ outcome: m.yes_sub_title, last: m.last_price_dollars, yes_bid: m.yes_bid_dollars, yes_ask: m.yes_ask_dollars, volume: m.volume_fp, close: m.close_time })) })) },
  { path: '/sports/kalshi', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of Kalshi game-winner markets for a league (NHL, NBA, NFL, MLB, FIFA World Cup) with live bid/ask/last prices in dollars = implied win probability for each team',
    params: [{ n: 'sport', req: false, d: 'League: nhl, nba, nfl, mlb or fifa (default nhl)', def: 'nhl' }, { n: 'limit', req: false, d: 'Integer 1-20, number of games to return (default 8)', def: 8 }],
    url: q => `https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${KALSHI_GAME_SERIES[String(q.sport || 'nhl').toLowerCase()] || 'KXNHLGAME'}&status=open&with_nested_markets=true&limit=${num(q.limit, 8, 1, 20)}`,
    map: d => (d.events || []).map(e => ({ game: e.title, sub: e.sub_title, series: e.series_ticker, close: (e.markets || [])[0]?.close_time, sides: (e.markets || []).map(m => ({ team: m.yes_sub_title, last: m.last_price_dollars, yes_bid: m.yes_bid_dollars, yes_ask: m.yes_ask_dollars, volume: m.volume_fp })) })) },
  { path: '/sports/polymarket', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of Polymarket sports markets for a league (NHL, NBA, NFL, MLB, EPL, soccer) - futures and game markets with odds, mirroring /sports/kalshi on the other venue',
    params: [{ n: 'league', req: false, d: 'nhl | nba | nfl | mlb | epl | soccer (default nba)', def: 'nba' }, { n: 'limit', req: false, d: 'Integer 1-20, number of events to return (default 5)', def: 5 }],
    url: q => `https://gamma-api.polymarket.com/events?limit=${num(q.limit, 5, 1, 20)}&active=true&closed=false&tag_slug=${String(q.league || 'nba').toLowerCase().replace(/[^a-z]/g, '')}`,
    map: d => (Array.isArray(d) ? d : []).map(e => ({ title: e.title, slug: e.slug, volume: e.volume, markets: (e.markets || []).slice(0, 5).map(m => ({ subject: m.groupItemTitle ?? null, q: m.question, yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) })) },
  { path: '/sports/scores', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of games for a league (NHL, NBA, NFL, MLB, FIFA World Cup, EPL, FIFA qualifiers) with live scores, status/clock and betting odds (spread, over/under, details, provider) when available',
    params: [{ n: 'sport', req: false, d: 'League: nhl, nba, nfl, mlb, fifa, epl or fifa-qual (default nhl)', def: 'nhl' }],
    url: q => `https://site.api.espn.com/apis/site/v2/sports/${ESPN_LEAGUES[String(q.sport || 'nhl').toLowerCase()] || 'hockey/nhl'}/scoreboard`,
    map: d => (d.events || []).map(e => { const c = (e.competitions || [])[0] || {}; const cs = c.competitors || []; const home = cs.find(x => x.homeAway === 'home') || cs[1] || {}; const away = cs.find(x => x.homeAway === 'away') || cs[0] || {}; const o = (c.odds || [])[0]; return { game: e.name, date: e.date, status: e.status?.type?.description, detail: e.status?.type?.detail, clock: e.status?.displayClock, period: e.status?.period, home: { team: home.team?.displayName, abbr: home.team?.abbreviation, score: home.score }, away: { team: away.team?.displayName, abbr: away.team?.abbreviation, score: away.score }, ...(o ? { odds: { details: o.details, spread: o.spread, over_under: o.overUnder, provider: o.provider?.name } } : {}) }; }) },
  { path: '/fun/trivia', price: PRICE, tag: 'Fun', summary: 'Returns a JSON array of trivia questions with category, difficulty, the correct answer and all answer options (Open Trivia DB)',
    params: [{ n: 'amount', req: false, d: 'Integer 1-10, number of questions (default 1)', def: 1 }, { n: 'difficulty', req: false, d: 'Optional difficulty filter: easy, medium or hard' }],
    url: q => `https://opentdb.com/api.php?amount=${num(q.amount, 1, 1, 10)}&type=multiple${q.difficulty ? `&difficulty=${encodeURIComponent(q.difficulty)}` : ''}`,
    map: d => (d.results || []).map(r => ({ category: decHtml(r.category), difficulty: r.difficulty, question: decHtml(r.question), correct_answer: decHtml(r.correct_answer), answers: [r.correct_answer, ...(r.incorrect_answers || [])].map(decHtml) })) },
  { path: '/fun/joke', price: PRICE, tag: 'Fun', summary: 'Returns a random joke (safe-mode) as a JSON object with the joke text or a setup/delivery pair - categories include Programming, Misc, Pun, Spooky, Christmas or Any',
    params: [{ n: 'category', req: false, d: 'Joke category: Any, Programming, Misc, Pun, Spooky or Christmas (default Any)', def: 'Any' }],
    url: q => `https://v2.jokeapi.dev/joke/${encodeURIComponent(q.category || 'Any')}?amount=1&safe-mode`,
    map: d => d.error ? { error: 'no joke found for that category' } : ({ category: d.category, type: d.type, ...(d.joke ? { joke: d.joke } : { setup: d.setup, delivery: d.delivery }) }) },
  { path: '/fun/pokemon', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with Pokedex data for a Pokemon by name (or a random one): types, abilities, base stats and sprite URL',
    params: [{ n: 'name', req: false, d: 'Pokemon name, e.g. pikachu (omit for a random Pokemon)' }],
    url: q => `https://pokeapi.co/api/v2/pokemon/${q.name ? encodeURIComponent(String(q.name).toLowerCase()) : (1 + Math.floor(Math.random() * 1025))}`,
    map: d => ({ id: d.id, name: d.name, height_m: d.height / 10, weight_kg: d.weight / 10, types: (d.types || []).map(t => t.type.name), abilities: (d.abilities || []).map(a => a.ability.name), stats: Object.fromEntries((d.stats || []).map(s => [s.stat.name, s.base_stat])), sprite: d.sprites?.front_default }) },
  { path: '/fun/xkcd', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with an xkcd comic (latest by default, or by number): title, image URL and alt text',
    params: [{ n: 'num', req: false, d: 'Optional comic number (omit for the latest comic)' }],
    url: q => q.num ? `https://xkcd.com/${num(q.num, 1, 1, 999999)}/info.0.json` : 'https://xkcd.com/info.0.json',
    map: d => ({ num: d.num, title: d.safe_title, img: d.img, alt: d.alt, date: `${d.year}-${d.month}-${d.day}` }) },
  { path: '/fun/chuck', price: PRICE, tag: 'Fun', summary: 'Returns a random Chuck Norris joke as a JSON object',
    params: [{ n: 'category', req: false, d: 'Optional category, e.g. dev, movie, food, science, sport' }],
    url: q => `https://api.chucknorris.io/jokes/random${q.category ? `?category=${encodeURIComponent(q.category)}` : ''}`,
    map: d => ({ joke: d.value, categories: d.categories }) },
  { path: '/fun/dog', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with a random dog photo URL and its breed',
    params: [],
    url: () => 'https://dog.ceo/api/breeds/image/random',
    map: d => ({ image: d.message, breed: (String(d.message || '').split('/breeds/')[1] || '').split('/')[0] || null }) },
  { path: '/fun/advice', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with a random piece of advice',
    params: [],
    url: () => 'https://api.adviceslip.com/advice',
    map: d => ({ advice: d.slip?.advice, id: d.slip?.id }) },
  { path: '/fun/fact', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with a random interesting fact and its source',
    params: [],
    url: () => 'https://uselessfacts.jsph.pl/api/v2/facts/random?language=en',
    map: d => ({ fact: d.text, source: d.source }) },


  // Crypto
  { path: '/crypto/prices', price: PRICE, tag: 'Crypto', summary: 'Returns a JSON array of top cryptocurrencies by market cap with USD prices',
    params: [{ n: 'limit', req: false, d: 'Integer 1-50, number of results to return (default 10)', def: 10 }],
    url: q => `https://api.coinlore.net/api/tickers/?start=0&limit=${num(q.limit, 10, 1, 50)}`,
    map: d => (d.data || []).map(c => ({ symbol: c.symbol, name: c.name, price_usd: c.price_usd, change_24h: c.percent_change_24h, market_cap: c.market_cap_usd, volume_24h: c.volume24 })) },
  { path: '/crypto/ohlcv', price: PRICE, tag: 'Crypto', summary: 'Returns the latest OHLCV candles (open, high, low, close, volume) for a crypto coin such as btc-bitcoin - price history for charting, backtests and momentum checks without a market-data subscription',
    params: [{ n: 'coin', req: true, d: 'Requires a coin ID string in format slug-symbol, e.g. btc-bitcoin' }],
    url: q => `https://api.coinpaprika.com/v1/coins/${encodeURIComponent(q.coin)}/ohlcv/latest/`,
    map: d => (Array.isArray(d) ? d : [d]).slice(0, 5).map(c => ({ time: c.time_open, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })) },
  { path: '/btc/fees', price: PRICE, tag: 'Crypto', summary: 'Returns a JSON object with current Bitcoin network fee estimates in satoshis per vByte',
    params: [],
    url: () => `https://mempool.space/api/v1/fees/recommended`,
    map: d => ({ fastest: d.fastestFee, half_hour: d.halfHourFee, hour: d.hourFee, economy: d.economyFee, minimum: d.minimumFee }) },

  // DeFi
  { path: '/defi/tvl', price: PRICE, tag: 'DeFi', summary: 'Returns a JSON array of total value locked figures across 468 blockchain chains',
    params: [],
    url: () => `https://api.llama.fi/v2/chains`,
    map: d => (Array.isArray(d) ? d : []).sort((a, b) => (b.tvl || 0) - (a.tvl || 0)).slice(0, 20).map(c => ({ chain: c.name, tvl_usd: Math.round(c.tvl || 0) })) },
  { path: '/defi/yields', price: PRICE, tag: 'DeFi', summary: 'Returns a JSON array of top DeFi yield pools sorted by APY percentage',
    params: [{ n: 'limit', req: false, d: 'Integer 1-50, number of results to return (default 10)', def: 10 }],
    url: () => `https://yields.llama.fi/pools`,
    map: (d, q) => (d.data || []).filter(p => p.apy > 0).sort((a, b) => b.apy - a.apy).slice(0, num(q.limit, 10, 1, 20)).map(p => ({ project: p.project, chain: p.chain, symbol: p.symbol, apy: +p.apy.toFixed(2), tvl: Math.round(p.tvlUsd || 0) })) },

  // FX
  { path: '/fx/rates', price: PRICE, tag: 'FX', summary: 'Returns current European Central Bank reference FX rates for a base currency (default USD), optionally filtered to specific symbols - currency tables for pricing, accounting and travel agents',
    params: [{ n: 'base', req: false, d: 'Requires a 3-letter ISO currency code string (default USD)', def: 'USD' }, { n: 'symbols', req: false, d: 'Requires a comma-separated string of 3-letter ISO currency codes, e.g. EUR,GBP,JPY' }],
    url: q => `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(q.base || 'USD')}${q.symbols ? `&symbols=${encodeURIComponent(q.symbols)}` : ''}`,
    map: d => ({ base: d.base, date: d.date, rates: d.rates }) },
  { path: '/fx/convert', price: PRICE, tag: 'FX', summary: 'Converts an amount between any two ISO currency codes at the current rate and returns the rate used plus the converted result - one-call currency math for commerce and travel agents',
    params: [{ n: 'from', req: true, d: 'Requires a 3-letter ISO currency code string, e.g. EUR' }, { n: 'to', req: true, d: 'Requires a 3-letter ISO currency code string, e.g. USD' }, { n: 'amount', req: false, d: 'Requires a positive numeric amount (default 1)', def: 1 }],
    url: q => `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${encodeURIComponent((q.from || 'eur').toLowerCase())}.json`,
    map: (d, q) => {
      const to = (q.to || 'usd').toLowerCase();
      const rate = d[to];
      const amt = parseFloat(q.amount) || 1;
      return rate ? { from: q.from.toUpperCase(), to: q.to.toUpperCase(), amount: amt, rate, result: +(amt * rate).toFixed(4) } : { error: 'currency not found' };
    } },

  // Weather (wttr.in — no commercial-use restriction unlike Open-Meteo)
  { path: '/weather/current', price: PRICE, tag: 'Weather', summary: 'Returns a JSON object with current weather conditions and forecast for a location',
    params: [{ n: 'location', req: true, d: 'Requires a city name string or lat,lon coordinate string' }],
    url: q => `https://wttr.in/${encodeURIComponent(q.location)}?format=j1`,
    map: d => {
      const c = d.current_condition?.[0] || {};
      return { temp_c: c.temp_C, temp_f: c.temp_F, condition: c.weatherDesc?.[0]?.value, humidity: c.humidity, wind_kph: c.windspeedKmph, feels_like_c: c.FeelsLikeC };
    } },

  // Geo
  { path: '/geo/ip', price: PRICE, tag: 'Geo', summary: 'Returns a JSON object with city, country, latitude, and longitude for an IPv4 or IPv6 address string',
    params: [{ n: 'ip', req: true, d: 'Requires an IPv4 or IPv6 address string, e.g. 8.8.8.8' }],
    url: q => `http://ip-api.com/json/${encodeURIComponent(q.ip)}?fields=status,country,countryCode,city,lat,lon,isp,org`,
    map: d => d.status === 'success' ? { country: d.country, code: d.countryCode, city: d.city, lat: d.lat, lon: d.lon, isp: d.isp, org: d.org } : { error: 'lookup failed' } },
  { path: '/geo/zip', price: PRICE, tag: 'Geo', summary: 'Resolves a postal code plus country to its place(s): name, state and latitude/longitude for each - address normalization and location lookup for logistics and commerce agents',
    params: [{ n: 'country', req: true, d: 'Requires a 2-letter ISO country code string, e.g. us' }, { n: 'code', req: true, d: 'Requires a postal code string, e.g. 90210' }],
    url: q => `https://api.zippopotam.us/${encodeURIComponent(q.country)}/${encodeURIComponent(q.code)}`,
    map: d => ({ country: d.country, places: (d.places || []).map(p => ({ name: p['place name'], state: p.state, lat: p.latitude, lon: p.longitude })) }) },
  { path: '/geo/sun', price: PRICE, tag: 'Geo', summary: 'Returns a JSON object with sunrise and sunset times as ISO 8601 strings for given coordinates',
    params: [{ n: 'lat', req: true, d: 'Requires a decimal latitude float between -90 and 90' }, { n: 'lon', req: true, d: 'Requires a decimal longitude float between -180 and 180' }],
    url: q => `https://api.sunrise-sunset.org/json?lat=${encodeURIComponent(q.lat)}&lng=${encodeURIComponent(q.lon)}&formatted=0`,
    map: d => d.results || {} },
  { path: '/geo/elevation', price: PRICE, tag: 'Geo', summary: 'Returns the ground elevation in meters for any latitude/longitude point - terrain context for mapping, routing, hiking and site-planning agents',
    params: [{ n: 'lat', req: true, d: 'Requires a decimal latitude float between -90 and 90' }, { n: 'lon', req: true, d: 'Requires a decimal longitude float between -180 and 180' }],
    url: q => `https://api.opentopodata.org/v1/test-dataset?locations=${encodeURIComponent(q.lat)},${encodeURIComponent(q.lon)}`,
    map: d => ({ elevation_m: d.results?.[0]?.elevation ?? null }) },

  // Government
  { path: '/gov/fbi', price: PRICE, tag: 'Government', summary: 'Returns a JSON array of FBI wanted persons with names, charges, and descriptions',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of results to return (default 5)', def: 5 }],
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
    url: q => `https://api.fbi.gov/wanted/v1?limit=${num(q.limit, 5, 1, 20)}&sort_on=modified&sort_order=desc`,
    map: d => ({ total: d.total, items: (d.items || []).map(i => ({ title: i.title, subject: (i.subjects || []).join(','), field_office: i.field_offices?.[0] })) }) },
  { path: '/gov/federal-register', price: PRICE, tag: 'Government', summary: 'Returns a JSON array of recent US federal register documents with titles and dates',
    params: [{ n: 'limit', req: false, d: 'Integer 1-20, number of results to return (default 5)', def: 5 }],
    url: q => `https://www.federalregister.gov/api/v1/documents.json?per_page=${num(q.limit, 5, 1, 20)}&order=newest`,
    map: d => (d.results || []).map(r => ({ title: r.title, type: r.type, date: r.publication_date, agency: r.agency_names?.[0] })) },
  { path: '/gov/datasets', price: PRICE, tag: 'Government', summary: 'Returns a JSON array of US government datasets matching the query string',
    params: [{ n: 'q', req: true, d: 'Requires a text search query string' }],
    url: q => `https://catalog.data.gov/api/3/action/package_search?q=${encodeURIComponent(q.q)}&rows=5`,
    map: d => (d.result?.results || []).map(r => ({ title: r.title, notes: (r.notes || '').slice(0, 200), url: r.url })) },
  { path: '/finance/tickers', price: PRICE, tag: 'Finance', summary: 'Returns a JSON array of all US public company ticker symbols with CIK numbers',
    params: [{ n: 'q', req: false, d: 'Optional text string to filter by ticker symbol or company name' }],
    url: () => `https://www.sec.gov/files/company_tickers.json`,
    headers: UA,
    map: (d, q) => {
      const all = Object.values(d || {});
      const f = q.q ? all.filter(c => (c.ticker || '').toLowerCase().includes(q.q.toLowerCase()) || (c.title || '').toLowerCase().includes(q.q.toLowerCase())) : all;
      return { count: f.length, items: f.slice(0, 10).map(c => ({ ticker: c.ticker, cik: String(c.cik_str).padStart(10, '0'), name: c.title })) };
    } },

  // Health
  { path: '/health/trials', price: PRICE, tag: 'Health', summary: 'Returns a JSON array of clinical trials matching the query with phase, status, and conditions',
    params: [{ n: 'q', req: true, d: 'Requires a medical condition or keyword text string' }],
    url: q => `https://clinicaltrials.gov/api/v2/studies?query.term=${encodeURIComponent(q.q)}&pageSize=5`,
    map: d => (d.studies || []).map(s => ({ nct: s.protocolSection?.identificationModule?.nctId, title: s.protocolSection?.identificationModule?.briefTitle, status: s.protocolSection?.statusModule?.overallStatus })) },
  { path: '/health/gene', price: PRICE, tag: 'Health', summary: 'Returns a JSON object with gene annotations and identifiers for a gene symbol string',
    params: [{ n: 'q', req: true, d: 'Requires a gene symbol or name text string, e.g. insulin' }],
    url: q => `https://mygene.info/v3/query?q=${encodeURIComponent(q.q)}&size=5`,
    map: d => (d.hits || []).map(h => ({ symbol: h.symbol, name: h.name, taxid: h.taxid })) },

  // Science
  { path: '/science/papers', price: PRICE, tag: 'Science', summary: 'Returns a JSON array of scholarly papers matching the query with titles, authors, and DOIs',
    params: [{ n: 'q', req: true, d: 'Requires a text search query string' }],
    url: q => `https://api.openalex.org/works?search=${encodeURIComponent(q.q)}&per-page=5`,
    map: d => (d.results || []).map(w => ({ title: w.title, year: w.publication_year, citations: w.cited_by_count, doi: w.doi })) },
  { path: '/science/quakes', price: PRICE, tag: 'Science', summary: 'Returns a JSON array of recent earthquakes with magnitude, location, and timestamp from USGS',
    params: [{ n: 'min', req: false, d: 'Requires a minimum magnitude float (default 5)', def: 5 }],
    url: q => `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&minmagnitude=${num(q.min, 5, 1, 9)}&limit=10&orderby=time`,
    map: d => (d.features || []).map(f => ({ place: f.properties?.place, mag: f.properties?.mag, time: new Date(f.properties?.time).toISOString(), url: f.properties?.url })) },
  { path: '/space/iss', price: PRICE, tag: 'Space', summary: 'Returns a JSON object with the current latitude and longitude of the International Space Station',
    params: [],
    url: () => `http://api.open-notify.org/iss-now.json`,
    map: d => ({ lat: d.iss_position?.latitude, lon: d.iss_position?.longitude, timestamp: d.timestamp }) },
  { path: '/space/spacex', price: PRICE, tag: 'Space', summary: 'Returns a JSON object with details of the most recent SpaceX launch',
    params: [],
    url: () => `https://api.spacexdata.com/v4/launches/latest`,
    map: d => ({ name: d.name, date: d.date_utc, success: d.success, details: (d.details || '').slice(0, 300) }) },

  // Dev tools
  { path: '/dev/stackoverflow', price: PRICE, tag: 'Dev', summary: 'Returns a JSON array of Stack Overflow questions matching the query with titles and scores',
    params: [{ n: 'q', req: true, d: 'Requires a text search query string' }],
    url: q => `https://api.stackexchange.com/2.3/search?order=desc&sort=votes&intitle=${encodeURIComponent(q.q)}&site=stackoverflow&pagesize=5`,
    map: d => (d.items || []).map(i => ({ title: i.title, score: i.score, answers: i.answer_count, url: i.link })) },
  { path: '/dev/dns', price: PRICE, tag: 'Dev', summary: 'Returns a JSON object with DNS records for a domain name string via Google DNS-over-HTTPS',
    params: [{ n: 'name', req: true, d: 'Requires a domain name string, e.g. example.com' }, { n: 'type', req: false, d: 'Requires a DNS record type string: A, AAAA, MX, TXT, etc. (default A)', def: 'A' }],
    url: q => `https://dns.google/resolve?name=${encodeURIComponent(q.name)}&type=${encodeURIComponent(q.type || 'A')}`,
    map: d => ({ answers: (d.Answer || []).map(a => ({ name: a.name, type: a.type, data: a.data })) }) },
  { path: '/dev/crates', price: PRICE, tag: 'Dev', summary: 'Returns a JSON object with metadata, version, and download count for a Rust crate name',
    params: [{ n: 'crate', req: true, d: 'Requires a Rust crate name string, e.g. serde' }],
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
    url: q => `https://crates.io/api/v1/crates/${encodeURIComponent(q.crate)}`,
    map: d => ({ name: d.crate?.id, downloads: d.crate?.downloads, version: d.crate?.max_version, description: d.crate?.description }) },

  // Reference
  { path: '/ref/define', price: PRICE, tag: 'Reference', summary: 'Returns a JSON array of dictionary definitions for an English word string',
    params: [{ n: 'word', req: true, d: 'Requires an English word string, e.g. hello' }],
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
    url: q => `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(q.word)}`,
    map: d => (Array.isArray(d) ? d : []).slice(0, 1).map(e => ({ word: e.word, phonetic: e.phonetic, meanings: (e.meanings || []).slice(0, 3).map(m => ({ pos: m.partOfSpeech, defs: (m.definitions || []).slice(0, 2).map(x => x.definition) })) })) },
  { path: '/ref/books', price: PRICE, tag: 'Reference', summary: 'Returns a JSON array of books matching the query with titles, authors, and publish years',
    params: [{ n: 'q', req: true, d: 'Requires a text search query string' }],
    url: q => `https://openlibrary.org/search.json?q=${encodeURIComponent(q.q)}&limit=5`,
    map: d => (d.docs || []).map(b => ({ title: b.title, author: (b.author_name || [])[0], year: b.first_publish_year })) },
  { path: '/ref/holidays', price: PRICE, tag: 'Reference', summary: 'Returns the public holidays for a country and year with date plus English and local names - business-day, scheduling and payroll logic without maintaining holiday tables',
    params: [{ n: 'country', req: true, d: 'Requires a 2-letter ISO country code string, e.g. US' }, { n: 'year', req: false, d: 'Requires a 4-digit year integer (default 2026)', def: 2026 }],
    url: q => `https://date.nager.at/api/v3/publicholidays/${num(q.year, 2026, 2000, 2030)}/${encodeURIComponent(q.country)}`,
    map: d => (Array.isArray(d) ? d : []).map(h => ({ date: h.date, name: h.name, local: h.localName })) },

  // Entertainment
  { path: '/fun/tv', price: PRICE, tag: 'Fun', summary: 'Returns a JSON array of TV shows matching the query with names, ratings, and premiere dates',
    params: [{ n: 'q', req: true, d: 'Requires a TV show name text string' }],
    url: q => `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q.q)}`,
    map: d => (Array.isArray(d) ? d : []).slice(0, 5).map(r => ({ name: r.show?.name, premiered: r.show?.premiered, rating: r.show?.rating?.average, summary: (r.show?.summary || '').replace(/<[^>]+>/g, '').slice(0, 200) })) },
  { path: '/fun/anime', price: PRICE, tag: 'Fun', summary: 'Returns a JSON array of anime titles matching the query with scores and episode counts',
    params: [{ n: 'q', req: true, d: 'Requires an anime title text string' }],
    url: q => `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(q.q)}&limit=5`,
    map: d => (d.data || []).map(a => ({ title: a.title, score: a.score, episodes: a.episodes, url: a.url })) },
  { path: '/fun/lyrics', price: PRICE, tag: 'Fun', summary: 'Returns a JSON object with song lyrics text for an artist and title string',
    params: [{ n: 'artist', req: true, d: 'Requires an artist name text string' }, { n: 'title', req: true, d: 'Requires a song title text string' }],
    url: q => `https://api.lyrics.ovh/v1/${encodeURIComponent(q.artist)}/${encodeURIComponent(q.title)}`,
    map: d => ({ lyrics: (d.lyrics || '').slice(0, 1000) }) },

  // Sports
  { path: '/sports/football', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of German Bundesliga football matches with scores and dates',
    params: [],
    url: () => `https://api.openligadb.de/getmatchdata/bl1`,
    map: d => (Array.isArray(d) ? d : []).slice(0, 5).map(m => ({ date: m.matchDateTime, home: m.team1?.teamName, away: m.team2?.teamName, score: m.matchResults?.[0] ? `${m.matchResults[0].pointsTeam1}:${m.matchResults[0].pointsTeam2}` : 'upcoming' })) },
  { path: '/sports/nhl', price: PRICE, tag: 'Sports', summary: 'Returns a JSON array of NHL team standings with wins, losses, and points',
    params: [],
    url: () => `https://api-web.nhle.com/v1/standings/now`,
    map: d => (d.standings || []).slice(0, 10).map(s => ({ team: s.teamName?.default, wins: s.wins, losses: s.losses, points: s.points })) },

  // Social
  { path: '/social/bluesky', price: PRICE, tag: 'Social', summary: 'Returns a JSON array of Bluesky social users matching the query with handles and bios',
    params: [{ n: 'q', req: true, d: 'Requires a text search query string' }],
    url: q => `https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors?q=${encodeURIComponent(q.q)}&limit=5`,
    map: d => (d.actors || []).map(a => ({ handle: a.handle, name: a.displayName, followers: a.followersCount })) },

  // Food & jobs
  { path: '/food/search', price: PRICE, tag: 'Food', summary: 'Searches the Open Food Facts product database by name and returns matching packaged foods with brand and Nutri-Score grade - product lookup for grocery, nutrition and shopping agents',
    params: [{ n: 'q', req: true, d: 'Requires a food name text string' }],
    url: q => `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q.q)}&search_simple=1&action=process&json=1&page_size=5`,
    map: d => (d.products || []).map(p => ({ name: p.product_name, brand: p.brands, nutriscore: p.nutriscore_grade })) },
  { path: '/jobs/remote', price: PRICE, tag: 'Jobs', summary: 'Returns a JSON array of remote job listings with titles, companies, and locations',
    params: [{ n: 'tag', req: false, d: 'Optional tag filter string, e.g. python' }],
    url: q => `https://remoteok.com/api${q.tag ? `?tag=${encodeURIComponent(q.tag)}` : ''}`,
    headers: UA,
    map: d => (Array.isArray(d) ? d : []).filter(j => j.position).slice(0, 5).map(j => ({ title: j.position, company: j.company, tags: (j.tags || []).slice(0, 5), url: j.url })) },
];

function masterOapiParam(p) {
  const schema = { type: 'string' };
  if (p.def !== undefined && typeof p.def === 'number') { schema.type = 'integer'; schema.default = p.def; }
  else if (p.def !== undefined) schema.default = p.def;
  return { name: p.n, in: 'query', required: !!p.req, description: p.d || '', schema };
}

function buildMasterMw() {
  const mw = {};
  for (const a of MASTER_APIS) {
    mw[`GET ${a.path}`] = {
      accepts: acceptsFor(a.price),
      description: a.summary,
      extensions: bazaarExt(a.params),
    };
  }
  return mw;
}

function buildMasterOapiPaths() {
  const paths = {};
  for (const a of MASTER_APIS) {
    const amt = a.price.replace('$', '');
    paths[a.path] = {
      get: {
        operationId: a.path.replace(/[^a-zA-Z0-9]/g, '_').replace(/^_+|_+$/g, ''),
        summary: a.summary,
        tags: [a.tag],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: amt.includes('.') ? amt.padEnd(amt.indexOf('.') + 7, '0') : amt + '.000000' }, protocols: [{ x402: {} }] },
        parameters: [...(a.params || []).map(masterOapiParam),
          { name: 'fields', in: 'query', required: false, description: 'Comma-separated fields to return (e.g. name,price_usd)', schema: { type: 'string' } }],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: `Payment Required: ${a.price} USDC via x402` },
        },
      },
    };
  }
  return paths;
}

function registerMasterRoutes(app) {
  for (const a of MASTER_APIS) {
    app.get(a.path, async (req, res) => {
      for (const p of (a.params || [])) {
        if (p.req && !(req.query[p.n] || '').toString().trim()) {
          return res.status(400).json({ error: `missing ?${p.n}= parameter` });
        }
      }
      const q = {};
      for (const p of (a.params || [])) q[p.n] = req.query[p.n];
      try {
        let out = a.passthrough ? a.map(null, q) : a.map(await fetchUpstreamCached(a.url(q), 300000, 12000, a.headers || {}), q);
        if (req.query.fields) {
          const fs = String(req.query.fields).split(',').map(s => s.trim()).filter(Boolean);
          const pick = o => { const r = {}; for (const f of fs) if (o && f in o) r[f] = o[f]; return r; };
          if (Array.isArray(out)) out = out.map(pick);
          else if (out && typeof out === 'object' && Array.isArray(out.items)) out = { ...out, items: out.items.map(pick) };
          else if (out && typeof out === 'object') out = pick(out);
        }
        res.json(out);
      } catch (e) {
        res.status(502).json({ error: `${a.path} failed: ` + String(e.message || e) });
      }
    });
  }
}

function buildMasterX402eps(ep) {
  return MASTER_APIS.map(a => ep(a.path, a.summary, a.price));
}
// ================= /MASTER API =================

// Verification endpoint library — 48 validators (pure computation + free public sources, no API keys).
// Written standalone for unit testing; inlined into server.js for deployment.

// ---------- generic helpers ----------
function luhnOk(digits) {
  if (!/^\d+$/.test(digits) || digits.length < 2) return false;
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = +digits[i];
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}
// ISO 7064 mod-97 (IBAN, LEI)
function mod97Ok(str) {
  const rearr = (str.slice(4) + str.slice(0, 4)).toUpperCase();
  let rem = 0;
  for (const ch of rearr) {
    const code = ch >= 'A' && ch <= 'Z' ? ch.charCodeAt(0) - 55 : +ch;
    if (!Number.isInteger(code) || code < 0 || code > 35) return false;
    rem = (rem * (code > 9 ? 100 : 10) + code) % 97;
  }
  return rem === 1;
}
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s) {
  if (!s || /[^1-9A-HJ-NP-Za-km-z]/.test(s)) return null;
  let num = 0n;
  for (const ch of s) num = num * 58n + BigInt(B58_ALPHABET.indexOf(ch));
  let bytes = new Uint8Array(0);
  if (num !== 0n) {
    let hex = num.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    bytes = Uint8Array.from(Buffer.from(hex, 'hex'));
  }
  let leading = 0;
  for (const ch of s) { if (ch === '1') leading++; else break; }
  const out = new Uint8Array(leading + bytes.length);
  out.set(bytes, leading);
  return out;
}
// ---------- keccak256 (pure JS, for EIP-55) ----------
const KECCAK_RC = [0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const KECCAK_RHO = [0,1,62,28,27, 36,44,6,55,20, 3,10,43,25,39, 41,45,15,21,8, 18,2,61,56,14];
const MASK64 = (1n << 64n) - 1n;
function rotl64(x, n) { n %= 64; return n === 0 ? x & MASK64 : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64; }
function keccakF1600(s) {
  for (let r = 0; r < 24; r++) {
    const C = [], D = [];
    for (let x = 0; x < 5; x++) C[x] = s[x] ^ s[x+5] ^ s[x+10] ^ s[x+15] ^ s[x+20];
    for (let x = 0; x < 5; x++) D[x] = C[(x+4)%5] ^ rotl64(C[(x+1)%5], 1);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x+5*y] ^= D[x];
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      B[y + 5*((2*x + 3*y) % 5)] = rotl64(s[x + 5*y], KECCAK_RHO[x + 5*y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      s[x+5*y] = B[x+5*y] ^ ((~B[(x+1)%5 + 5*y] & MASK64) & B[(x+2)%5 + 5*y]);
    s[0] ^= KECCAK_RC[r];
  }
}
function keccak256Hex(inputBytes) {
  const rate = 136, suffix = 0x01;
  const blocks = [];
  let buf = Array.from(inputBytes);
  buf.push(suffix);
  while (buf.length % rate !== 0) buf.push(0x00);
  buf[buf.length - 1] |= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) lane |= BigInt(buf[off + i*8 + b]) << BigInt(8*b);
      s[i] ^= lane;
    }
    keccakF1600(s);
  }
  let hex = '';
  for (let i = 0; i < 4; i++) hex += (s[i] & MASK64).toString(16).padStart(16, '0').match(/../g).reverse().join('');
  return hex;
}
// ---------- bech32 ----------
const BECH32_ALPH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Polymod(vals) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of vals) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
function bech32Decode(addr) {
  const a = addr.toLowerCase();
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return null;
  const pos = a.lastIndexOf('1');
  if (pos < 1 || pos + 7 > a.length || a.length > 90) return null;
  const hrp = a.slice(0, pos), data = a.slice(pos + 1);
  const vals = [];
  for (const ch of data) { const v = BECH32_ALPH.indexOf(ch); if (v < 0) return null; vals.push(v); }
  const hrpVals = [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
  const pm = bech32Polymod(hrpVals.concat(vals));
  const isBech32 = pm === 1, isBech32m = pm === 0x2bc830a3;
  if (!isBech32 && !isBech32m) return null;
  const ver = vals[0];
  if (ver > 16) return null;
  if (ver === 0 && !(isBech32 && (vals.length === 39 || vals.length === 59))) return null;
  if (ver !== 0 && !isBech32m) return null;
  // convert 5-bit to 8-bit
  let acc = 0, bits = 0; const prog = [];
  for (let i = 1; i < vals.length - 6; i++) {
    acc = (acc << 5) | vals[i]; bits += 5;
    if (bits >= 8) { bits -= 8; prog.push((acc >> bits) & 0xff); }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) return null;
  return { hrp, version: ver, program: prog, encoding: isBech32 ? 'bech32' : 'bech32m' };
}
// Plain BIP173 bech32 decode (no segwit rules) — for BOLT11 Lightning invoices,
// which are longer than 90 chars and carry no witness version.
function bech32PlainDecode(s) {
  if (typeof s !== 'string') return null;
  const hasLower = /[a-z]/.test(s), hasUpper = /[A-Z]/.test(s);
  if (hasLower && hasUpper) return null;
  const a = s.toLowerCase();
  const pos = a.lastIndexOf('1');
  if (pos < 1 || pos + 7 > a.length || a.length > 2048) return null;
  const hrp = a.slice(0, pos);
  const vals = [];
  for (const ch of a.slice(pos + 1)) { const v = BECH32_ALPH.indexOf(ch); if (v < 0) return null; vals.push(v); }
  const hrpVals = [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
  if (bech32Polymod(hrpVals.concat(vals)) !== 1) return null;
  return { hrp, data: vals.slice(0, -6) }; // strip 6-char checksum
}
async function fetchText(url, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'x402-verify/1.0' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}
async function fetchJsonSimple(url, ms = 9000) {
  return JSON.parse(await fetchText(url, ms));
}

// ================= validators (each returns a JSON-able object) =================
const VERIFY_FNS = {
  // ---- Financial ----
  iban(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return { input: v, valid: false, reason: 'must be 2-letter country + 2 check digits + up to 30 alphanumerics' };
    const lens = { AL:28, AD:24, AT:20, AZ:28, BE:16, BH:22, BR:29, BG:22, CR:22, HR:21, CY:28, CZ:24, DK:18, DO:28, EG:29, ES:24, FI:18, FR:27, GB:22, GE:22, DE:22, GR:27, GL:18, GT:28, HU:28, IS:26, IE:22, IL:23, IT:27, JO:30, KZ:20, LV:21, LB:28, LI:21, LT:20, LU:20, MK:19, MT:31, MR:27, MU:30, MC:27, MD:24, ME:22, NL:18, NO:15, PK:24, PS:29, PL:28, PT:25, QA:29, RO:24, SM:27, SA:24, RS:22, SK:24, SI:19, SE:24, CH:21, TN:24, TR:26, AE:23 };
    const cc = s.slice(0, 2);
    if (lens[cc] && s.length !== lens[cc]) return { input: v, valid: false, reason: `wrong length for ${cc}: expected ${lens[cc]}` };
    const ok = mod97Ok(s);
    return { input: v, valid: ok, country: cc, check_digits: s.slice(2, 4), ...(ok ? {} : { reason: 'fails ISO 13616 mod-97 checksum' }) };
  },
  routing(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{9}$/.test(s)) return { input: v, valid: false, reason: 'must be 9 digits' };
    const d = [...s].map(Number);
    const sum = 3*(d[0]+d[3]+d[6]) + 7*(d[1]+d[4]+d[7]) + (d[2]+d[5]+d[8]);
    const ok = sum % 10 === 0;
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails ABA checksum' }) };
  },
  card(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{12,19}$/.test(s)) return { input: v, valid: false, reason: 'must be 12-19 digits' };
    const brands = [
      [/^4/, 'Visa'], [/^5[1-5]/, 'Mastercard'], [/^2[2-7]/, 'Mastercard'],
      [/^3[47]/, 'American Express'], [/^6(?:011|5)/, 'Discover'], [/^35/, 'JCB'], [/^62/, 'UnionPay'],
    ];
    const brand = (brands.find(([re]) => re.test(s)) || [])[1] || 'Unknown';
    const ok = luhnOk(s);
    return { input: v, valid: ok, brand, disclaimer: 'Checksum only — does not confirm the card is real, active, or funded.' };
  },
  swift(v) {
    const s = v.trim().toUpperCase();
    const m = s.match(/^([A-Z]{4})([A-Z]{2})([A-Z0-9]{2})([A-Z0-9]{3})?$/);
    if (!m) return { input: v, valid: false, reason: 'must be 8 or 11 chars: 4-letter bank + 2-letter country + 2-char location + optional 3-char branch' };
    return { input: v, valid: true, bank_code: m[1], country: m[2], location: m[3], branch: m[4] || 'XXX (head office)' };
  },
  isin(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s)) return { input: v, valid: false, reason: 'must be 2 letters + 9 alphanumerics + 1 check digit' };
    const digits = [...s].map(ch => /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch).join('');
    const ok = luhnOk(digits);
    return { input: v, valid: ok, country: s.slice(0, 2), ...(ok ? {} : { reason: 'fails ISIN checksum' }) };
  },
  cusip(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[0-9A-Z*@#]{9}$/.test(s)) return { input: v, valid: false, reason: 'must be 9 chars (0-9, A-Z, *, @, #)' };
    const val = ch => /\d/.test(ch) ? +ch : ch === '*' ? 36 : ch === '@' ? 37 : ch === '#' ? 38 : ch.charCodeAt(0) - 55;
    let sum = 0;
    for (let i = 0; i < 8; i++) {
      let n = val(s[i]);
      if (i % 2 === 1) { n *= 2; sum += Math.floor(n / 10) + (n % 10); }
      else sum += n;
    }
    const ok = (sum + val(s[8])) % 10 === 0;
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails CUSIP checksum' }) };
  },
  sedol(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[0-9A-Z]{7}$/.test(s)) return { input: v, valid: false, reason: 'must be 7 alphanumerics' };
    const w = [1, 3, 1, 7, 3, 9];
    let sum = 0;
    for (let i = 0; i < 6; i++) {
      const ch = s[i];
      const n = /\d/.test(ch) ? +ch : ch.charCodeAt(0) - 55;
      sum += n * w[i];
    }
    const ok = (10 - (sum % 10)) % 10 === +s[6];
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails SEDOL checksum' }) };
  },
  upi(v) {
    const s = v.trim();
    const ok = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/.test(s);
    return { input: v, valid: ok, ...(ok ? { handle: s.split('@')[0], provider: s.split('@')[1] } : { reason: 'must look like handle@bank' }) };
  },
  // ---- Identity / government / business ----
  vat(v) {
    const s = v.replace(/[\s\-.]/g, '').toUpperCase();
    const cc = s.slice(0, 2);
    const rest = s.slice(2);
    const rules = {
      DE: /^\d{9}$/, FR: /^[0-9A-Z]{2}\d{9}$/, IT: /^\d{11}$/, ES: /^[0-9A-Z]\d{7}[0-9A-Z]$/,
      NL: /^\d{9}B\d{2}$/, BE: /^\d{10}$/, AT: /^U\d{8}$/, PL: /^\d{10}$/, PT: /^\d{9}$/,
      IE: /^[0-9A-Z]\d{7}[0-9A-Z]$/, SE: /^\d{12}$/, DK: /^\d{8}$/, FI: /^\d{8}$/,
      GR: /^\d{9}$/, CZ: /^\d{8,10}$/, HU: /^\d{8}$/, RO: /^\d{2,10}$/, BG: /^\d{9,10}$/,
      HR: /^\d{11}$/, SK: /^\d{10}$/, SI: /^\d{8}$/, GB: /^(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/,
    };
    if (!rules[cc]) return { input: v, valid: false, reason: 'unknown country prefix (expected EU/GB VAT like DE123456789)' };
    const ok = rules[cc].test(rest);
    return { input: v, valid: ok, country: cc, disclaimer: 'Format check only — not confirmed against the VIES registry.' };
  },
  ein(v) {
    const s = v.trim();
    const m = s.match(/^(\d{2})-?(\d{7})$/);
    const validPrefixes = ['01','02','03','04','05','06','10','11','12','13','14','15','16','20','21','22','23','24','25','26','27','30','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','50','51','52','53','54','55','56','57','58','59','60','61','62','63','64','65','66','68','71','72','73','74','75','76','77','80','81','82','83','84','85','86','87','88','90','91','92','93','94','95','98','99'];
    const ok = !!m && validPrefixes.includes(m[1]);
    return { input: v, valid: ok, ...(ok ? { formatted: `${m[1]}-${m[2]}` } : { reason: 'must be 2-digit IRS prefix + 7 digits (e.g. 12-3456789)' }) };
  },
  lei(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{20}$/.test(s)) return { input: v, valid: false, reason: 'must be 20 alphanumerics' };
    const ok = mod97Ok(s);
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails ISO 17442 mod-97 checksum' }) };
  },
  ssn(v) {
    const s = v.trim();
    const m = s.match(/^(\d{3})-?(\d{2})-?(\d{4})$/);
    if (!m) return { input: v, valid: false, reason: 'must look like 123-45-6789' };
    const [area, group, serial] = [m[1], m[2], m[3]];
    const bad = area === '000' || area === '666' || +area >= 900 || group === '00' || serial === '0000';
    return { input: v, valid: !bad, ...(bad ? { reason: 'uses an impossible SSA area/group/serial combination' } : {}), disclaimer: 'Format check only — reveals nothing about a real person.' };
  },
  mrz(v) {
    const lines = v.trim().toUpperCase().split(/[\r\n]+/).map(l => l.trim());
    if (lines.length !== 2 || lines.some(l => l.length !== 44 || /[^A-Z0-9<]/.test(l)))
      return { input: v, valid: false, reason: 'must be exactly 2 lines of 44 chars (A-Z, 0-9, <)' };
    const val = ch => ch === '<' ? 0 : /\d/.test(ch) ? +ch : ch.charCodeAt(0) - 55;
    const cd = s => { const w = [7, 3, 1]; let t = 0; for (let i = 0; i < s.length; i++) t += val(s[i]) * w[i % 3]; return t % 10; };
    const [l1, l2] = lines;
    // TD3 (passport): line2 = docnum(0-8)+cd(9), nationality(10-12), dob(13-18)+cd(19),
    // sex(20), expiry(21-26)+cd(27), personal(28-41)+cd(42), composite cd(43)
    const checks = [
      ['document_number', l2.slice(0, 9), +l2[9]],
      ['date_of_birth', l2.slice(13, 19), +l2[19]],
      ['expiry_date', l2.slice(21, 27), +l2[27]],
      ['personal_number', l2.slice(28, 42), +l2[42]],
    ];
    const bad = checks.filter(([n, s2, c]) => cd(s2) !== c).map(([n]) => n);
    const composite = cd(l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 28) + l2.slice(28, 43));
    const ok = bad.length === 0 && composite === +l2[43];
    return {
      input: v, valid: ok,
      document_type: l1[0], issuing_country: l1.slice(2, 5).replace(/</g, ''),
      document_number: l2.slice(0, 9).replace(/</g, ''),
      surname_given: l1.slice(5, 44).split('<<').map(p => p.replace(/</g, ' ').trim()),
      nationality: l2.slice(10, 13).replace(/</g, ''), sex: l2[20],
      ...(ok ? {} : { failed_checks: bad.concat(composite !== +l2[43] ? ['composite'] : []) }),
    };
  },
  nino(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]$/.test(s)) return { input: v, valid: false, reason: 'must be 2 letters + 6 digits + 1 letter (A-D)' };
    const bad = ['BG', 'GB', 'KN', 'NK', 'NT', 'TN', 'ZZ'].includes(s.slice(0, 2));
    return { input: v, valid: !bad, ...(bad ? { reason: 'prefix is never issued' } : {}) };
  },
  sin(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{9}$/.test(s)) return { input: v, valid: false, reason: 'must be 9 digits' };
    const ok = luhnOk(s);
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails SIN Luhn checksum' }) };
  },
  // ---- Retail, logistics, automotive ----
  upc(v) {
    const s = v.replace(/[\s-]/g, '');
    const check = d => { let t = 0; for (let i = 0; i < d.length - 1; i++) t += +d[i] * (i % 2 === 0 ? 3 : 1); return (10 - (t % 10)) % 10 === +d[d.length - 1]; };
    if (/^\d{12}$/.test(s)) {
      const ok = check(s);
      return { input: v, valid: ok, format: 'UPC-A', ...(ok ? {} : { reason: 'fails UPC-A checksum' }) };
    }
    if (/^\d{8}$/.test(s)) {
      // expand UPC-E to UPC-A
      const last = s[6], mfr = s.slice(1, 6);
      let upc;
      if (last <= '2') upc = '0' + s[1] + s[2] + last + '0000' + s.slice(3, 6);
      else if (last === '3') upc = '0' + s.slice(1, 4) + '00000' + s.slice(4, 6);
      else if (last === '4') upc = '0' + s.slice(1, 5) + '00000' + s[5];
      else upc = '0' + s.slice(1, 6) + '0000' + last;
      upc += s[7];
      const ok = check(upc);
      return { input: v, valid: ok, format: 'UPC-E', expanded: upc, ...(ok ? {} : { reason: 'fails UPC-E checksum' }) };
    }
    return { input: v, valid: false, reason: 'must be 12 digits (UPC-A) or 8 digits (UPC-E)' };
  },
  ean(v) {
    const s = v.replace(/[\s-]/g, '');
    const check = d => { let t = 0; for (let i = 0; i < d.length - 1; i++) t += +d[i] * (i % 2 === 0 ? 1 : 3); return (10 - (t % 10)) % 10 === +d[d.length - 1]; };
    if (/^\d{13}$/.test(s)) {
      const ok = check(s);
      return { input: v, valid: ok, format: 'EAN-13', ...(ok ? {} : { reason: 'fails EAN-13 checksum' }) };
    }
    if (/^\d{8}$/.test(s)) {
      const ok = check(s);
      return { input: v, valid: ok, format: 'EAN-8', ...(ok ? {} : { reason: 'fails EAN-8 checksum' }) };
    }
    return { input: v, valid: false, reason: 'must be 13 digits (EAN-13) or 8 digits (EAN-8)' };
  },
  isbn(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (/^\d{13}$/.test(s)) {
      let t = 0;
      for (let i = 0; i < 12; i++) t += +s[i] * (i % 2 === 0 ? 1 : 3);
      const ok = (10 - (t % 10)) % 10 === +s[12];
      return { input: v, valid: ok, format: 'ISBN-13', ...(ok ? {} : { reason: 'fails ISBN-13 checksum' }) };
    }
    if (/^\d{9}[\dX]$/.test(s)) {
      let t = 0;
      for (let i = 0; i < 9; i++) t += +s[i] * (10 - i);
      t += s[9] === 'X' ? 10 : +s[9];
      const ok = t % 11 === 0;
      return { input: v, valid: ok, format: 'ISBN-10', ...(ok ? {} : { reason: 'fails ISBN-10 checksum' }) };
    }
    return { input: v, valid: false, reason: 'must be 13 digits (ISBN-13) or 9 digits + digit/X (ISBN-10)' };
  },
  vin(v) {
    const s = v.trim().toUpperCase();
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(s)) return { input: v, valid: false, reason: 'must be 17 chars (no I, O, Q)' };
    const tv = { A:1,B:2,C:3,D:4,E:5,F:6,G:7,H:8,J:1,K:2,L:3,M:4,N:5,P:7,R:9,S:2,T:3,U:4,V:5,W:6,X:7,Y:8,Z:9 };
    const w = [8,7,6,5,4,3,2,10,0,9,8,7,6,5,4,3,2];
    let t = 0;
    for (let i = 0; i < 17; i++) { const ch = s[i]; t += (/\d/.test(ch) ? +ch : tv[ch]) * w[i]; }
    const cd = t % 11;
    const ok = (cd === 10 ? 'X' : String(cd)) === s[8];
    const years = { A:'1980/2010', B:'1981/2011', C:'1982/2012', D:'1983/2013', E:'1984/2014', F:'1985/2015', G:'1986/2016', H:'1987/2017', J:'1988/2018', K:'1989/2019', L:'1990/2020', M:'1991/2021', N:'1992/2022', P:'1993/2023', R:'1994/2024', S:'1995/2025', T:'1996/2026', V:'1997/2027', W:'1998/2028', X:'1999/2029', Y:'2000/2030', 1:'2001/2031', 2:'2002/2032', 3:'2003/2033', 4:'2004/2034', 5:'2005/2035', 6:'2006/2036', 7:'2007/2037', 8:'2008/2038', 9:'2009/2039' };
    return { input: v, valid: ok, wmi: s.slice(0, 3), model_year: years[s[9]] || 'unknown', plant: s[10], serial: s.slice(11), ...(ok ? {} : { reason: 'fails VIN check digit' }) };
  },
  usps(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{20}$|^\d{22}$|^\d{26}$|^\d{30}$|^\d{34}$/.test(s)) return { input: v, valid: false, reason: 'must be 20, 22, 26, 30, or 34 digits' };
    let t = 0;
    for (let i = 0; i < s.length - 1; i++) t += +s[i] * (i % 2 === 0 ? 3 : 1);
    const ok = (10 - (t % 10)) % 10 === +s[s.length - 1];
    return { input: v, valid: ok, length: s.length, ...(ok ? {} : { reason: 'fails USPS mod-10 checksum' }) };
  },
  ups(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^1Z[0-9A-Z]{16}$/.test(s)) return { input: v, valid: false, reason: 'must be 1Z + 16 alphanumerics' };
    const chars = s.slice(2); // 15 data chars + check digit
    let total = 0;
    for (let i = 0; i < 15; i++) {
      const c = chars[i];
      // letters map to single digits: A->2, B->3, ... H->9, I->0, J->1, ... (wraps at 10)
      const d = c >= '0' && c <= '9' ? +c : ((c.charCodeAt(0) - 65) % 10 + 2) % 10;
      total += i % 2 === 0 ? d : d * 2;
    }
    const ok = (10 - (total % 10)) % 10 === +chars[15];
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails UPS check digit' }) };
  },
  fedex(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{12}$|^\d{15}$|^\d{20}$|^\d{22}$/.test(s)) return { input: v, valid: false, reason: 'must be 12, 15, 20, or 22 digits' };
    // FedEx does not publish its check-digit algorithm; structural validation only.
    return { input: v, valid: true, length: s.length, check: 'structural only — FedEx check algorithm is not public' };
  },
  imei(v) {
    const s = v.replace(/[\s-]/g, '');
    if (!/^\d{15}$/.test(s)) return { input: v, valid: false, reason: 'must be 15 digits' };
    const ok = luhnOk(s);
    return { input: v, valid: ok, tac: s.slice(0, 8), serial: s.slice(8, 14), ...(ok ? {} : { reason: 'fails IMEI Luhn checksum' }) };
  },
  meid(v) {
    const s = v.replace(/[\s-:]/g, '').toUpperCase();
    if (!/^[0-9A-F]{14}([0-9A-F])?$/.test(s)) return { input: v, valid: false, reason: 'must be 14 hex chars, optional 15th check digit' };
    if (s.length === 14) return { input: v, valid: true, check_digit: 'not provided' };
    let t = 0;
    for (let i = 0; i < 14; i++) {
      let n = parseInt(s[i], 16);
      if (i % 2 === 1) { n *= 2; t += Math.floor(n / 16) + (n % 16); }
      else t += n;
    }
    const ok = (16 - (t % 16)) % 16 === parseInt(s[14], 16);
    return { input: v, valid: ok, ...(ok ? {} : { reason: 'fails MEID check digit' }) };
  },
  container(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z]{4}\d{7}$/.test(s)) return { input: v, valid: false, reason: 'must be 4 letters + 7 digits (ISO 6346)' };
    // ISO 6346 letter values: A=10..Z=38 skipping 11, 22, 33
    const letterVal = ch => { const base = ch.charCodeAt(0) - 55; return base + (base >= 11 ? 1 : 0) + (base >= 21 ? 1 : 0) + (base >= 31 ? 1 : 0); };
    let t = 0;
    for (let i = 0; i < 10; i++) {
      const ch = s[i];
      const n = i < 4 ? letterVal(ch) : +ch;
      t += n * Math.pow(2, i);
    }
    let cd = t % 11;
    if (cd === 10) cd = 0;
    const ok = cd === +s[10];
    return { input: v, valid: ok, owner: s.slice(0, 3), category: s[3], serial: s.slice(4, 10), ...(ok ? {} : { reason: 'fails ISO 6346 check digit' }) };
  },
  // ---- Network & web infrastructure ----
  async email(v) {
    const s = v.trim();
    if (!/^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/.test(s)) return { input: v, valid: false, reason: 'fails basic email syntax' };
    const domain = s.split('@').pop().toLowerCase();
    let mx = [];
    try {
      const d = await fetchJsonSimple(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=MX`);
      mx = (d.Answer || []).filter(a => a.type === 15).map(a => a.data.split(' ').slice(1).join(' '));
    } catch (e) { return { input: v, valid: false, reason: 'MX lookup failed: ' + (e.message || e) }; }
    return { input: v, valid: mx.length > 0, domain, has_mx: mx.length > 0, mx_hosts: mx.slice(0, 5), ...(mx.length ? {} : { reason: 'domain has no MX records — cannot receive mail' }) };
  },
  async domain(v) {
    const s = v.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (!/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.[a-z]{2,}$/.test(s))
      return { input: v, valid: false, reason: 'not a valid domain format' };
    let d;
    try { d = await fetchJsonSimple(`https://rdap.org/domain/${encodeURIComponent(s)}`); }
    catch (e) { return { input: v, valid: false, registered: false, reason: 'no RDAP record — likely unregistered' }; }
    const ev = n => (d.events || []).find(e2 => e2.eventAction === n)?.eventDate || null;
    const registrar = (d.entities || []).find(e2 => (e2.roles || []).includes('registrar'));
    const created = ev('registration'), expires = ev('expiration');
    const ageDays = created ? Math.floor((Date.now() - new Date(created)) / 86400000) : null;
    return { input: v, valid: true, registered: true, domain: d.ldhName || s, status: d.status || [], created, expires, age_days: ageDays, registrar: registrar?.vcardArray?.[1]?.find(x => x[0] === 'fn')?.[3] || null };
  },
  async ssl(v) {
    const host = v.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (!host) return { input: v, valid: false, reason: 'missing domain' };
    const cert = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('TLS timeout')), 9000);
      const sock = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false }, () => {
        clearTimeout(t);
        const c = sock.getPeerCertificate(true);
        sock.end();
        c ? resolve(c) : reject(new Error('no certificate presented'));
      });
      sock.on('error', e => { clearTimeout(t); reject(e); });
    }).catch(e => { throw new Error('TLS fetch failed: ' + (e.message || e)); });
    const validTo = new Date(cert.valid_to), validFrom = new Date(cert.valid_from);
    const now = new Date();
    const ok = now >= validFrom && now <= validTo;
    return {
      input: v, valid: ok, host,
      subject: cert.subject?.CN || null, issuer: cert.issuer?.O || cert.issuer?.CN || null,
      valid_from: cert.valid_from, valid_to: cert.valid_to,
      days_until_expiry: Math.floor((validTo - now) / 86400000),
      ...(ok ? {} : { reason: 'certificate is expired or not yet valid' }),
    };
  },
  ipv4(v) {
    const s = v.trim();
    if (!netIsIPv4(s)) return { input: v, valid: false, reason: 'not valid IPv4' };
    const o = s.split('.').map(Number);
    const cls =
      o[0] === 10 ? 'private (RFC1918)' : o[0] === 172 && o[1] >= 16 && o[1] <= 31 ? 'private (RFC1918)' :
      o[0] === 192 && o[1] === 168 ? 'private (RFC1918)' : o[0] === 127 ? 'loopback' :
      o[0] >= 224 && o[0] <= 239 ? 'multicast' : o[0] === 0 ? 'this network' :
      s === '255.255.255.255' ? 'broadcast' : o[0] === 169 && o[1] === 254 ? 'link-local' : 'public/unicast';
    return { input: v, valid: true, classification: cls };
  },
  ipv6(v) {
    const s = v.trim();
    if (!netIsIPv6(s)) return { input: v, valid: false, reason: 'not valid IPv6' };
    const low = s.toLowerCase();
    const cls = low === '::1' ? 'loopback' : low === '::' ? 'unspecified' :
      low.startsWith('fe80:') ? 'link-local' : low.startsWith('fc') || low.startsWith('fd') ? 'unique-local' :
      low.startsWith('ff') ? 'multicast' : 'global-unicast';
    return { input: v, valid: true, classification: cls };
  },
  mac(v) {
    const s = v.trim().toUpperCase();
    const m = s.match(/^([0-9A-F]{2})[:-]([0-9A-F]{2})[:-]([0-9A-F]{2})[:-]([0-9A-F]{2})[:-]([0-9A-F]{2})[:-]([0-9A-F]{2})$/) ||
              s.match(/^([0-9A-F]{4})\.([0-9A-F]{4})\.([0-9A-F]{4})$/) ||
              s.match(/^([0-9A-F]{12})$/);
    if (!m) return { input: v, valid: false, reason: 'must be XX:XX:XX:XX:XX:XX, XXXX.XXXX.XXXX, or 12 hex chars' };
    const hex = m.slice(1).join('').replace(/[^0-9A-F]/g, '');
    const first = parseInt(hex.slice(0, 2), 16);
    return {
      input: v, valid: true, normalized: hex.match(/../g).join(':'),
      oui: hex.slice(0, 6).match(/../g).join(':'),
      multicast: !!(first & 1), locally_administered: !!((first >> 1) & 1),
    };
  },
  asn(v) {
    const s = v.trim().toUpperCase();
    const m = s.match(/^(?:AS)?(\d+)$/);
    if (!m) return { input: v, valid: false, reason: 'must look like AS12345 or 12345' };
    const n = +m[1];
    if (n < 1 || n > 4294967295) return { input: v, valid: false, reason: 'out of range (1-4294967295)' };
    const scope = n <= 65535 ? '16-bit' : '32-bit';
    const priv = (n >= 64512 && n <= 65534) || (n >= 4200000000 && n <= 4294967294);
    return { input: v, valid: true, asn: 'AS' + n, scope, reserved: priv ? 'private-use' : 'public' };
  },
  e164(v) {
    const s = v.replace(/[\s\-.()]/g, '');
    const ok = /^\+[1-9]\d{7,14}$/.test(s);
    return { input: v, valid: ok, ...(ok ? { normalized: s, country_code: s.match(/^\+(\d{1,3})/)[1] } : { reason: 'must be + followed by 8-15 digits (e.g. +16315551234)' }) };
  },
  // ---- Security & cryptography ----
  async pwned(v) {
    if (!v) return { input: '(empty)', valid: false, reason: 'password required' };
    const sha1 = createHash('sha1').update(v, 'utf8').digest('hex').toUpperCase();
    const prefix = sha1.slice(0, 5), suffix = sha1.slice(5);
    const body = await fetchText(`https://api.pwnedpasswords.com/range/${prefix}`).catch(e => { throw new Error('HIBP lookup failed: ' + (e.message || e)); });
    const line = body.split('\n').find(l => l.split(':')[0].trim() === suffix);
    const count = line ? parseInt(line.split(':')[1], 10) : 0;
    return { valid: true, breached: count > 0, breach_count: count, method: 'k-anonymity (only first 5 chars of SHA-1 left this server)', ...(count > 0 ? { warning: 'This password appears in known breaches — do not use it.' } : { note: 'Not found in known breaches.' }) };
  },
  jwt(v) {
    const s = v.trim();
    const parts = s.split('.');
    if (parts.length !== 3) return { input: '(redacted)', valid: false, reason: 'must have 3 dot-separated parts' };
    const dec = p => JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    let header, payload;
    try { header = dec(parts[0]); payload = dec(parts[1]); }
    catch { return { input: '(redacted)', valid: false, reason: 'header/payload are not valid base64url JSON' }; }
    const now = Math.floor(Date.now() / 1000);
    const exp = typeof payload.exp === 'number' ? payload.exp : null;
    return {
      valid: true, algorithm: header.alg || null, type: header.typ || null,
      subject: payload.sub ?? null, issuer: payload.iss ?? null,
      issued_at: payload.iat ? new Date(payload.iat * 1000).toISOString() : null,
      expires_at: exp ? new Date(exp * 1000).toISOString() : null,
      expired: exp ? now > exp : null,
      disclaimer: 'Structural decode only — signature NOT verified.',
    };
  },
  base64(v) {
    const s = v.trim();
    const std = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s) && s.length % 4 === 0 && s.length > 0;
    const url = /^(?:[A-Za-z0-9\-_]{4})*(?:[A-Za-z0-9\-_]{2}==|[A-Za-z0-9\-_]{3}=?|[A-Za-z0-9\-_]{4})?$/.test(s) && s.length > 0;
    return { input: v.slice(0, 64) + (v.length > 64 ? '…' : ''), valid: std || url, variant: std ? 'standard' : url ? 'base64url' : null, ...(std || url ? {} : { reason: 'fails strict base64/base64url structure' }) };
  },
  md5hash(v) {
    const s = v.trim().toLowerCase();
    const ok = /^[0-9a-f]{32}$/.test(s);
    return { input: v, valid: ok, algorithm: 'MD5', ...(ok ? {} : { reason: 'must be 32 hex chars' }) };
  },
  sha256hash(v) {
    const s = v.trim().toLowerCase();
    const ok = /^[0-9a-f]{64}$/.test(s);
    return { input: v, valid: ok, algorithm: 'SHA-256', ...(ok ? {} : { reason: 'must be 64 hex chars' }) };
  },
  uuid(v) {
    const s = v.trim().toLowerCase();
    const m = s.match(/^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/);
    if (!m) return { input: v, valid: false, reason: 'must be 8-4-4-4-12 hex' };
    return { input: v, valid: true, version: m[3][0], variant: /^8|^9|^a|^b/.test(m[4]) ? 'RFC 4122' : 'reserved' };
  },
  ulid(v) {
    const s = v.trim().toUpperCase();
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(s)) return { input: v, valid: false, reason: 'must be 26 chars of Crockford base32 (no I,L,O,U)' };
    const C = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    let ms = 0;
    for (let i = 0; i < 10; i++) ms = ms * 32 + C.indexOf(s[i]);
    return { input: v, valid: true, timestamp_ms: ms, timestamp: new Date(ms).toISOString() };
  },
  // ---- Blockchain & web3 ----
  evmAddress(v) {
    const s = v.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return { input: v, valid: false, reason: 'must be 0x + 40 hex chars' };
    const hex = s.slice(2).toLowerCase();
    const hash = keccak256Hex(Buffer.from(hex, 'ascii'));
    let checksummed = '0x';
    for (let i = 0; i < 40; i++) checksummed += parseInt(hash[i], 16) >= 8 ? hex[i].toUpperCase() : hex[i];
    const eip55 = s.slice(2) === checksummed.slice(2);
    const allLower = s.slice(2) === hex, allUpper = s.slice(2) === hex.toUpperCase();
    return { input: v, valid: true, eip55_checksum_valid: eip55 || allLower || allUpper, checksummed, note: allLower || allUpper ? 'all-lower/all-upper accepted (no checksum encoded)' : eip55 ? 'valid EIP-55 checksum' : 'INVALID EIP-55 checksum — possible typo' };
  },
  solanaAddress(v) {
    const s = v.trim();
    const bytes = base58Decode(s);
    const ok = !!bytes && bytes.length === 32;
    return { input: v, valid: ok, ...(ok ? { encoding: 'base58', bytes: 32 } : { reason: 'must be base58 decoding to exactly 32 bytes' }) };
  },
  btcAddress(v) {
    const s = v.trim();
    // Base58Check (P2PKH/P2SH)
    const raw = base58Decode(s);
    if (raw && (raw.length === 25)) {
      const ver = raw[0];
      const chk = createHash('sha256').update(createHash('sha256').update(raw.slice(0, 21)).digest()).digest().slice(0, 4);
      if (Buffer.from(chk).equals(Buffer.from(raw.slice(21)))) {
        const type = ver === 0x00 ? 'P2PKH' : ver === 0x05 ? 'P2SH' : ver === 0x6f ? 'P2PKH (testnet)' : ver === 0xc4 ? 'P2SH (testnet)' : 'unknown version ' + ver;
        return { input: v, valid: true, format: 'base58check', type };
      }
      return { input: v, valid: false, reason: 'fails base58check checksum' };
    }
    // Bech32/Bech32m (segwit)
    const bc = bech32Decode(s);
    if (bc && (bc.hrp === 'bc' || bc.hrp === 'tb' || bc.hrp === 'bcrt')) {
      const progLen = bc.program.length;
      const type = bc.version === 0 && progLen === 20 ? 'P2WPKH' : bc.version === 0 && progLen === 32 ? 'P2WSH' : `segwit v${bc.version}`;
      return { input: v, valid: true, format: bc.encoding, type, network: bc.hrp === 'bc' ? 'mainnet' : 'testnet/regtest' };
    }
    return { input: v, valid: false, reason: 'not a valid base58check or bech32 address' };
  },
  polkadotAddress(v) {
    const s = v.trim();
    const raw = base58Decode(s);
    if (!raw) return { input: v, valid: false, reason: 'not valid base58' };
    // SS58: prefix (1-2 bytes) + 32 bytes + checksum (1-2 bytes, blake2b("SS58PRE"+data))
    let prefix, body, csum;
    if (raw.length === 35) { prefix = raw[0]; if (prefix >= 64) return { input: v, valid: false, reason: 'bad ss58 prefix' }; body = raw.slice(1, 33); csum = raw.slice(33); }
    else if (raw.length === 36) { prefix = ((raw[0] & 0x3f) << 2) | (raw[1] >> 6); body = raw.slice(2, 34); csum = raw.slice(34); }
    else return { input: v, valid: false, reason: 'wrong length for ss58 (expected 35 or 36 bytes)' };
    const pre = Buffer.concat([Buffer.from('SS58PRE'), Buffer.from(raw.slice(0, raw.length - csum.length))]);
    const hash = createHash('blake2b512').update(pre).digest();
    const ok = hash[0] === csum[0] && (csum.length === 1 || hash[1] === csum[1]);
    const nets = { 0: 'Polkadot', 2: 'Kusama', 42: 'generic Substrate' };
    return { input: v, valid: ok, ...(ok ? { prefix, network: nets[prefix] || `ss58 prefix ${prefix}` } : { reason: 'fails ss58 checksum' }) };
  },
  ens(v) {
    const s = v.trim().toLowerCase();
    if (s.length > 255 || s.length === 0) return { input: v, valid: false, reason: 'empty or over 255 chars' };
    const labels = s.split('.');
    if (labels.length < 2) return { input: v, valid: false, reason: 'must have at least one dot (e.g. name.eth)' };
    for (const l of labels) {
      if (!l || l.length > 63 || !/^[a-z0-9-]+$/.test(l) || l.startsWith('-') || l.endsWith('-') || l.includes('--'))
        return { input: v, valid: false, reason: `bad label "${l}" (EIP-137: a-z, 0-9, hyphen, no leading/trailing/double hyphen)` };
    }
    return { input: v, valid: true, labels, tld: labels[labels.length - 1], is_eth: labels[labels.length - 1] === 'eth' };
  },
  // ---- Development & data formats ----
  semver(v) {
    const s = v.trim().replace(/^v/i, '');
    const m = s.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/);
    if (!m) return { input: v, valid: false, reason: 'must match SemVer 2.0.0 (e.g. 1.2.3, 2.0.0-beta.1+build)' };
    return { input: v, valid: true, major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] || null, build: m[5] || null };
  },
  cron(v) {
    const s = v.trim();
    const parts = s.split(/\s+/);
    if (parts.length !== 5 && parts.length !== 6) return { input: v, valid: false, reason: 'must have 5 fields (min hour dom month dow) or 6 (with seconds)' };
    const names = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
    const fields = parts.length === 6 ? parts.slice(1) : parts; // drop seconds for next-run calc
    const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
    const parseField = (f, [lo, hi]) => {
      let ff = f.toLowerCase();
      for (const [n, num] of Object.entries(names)) ff = ff.replace(new RegExp(`\\b${n}\\b`, 'g'), num);
      if (ff === '*') return { ok: true, all: true };
      const vals = new Set();
      for (const seg of ff.split(',')) {
        let m = seg.match(/^\*\/(\d+)$/);
        let a, b, step;
        if (m) { a = lo; b = hi; step = +m[1]; }
        else {
          m = seg.match(/^(\d+)(?:-(\d+))?(?:\/(\d+))?$/);
          if (!m) return { ok: false };
          [a, b, step] = [+m[1], m[2] !== undefined ? +m[2] : +m[1], m[3] !== undefined ? +m[3] : 1];
        }
        if (a < lo || b > hi || a > b || step < 1) return { ok: false };
        for (let x = a; x <= b; x += step) vals.add(x === 7 && hi === 7 ? 0 : x);
      }
      return { ok: true, vals };
    };
    const parsed = fields.map((f, i) => parseField(f, ranges[i]));
    const badIdx = parsed.findIndex(p => !p.ok);
    if (badIdx >= 0) return { input: v, valid: false, reason: `field ${badIdx + 1} ("${fields[badIdx]}") out of range or malformed` };
    // next run: step minute-by-minute up to 366 days
    const [mi, hr, dom, mon, dow] = parsed;
    const match = d => (!mi.vals || mi.vals.has(d.getMinutes())) && (!hr.vals || hr.vals.has(d.getHours())) &&
      (!mon.vals || mon.vals.has(d.getMonth() + 1)) &&
      ((!dom.vals || dom.vals.has(d.getDate())) || (!dow.vals || dow.vals.has(d.getDay())));
    const t = new Date(); t.setSeconds(0, 0); t.setMinutes(t.getMinutes() + 1);
    let next = null;
    for (let i = 0; i < 366 * 1440; i++) { if (match(t)) { next = new Date(t); break; } t.setMinutes(t.getMinutes() + 1); }
    return { input: v, valid: true, fields: parts.length, next_run: next ? next.toISOString() : null };
  },
  json(v) {
    try {
      const o = JSON.parse(v);
      const t = Array.isArray(o) ? 'array' : o === null ? 'null' : typeof o;
      return { valid: true, type: t, ...(t === 'array' ? { length: o.length } : t === 'object' ? { keys: Object.keys(o).length } : {}) };
    } catch (e) {
      const m = String(e.message).match(/position (\d+)/);
      return { valid: false, reason: 'invalid JSON: ' + e.message, ...(m ? { error_at: +m[1], context: v.slice(Math.max(0, +m[1] - 20), +m[1] + 20) } : {}) };
    }
  },
  // ---- Smart contract surface linter (text in, no downloads, no subprocesses) ----
  contract(v) {
    const code = (v || '').trim();
    if (code.length > 10000) return { valid: false, chars_scanned: code.length, reason: 'snippet too large (max 10,000 characters)' };
    const warnings = [];
    // EVM / Solidity surface-level checks
    if (/\bselfdestruct\s*\(/.test(code)) warnings.push('selfdestruct() allows contract destruction and fund draining');
    if (/\bdelegatecall\s*\(/.test(code)) warnings.push('delegatecall() can allow arbitrary code execution in the caller context');
    if (/\btx\.origin\b/.test(code)) warnings.push('tx.origin used — vulnerable to phishing; use msg.sender for authorization');
    if (/\bblock\.timestamp\b/.test(code)) warnings.push('block.timestamp used — miner-manipulable; unsafe for randomness or critical logic');
    if (/\btransferFrom\s*\(/.test(code) && !/\brequire\s*\(/.test(code)) warnings.push('transferFrom() without a visible require() check');
    // Solana / Rust surface-level checks
    if (/\bunsafe\s*\{/.test(code)) warnings.push('unsafe{} block detected — bypasses Rust memory safety guarantees');
    if (/\bAccountInfo\b/.test(code) && !/\bis_signer\b/.test(code)) warnings.push('AccountInfo used without a visible is_signer check — possible missing authorization');
    return {
      chars_scanned: code.length,
      issues_found: warnings.length,
      warnings: warnings.length ? warnings : ['No basic surface-level issues detected'],
      disclaimer: 'Regex-based surface linter only — not a formal security audit. False positives and false negatives are expected.',
    };
  },
  emailDisposable(v) {
    const m = String(v || '').trim().toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})$/);
    if (!m) return { input: v, valid: false, reason: 'not an email address' };
    const domain = m[1];
    if (!DISPOSABLE_DOMAINS.size) return { input: v, domain, disposable: null, reason: 'blocklist unavailable (fetch failed)' };
    return { input: v, domain, disposable: DISPOSABLE_DOMAINS.has(domain), blocklist_size: DISPOSABLE_DOMAINS.size };
  },
  passwordStrength(v) {
    const s = String(v || '');
    const common = new Set(['123456','password','123456789','qwerty','12345678','111111','12345','123123','abc123','password1','1234567','qwerty123','admin','letmein','welcome','monkey','dragon','football','1234567890','654321','1q2w3e4r','baseball','superman','trustno1','iloveyou','starwars']);
    const feedback = [];
    const hasLower = /[a-z]/.test(s), hasUpper = /[A-Z]/.test(s), hasDigit = /\d/.test(s), hasSym = /[^a-zA-Z0-9]/.test(s);
    const classes = [hasLower, hasUpper, hasDigit, hasSym].filter(Boolean).length;
    let score = 0;
    if (s.length >= 8) score++; else feedback.push('use at least 8 characters');
    if (s.length >= 12) score++;
    if (classes >= 3) score++; else feedback.push('mix lowercase, uppercase, digits and symbols');
    if (classes === 4 && s.length >= 16) score++;
    if (/(.)\1{2,}/.test(s)) { score = Math.max(0, score - 1); feedback.push('avoid repeated characters'); }
    if (/^(123|abc|qwe|asd|password)/i.test(s)) { score = Math.max(0, score - 1); feedback.push('avoid common sequences'); }
    const isCommon = common.has(s.toLowerCase());
    if (isCommon) { score = 0; feedback.push('this is one of the most common passwords in the world'); }
    score = Math.min(4, score);
    const pool = (hasLower ? 26 : 0) + (hasUpper ? 26 : 0) + (hasDigit ? 10 : 0) + (hasSym ? 33 : 0);
    let crack = 'instant';
    if (pool > 0 && s.length > 0 && !isCommon) {
      const secs = Math.pow(pool, Math.min(s.length, 64)) / 1e10; // 10B guesses/sec
      crack = secs < 1 ? 'instant' : secs < 60 ? `${Math.round(secs)} seconds` : secs < 3600 ? `${Math.round(secs / 60)} minutes` : secs < 86400 ? `${Math.round(secs / 3600)} hours` : secs < 31557600 ? `${Math.round(secs / 86400)} days` : secs < 31557600 * 100 ? `${Math.round(secs / 31557600)} years` : `${Math.round(secs / 31557600 / 100)} centuries`;
    }
    return { length: s.length, score, label: ['very weak', 'weak', 'fair', 'strong', 'very strong'][score], estimated_crack_time: crack, feedback: feedback.length ? feedback : ['good password hygiene'] };
  },
  lightning(v) {
    const s = (v || '').trim();
    const dec = bech32PlainDecode(s);
    if (!dec) return { input: v, valid: false, reason: 'fails bech32 checksum' };
    const m = dec.hrp.match(/^ln(bc|tb|bcrt|sb)(\d+[munp]?)?$/);
    if (!m) return { input: v, valid: false, reason: 'bad HRP: expected ln{bc|tb|bcrt|sb}[amount][multiplier]' };
    const nets = { bc: 'mainnet', tb: 'testnet', bcrt: 'regtest', sb: 'signet' };
    let amountMsat = null;
    if (m[2]) {
      const am = m[2].match(/^(\d+)([munp])?$/);
      const mult = { m: 1e8, u: 1e5, n: 1e2, p: 0.1 };
      amountMsat = Math.round(parseInt(am[1], 10) * (am[2] ? mult[am[2]] : 1e11));
    }
    const bits = dec.data; // 5-bit groups, checksum stripped
    if (bits.length < 7 + 104) return { input: v, valid: false, reason: 'too short: missing timestamp or signature' };
    let ts = 0;
    for (let i = 0; i < 7; i++) ts = ts * 32 + bits[i];
    const body = bits.slice(7, bits.length - 104); // tagged fields between timestamp and signature
    const fieldNames = { 1: 'payment_hash', 3: 'routing_hint', 6: 'expiry', 9: 'fallback_address', 13: 'description', 19: 'payee_node', 23: 'description_hash', 24: 'min_final_cltv_expiry' };
    const fields = [];
    let i = 0, walkOk = true;
    while (i < body.length) {
      if (i + 3 > body.length) { walkOk = false; break; }
      const type = body[i], len = body[i + 1] * 32 + body[i + 2];
      if (i + 3 + len > body.length) { walkOk = false; break; }
      fields.push(fieldNames[type] || `unknown_${type}`);
      i += 3 + len;
    }
    if (!walkOk) return { input: v, valid: false, reason: 'malformed tagged fields' };
    return { input: v, valid: true, network: nets[m[1]], amount_msat: amountMsat, created_at: new Date(ts * 1000).toISOString(), tagged_fields: fields, signature_present: true };
  },
  async dns(v) {
    const s = v.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (!/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.[a-z0-9-]{1,63})*\.[a-z]{2,}$/.test(s)) return { input: v, valid: false, reason: 'not a valid domain format' };
    const types = { A: 1, NS: 2, MX: 15, TXT: 16 };
    const records = {};
    try {
      for (const [name, code] of Object.entries(types)) {
        const d = await fetchJsonSimple(`https://dns.google/resolve?name=${encodeURIComponent(s)}&type=${code}`);
        records[name] = (d.Answer || []).filter(a => a.type === code).map(a => a.data);
      }
    } catch (e) { return { input: v, valid: false, reason: 'DNS lookup failed: ' + (e.message || e) }; }
    const any = Object.values(records).some(r => r.length);
    return { input: v, valid: any, domain: s, records, ...(any ? {} : { reason: 'no A/NS/MX/TXT records found' }) };
  },
  orcid(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^\d{15}[\dX]$/.test(s)) return { input: v, valid: false, reason: 'must be 16 chars: 15 digits + digit/X check char (e.g. 0000-0002-1825-0097)' };
    let total = 0;
    for (let i = 0; i < 15; i++) total = (total + +s[i]) * 2;
    const check = (12 - (total % 11)) % 11;
    const expected = check === 10 ? 'X' : String(check);
    const ok = s[15] === expected;
    return { input: v, valid: ok, formatted: `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`, ...(ok ? {} : { reason: 'fails ISO 7064 MOD 11-2 checksum' }) };
  },
  issn(v) {
    const s = v.replace(/[\s-]/g, '').toUpperCase();
    if (!/^\d{7}[\dX]$/.test(s)) return { input: v, valid: false, reason: 'must be 8 chars: 7 digits + digit/X check char (e.g. 0378-5955)' };
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += +s[i] * (8 - i);
    const check = (11 - (sum % 11)) % 11;
    const expected = check === 10 ? 'X' : String(check);
    const ok = s[7] === expected;
    return { input: v, valid: ok, formatted: `${s.slice(0, 4)}-${s.slice(4)}`, ...(ok ? {} : { reason: 'fails ISSN check digit' }) };
  },
  sshkey(v) {
    const parts = String(v || '').trim().split(/\s+/);
    if (parts.length < 2) return { valid: false, reason: 'must look like "<algo> <base64> [comment]"' };
    const [algo, b64] = parts;
    const algos = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com'];
    if (!algos.includes(algo)) return { valid: false, reason: 'unrecognized key algorithm: ' + algo };
    let buf;
    try { buf = Buffer.from(b64, 'base64'); } catch { return { valid: false, reason: 'key body is not valid base64' }; }
    if (!buf.length || buf.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) return { valid: false, reason: 'key body is not valid base64' };
    if (buf.length < 4) return { valid: false, reason: 'key blob too short' };
    const len = buf.readUInt32BE(0);
    if (4 + len > buf.length || buf.slice(4, 4 + len).toString('ascii') !== algo) return { valid: false, reason: 'key blob algorithm field does not match the declared algorithm' };
    let bits = null;
    try {
      let off = 4 + len;
      const readStr = () => { const l = buf.readUInt32BE(off); off += 4; const s2 = buf.slice(off, off + l); off += l; return s2; };
      if (algo === 'ssh-ed25519' || algo === 'sk-ssh-ed25519@openssh.com') { const k = readStr(); bits = k.length * 8; }
      else if (algo === 'ssh-rsa') { readStr(); const n2 = readStr(); bits = (n2.length - (n2[0] === 0 ? 1 : 0)) * 8; }
      else if (algo.startsWith('ecdsa')) { readStr(); const pt = readStr(); bits = (pt.length - 1) * 4; }
    } catch { /* bits stays null */ }
    return { valid: true, algorithm: algo, ...(bits ? { key_bits: bits } : {}), comment: parts.length > 2 ? parts.slice(2).join(' ').slice(0, 64) : null, note: 'Structure validated only — the key material itself is never echoed.' };
  },
  async urlmalicious(v) {
    const s = String(v || '').trim();
    let host = s;
    try { host = new URL(s.includes('://') ? s : 'http://' + s).hostname; } catch { /* keep raw input */ }
    host = (host || '').toLowerCase();
    if (!host || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return { input: v, valid: false, status: 'unknown', reason: 'could not parse a host from the input' };
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      let r;
      try {
        r = await fetch('https://urlhaus-api.abuse.ch/v1/host/', { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'host=' + encodeURIComponent(host) });
      } finally { clearTimeout(t); }
      if (!r.ok) return { input: v, host, status: 'unknown', reason: `URLhaus lookup unavailable (HTTP ${r.status})` };
      const d = await r.json();
      if (d.query_status === 'ok' && (d.urls || []).length) return { input: v, host, status: 'malicious', valid: false, urlhaus_listed: true, recent_urls: (d.urls || []).slice(0, 3).map(u => ({ url: u.url, status: u.url_status, threat: u.threat })) };
      if (d.query_status === 'no_results' || d.query_status === 'ok') return { input: v, host, status: 'clean', valid: true, urlhaus_listed: false };
      return { input: v, host, status: 'unknown', reason: 'URLhaus returned: ' + (d.query_status || 'no status') };
    } catch (e) { return { input: v, host, status: 'unknown', reason: 'URLhaus lookup failed: ' + (e.message || e) }; }
  },
}; // end VERIFY_FNS

// ---- endpoint table: path, price tier const name, query param, summary, operationId ----
const VERIFY_APIS = [
  // Financial
  { key: 'iban', path: '/verify/iban', price: 'PRICE', param: 'iban', op: 'verifyIban', summary: 'Validates an IBAN checksum (ISO 13616 mod-97) and parses country/bank codes' },
  { key: 'routing', path: '/verify/routing', price: 'PRICE', param: 'routing', op: 'verifyRouting', summary: 'Validates a US bank routing number (ABA) checksum' },
  { key: 'card', path: '/verify/card', price: 'PRICE', param: 'number', op: 'verifyCard', summary: 'Validates a card number Luhn checksum and detects the brand (format check only)' },
  { key: 'swift', path: '/verify/swift', price: 'PRICE', param: 'swift', op: 'verifySwift', summary: 'Validates a SWIFT/BIC code structure and parses bank/country/branch' },
  { key: 'isin', path: '/verify/isin', price: 'PRICE', param: 'isin', op: 'verifyIsin', summary: 'Validates an ISIN securities identifier checksum' },
  { key: 'cusip', path: '/verify/cusip', price: 'PRICE', param: 'cusip', op: 'verifyCusip', summary: 'Validates a CUSIP securities identifier checksum' },
  { key: 'sedol', path: '/verify/sedol', price: 'PRICE', param: 'sedol', op: 'verifySedol', summary: 'Validates a SEDOL (UK securities) checksum' },
  { key: 'upi', path: '/verify/upi', price: 'PRICE', param: 'upi', op: 'verifyUpi', summary: 'Validates a UPI ID format (India, handle@bank)' },
  // Identity
  { key: 'vat', path: '/verify/vat', price: 'PRICE', param: 'vat', op: 'verifyVat', summary: 'Validates an EU/GB VAT number format per country rules' },
  { key: 'ein', path: '/verify/ein', price: 'PRICE', param: 'ein', op: 'verifyEin', summary: 'Validates a US EIN format and IRS prefix' },
  { key: 'lei', path: '/verify/lei', price: 'PRICE', param: 'lei', op: 'verifyLei', summary: 'Validates a Legal Entity Identifier (ISO 17442 mod-97)' },
  { key: 'ssn', path: '/verify/ssn', price: 'PRICE', param: 'ssn', op: 'verifySsn', summary: 'Validates a US SSN format against impossible SSA combinations (format only)' },
  { key: 'mrz', path: '/verify/passport/mrz', price: 'PRICE', param: 'mrz', op: 'verifyMrz', summary: 'Validates passport MRZ check digits (ICAO 9303, 2x44 chars)' },
  { key: 'nino', path: '/verify/nino', price: 'PRICE', param: 'nino', op: 'verifyNino', summary: 'Validates a UK National Insurance number format and prefix rules' },
  { key: 'sin', path: '/verify/sin', price: 'PRICE', param: 'sin', op: 'verifySin', summary: 'Validates a Canadian Social Insurance Number against the Luhn checksum' },
  // Retail / logistics / auto
  { key: 'upc', path: '/verify/upc', price: 'PRICE', param: 'upc', op: 'verifyUpc', summary: 'Validates UPC-A and UPC-E barcode checksums' },
  { key: 'ean', path: '/verify/ean', price: 'PRICE', param: 'ean', op: 'verifyEan', summary: 'Validates EAN-13/EAN-8 barcode checksums' },
  { key: 'isbn', path: '/verify/isbn', price: 'PRICE', param: 'isbn', op: 'verifyIsbn', summary: 'Validates ISBN-10 and ISBN-13 checksums and reports the detected format' },
  { key: 'vin', path: '/verify/vin', price: 'PRICE', param: 'vin', op: 'verifyVin', summary: 'Validates a VIN check digit and decodes year/plant' },
  { key: 'usps', path: '/verify/usps', price: 'PRICE', param: 'tracking', op: 'verifyUsps', summary: 'Validates a USPS tracking number checksum' },
  { key: 'ups', path: '/verify/ups', price: 'PRICE', param: 'tracking', op: 'verifyUps', summary: 'Validates a UPS tracking number (1Z) check digit' },
  { key: 'fedex', path: '/verify/fedex', price: 'PRICE', param: 'tracking', op: 'verifyFedex', summary: 'Validates FedEx tracking number structure (12/15/20/22 digits; checksum not published by FedEx)' },
  { key: 'imei', path: '/verify/imei', price: 'PRICE', param: 'imei', op: 'verifyImei', summary: 'Validates a device IMEI number against the Luhn checksum and reports the TAC prefix' },
  { key: 'meid', path: '/verify/meid', price: 'PRICE', param: 'meid', op: 'verifyMeid', summary: 'Validates a device MEID hex format and check digit' },
  { key: 'container', path: '/verify/container', price: 'PRICE', param: 'container', op: 'verifyContainer', summary: 'Validates an ISO 6346 shipping container code check digit' },
  // Network
  { key: 'email', path: '/verify/email', price: 'VERIFY_PRICE', param: 'email', op: 'verifyEmail', summary: 'Validates email syntax and live MX records via DNS-over-HTTPS' },
  { key: 'emailDisposable', path: '/verify/email-disposable', price: 'UTILS_PRICE', param: 'email', op: 'verifyEmailDisposable', summary: 'Checks whether an email domain is a known disposable/throwaway provider' },
  { key: 'domain', path: '/verify/domain', price: 'PRICE', param: 'domain', op: 'verifyDomain', summary: 'Returns RDAP registration status, age, expiry, and registrar for a domain' },
  { key: 'ssl', path: '/verify/ssl', price: 'PRICE', param: 'domain', op: 'verifySsl', summary: 'Fetches a domain TLS certificate and reports validity window and expiry' },
  { key: 'ipv4', path: '/verify/ipv4', price: 'UTILS_PRICE', param: 'ip', op: 'verifyIpv4', summary: 'Validates IPv4 format and classifies the address range' },
  { key: 'ipv6', path: '/verify/ipv6', price: 'UTILS_PRICE', param: 'ip', op: 'verifyIpv6', summary: 'Validates IPv6 format and classifies the address range' },
  { key: 'mac', path: '/verify/mac', price: 'UTILS_PRICE', param: 'mac', op: 'verifyMac', summary: 'Validates a MAC address and parses OUI/multicast bits' },
  { key: 'asn', path: '/verify/asn', price: 'UTILS_PRICE', param: 'asn', op: 'verifyAsn', summary: 'Validates an Autonomous System Number and reports scope' },
  { key: 'e164', path: '/verify/e164', price: 'UTILS_PRICE', param: 'phone', op: 'verifyE164', summary: 'Validates E.164 international phone number formatting' },
  // Security
  { key: 'pwned', path: '/verify/pwned', price: 'VERIFY_PRICE', param: 'password', op: 'verifyPwned', summary: 'Checks a password against breach data via HIBP k-anonymity (never sent in full)' },
  { key: 'passwordStrength', path: '/verify/password-strength', price: 'UTILS_PRICE', param: 'password', op: 'verifyPasswordStrength', summary: 'Scores password strength 0-4 with crack-time estimate and feedback (password never echoed back)' },
  { key: 'jwt', path: '/verify/jwt', price: 'UTILS_PRICE', param: 'token', op: 'verifyJwt', summary: 'Structurally decodes a JWT header/payload and checks expiry (no signature verify)' },
  { key: 'base64', path: '/verify/base64', price: 'UTILS_PRICE', param: 'data', op: 'verifyBase64', summary: 'Strictly validates base64/base64url encoding structure' },
  { key: 'md5hash', path: '/verify/hash/md5', price: 'UTILS_PRICE', param: 'hash', op: 'verifyMd5', summary: 'Validates a 32-char MD5 hex digest format' },
  { key: 'sha256hash', path: '/verify/hash/sha256', price: 'UTILS_PRICE', param: 'hash', op: 'verifySha256', summary: 'Validates a 64-char SHA-256 hex digest format' },
  { key: 'uuid', path: '/verify/uuid', price: 'UTILS_PRICE', param: 'uuid', op: 'verifyUuid', summary: 'Validates UUID structure and detects the version' },
  { key: 'ulid', path: '/verify/ulid', price: 'UTILS_PRICE', param: 'ulid', op: 'verifyUlid', summary: 'Validates ULID format and extracts its timestamp' },
  // Blockchain
  { key: 'evmAddress', path: '/verify/address/evm', price: 'UTILS_PRICE', param: 'address', op: 'verifyEvmAddress', summary: 'Validates an EVM address and its EIP-55 checksum' },
  { key: 'solanaAddress', path: '/verify/address/solana', price: 'UTILS_PRICE', param: 'address', op: 'verifySolanaAddress', summary: 'Validates a Solana address (base58, 32 bytes)' },
  { key: 'btcAddress', path: '/verify/address/btc', price: 'UTILS_PRICE', param: 'address', op: 'verifyBtcAddress', summary: 'Validates Bitcoin P2PKH/P2SH/bech32 addresses' },
  { key: 'polkadotAddress', path: '/verify/address/polkadot', price: 'UTILS_PRICE', param: 'address', op: 'verifyPolkadotAddress', summary: 'Validates a Polkadot/Substrate ss58 address checksum' },
  { key: 'ens', path: '/verify/ens', price: 'UTILS_PRICE', param: 'name', op: 'verifyEns', summary: 'Validates an ENS name against EIP-137 normalization rules' },
  { key: 'lightning', path: '/verify/lightning', price: 'UTILS_PRICE', param: 'invoice', op: 'verifyLightning', summary: 'Validates a BOLT11 Lightning invoice: bech32 checksum, network, amount, timestamp and tagged fields' },
  { key: 'contract', path: '/verify/contract', price: 'UTILS_PRICE', param: 'code', op: 'verifyContract', summary: 'Surface-level smart-contract linter: flags dangerous Solidity/Rust patterns (selfdestruct, delegatecall, tx.origin, unsafe blocks, missing signer checks)' },
  // Dev
  { key: 'semver', path: '/verify/semver', price: 'UTILS_PRICE', param: 'version', op: 'verifySemver', summary: 'Validates Semantic Versioning 2.0.0 format' },
  { key: 'cron', path: '/verify/cron', price: 'UTILS_PRICE', param: 'cron', op: 'verifyCron', summary: 'Validates a cron expression and computes the next run time' },
  { key: 'json', path: '/verify/json', price: 'UTILS_PRICE', param: 'json', op: 'verifyJson', summary: 'Strictly validates JSON and pinpoints syntax errors' },
  { key: 'dns', path: '/verify/dns', price: 'UTILS_PRICE', param: 'domain', op: 'verifyDns', summary: 'Returns DNS records (A/NS/MX/TXT) for a domain via DNS-over-HTTPS' },
  { key: 'orcid', path: '/verify/orcid', price: 'UTILS_PRICE', param: 'orcid', op: 'verifyOrcid', summary: 'Validates an ORCID iD checksum (ISO 7064 MOD 11-2)' },
  { key: 'issn', path: '/verify/issn', price: 'UTILS_PRICE', param: 'issn', op: 'verifyIssn', summary: 'Validates an ISSN check digit (ISO 3297)' },
  { key: 'sshkey', path: '/verify/ssh-key', price: 'UTILS_PRICE', param: 'key', op: 'verifySshKey', summary: 'Validates an OpenSSH public key structure and reports algorithm/bit length (key is never echoed)' },
  { key: 'urlmalicious', path: '/verify/url-malicious', price: 'UTILS_PRICE', param: 'url', op: 'verifyUrlMalicious', summary: 'Checks a URL/host against the URLhaus malware feed: clean, malicious, or unknown' },
];
// price tier -> { amount6, label }
const VERIFY_TIERS = {
  PRICE: { amount: '0.005000', label: '$0.005' },
  CHAIN_PRICE: { amount: '0.003000', label: '$0.003' },
  UTILS_PRICE: { amount: '0.001000', label: '$0.001' },
  VERIFY_PRICE: { amount: '0.010000', label: '$0.01' },
  AI_PRICE: { amount: '0.010000', label: '$0.01' },
};
const _priceConst = () => ({ PRICE, CHAIN_PRICE, UTILS_PRICE, VERIFY_PRICE, AI_PRICE });
function buildVerifyMw() {
  const mw = {};
  for (const v of VERIFY_APIS) {
    mw[`GET ${v.path}`] = {
      accepts: acceptsFor(_priceConst()[v.price]),
      description: `Returns a JSON object: ${v.summary.charAt(0).toLowerCase() + v.summary.slice(1)}`,
      extensions: bazaarExt([{ n: v.param, req: true, d: `Value to verify` }]),
    };
  }
  return mw;
}
function registerVerifyRoutes(app) {
  for (const v of VERIFY_APIS) {
    app.get(v.path, async (req, res) => {
      const val = (req.query[v.param] || '').toString();
      if (!val.trim()) return res.status(400).json({ error: `missing ?${v.param}= parameter` });
      try {
        console.log(`PAID ${v.path} ${new Date().toISOString()}`); // buyer analytics: which endpoint sold
        res.json(await VERIFY_FNS[v.key](val));
      } catch (e) {
        res.status(502).json({ error: `${v.path} failed: ${String(e.message || e)}` });
      }
    });
  }
}
function buildVerifyOapiPaths() {
  const paths = {};
  for (const v of VERIFY_APIS) {
    const t = VERIFY_TIERS[v.price];
    paths[v.path] = {
      get: {
        operationId: v.op,
        summary: v.summary,
        tags: ['Verification'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: t.amount }, protocols: [{ x402: {} }] },
        parameters: [{ name: v.param, in: 'query', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'Verification result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: `Payment Required: ${t.label} USDC via x402` },
        },
      },
    };
  }
  return paths;
}
function buildVerifyX402eps(ep) {
  return VERIFY_APIS.map(v => ep(v.path, v.summary, _priceConst()[v.price]));
}

// ================= generic paid utilities: converters, calculators, formatters (keyless, pure compute) =================
const UTILS_FNS = {
  textDiff(q) {
    const a = String(q.a || '').split('\n'), b = String(q.b || '').split('\n');
    if (a.length > 2000 || b.length > 2000) return { valid: false, reason: 'too many lines (max 2000 per text)' };
    const n = a.length, m = b.length;
    const hunks = [];
    const push = (type, line) => { const l = hunks[hunks.length - 1]; if (l && l.type === type) l.lines.push(line); else hunks.push({ type, lines: [line] }); };
    if (n * m > 2000000) {
      // large inputs: positional diff instead of full LCS
      const L = Math.max(n, m);
      for (let k = 0; k < L; k++) {
        if (k >= n) push('add', b[k]);
        else if (k >= m) push('del', a[k]);
        else if (a[k] !== b[k]) { push('del', a[k]); push('add', b[k]); }
        else push('same', a[k]);
      }
    } else {
      const W = m + 1, T = new Int32Array((n + 1) * W);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        T[i * W + j] = a[i] === b[j] ? T[(i + 1) * W + j + 1] + 1 : Math.max(T[(i + 1) * W + j], T[i * W + j + 1]);
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (a[i] === b[j]) { push('same', a[i]); i++; j++; }
        else if (T[(i + 1) * W + j] >= T[i * W + j + 1]) { push('del', a[i]); i++; }
        else { push('add', b[j]); j++; }
      }
      while (i < n) { push('del', a[i]); i++; }
      while (j < m) { push('add', b[j]); j++; }
    }
    let added = 0, removed = 0;
    for (const h of hunks) { if (h.type === 'add') added += h.lines.length; if (h.type === 'del') removed += h.lines.length; }
    const trimmed = hunks.length > 500;
    return { added_lines: added, removed_lines: removed, hunks: (trimmed ? hunks.slice(0, 500) : hunks), ...(trimmed ? { note: 'hunks truncated at 500' } : {}) };
  },
  qr(q) {
    const data = String(q.data || '');
    if (!data.trim()) return { valid: false, reason: 'missing data' };
    if (data.length > 2000) return { valid: false, reason: 'too long (max 2000 chars)' };
    const size = Math.min(1000, Math.max(50, parseInt(q.size || '200', 10) || 200));
    return {
      size,
      qr_url: `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(data)}`,
      note: 'QR image rendered by the free goqr.me API — hotlink the URL or download it.',
    };
  },
  timezone(q) {
    const at = String(q.at || '').trim();
    if (!at) return { valid: false, reason: 'missing ?at=' };
    let d;
    if (/^-?\d+$/.test(at)) d = new Date(parseInt(at, 10) * (at.replace('-', '').length > 11 ? 1 : 1000));
    else d = new Date(at);
    if (isNaN(d.getTime())) return { valid: false, reason: 'unparseable datetime (use ISO 8601 or a unix timestamp)' };
    const from = String(q.from || 'UTC'), to = String(q.to || '').trim();
    if (!to) return { valid: false, reason: 'missing ?to= timezone' };
    try {
      const fmt = (tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'full', timeStyle: 'long' }).format(d);
      const fromLocal = fmt(from), toLocal = fmt(to);
      return { input: at, unix: Math.floor(d.getTime() / 1000), iso_utc: d.toISOString(), from, from_local: fromLocal, to, to_local: toLocal };
    } catch (e) { return { valid: false, reason: 'bad timezone (use IANA names like America/New_York)' }; }
  },
  md2html(q) {
    const md = String(q.md || '');
    if (md.length > 100000) return { valid: false, reason: 'too large (max 100,000 chars)' };
    let h = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const blocks = [];
    h = h.replace(/```(\w*)\n([\s\S]*?)```/g, (mm, lang, code) => {
      blocks.push(`<pre><code${lang ? ` class="language-${lang}"` : ''}>${code.replace(/\n$/, '')}</code></pre>`);
      return `\u0000${blocks.length - 1}\u0000`;
    });
    const inline = (t) => t
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
    h = h.split('\n').map(line => {
      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) return `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`;
      if (/^---+$/.test(line.trim())) return '<hr>';
      if (/^\d+\.\s+/.test(line)) return `\u0001OL\u0001${inline(line.replace(/^\d+\.\s+/, ''))}`;
      if (/^[-*]\s+/.test(line)) return `\u0001UL\u0001${inline(line.replace(/^[-*]\s+/, ''))}`;
      if (line.trim() === '') return '';
      if (line.includes('\u0000')) return line;
      return `<p>${inline(line)}</p>`;
    }).join('\n');
    h = h.replace(/((?:\u0001(?:OL|UL)\u0001[^\n]*\n?)+)/g, (mm) => {
      const items = mm.trim().split('\n');
      const tag = items[0].startsWith('\u0001OL') ? 'ol' : 'ul';
      return `<${tag}>\n` + items.map(l => `<li>${l.replace(/^\u0001(?:OL|UL)\u0001/, '')}</li>`).join('\n') + `\n</${tag}>`;
    });
    h = h.replace(/\u0000(\d+)\u0000/g, (mm, i) => blocks[+i]);
    return { html: h };
  },
  html2md(q) {
    let t = String(q.html || '');
    if (t.length > 200000) return { valid: false, reason: 'too large (max 200,000 chars)' };
    t = t.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
    t = t.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, '\n```\n$1\n```\n');
    t = t.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, '**$2**');
    t = t.replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, '*$2*');
    t = t.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
    t = t.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
    t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|tr|table|ul|ol)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n- ').replace(/<h[1-6][^>]*>/gi, '\n## ');
    t = t.replace(/<[^>]+>/g, '');
    t = t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { markdown: t };
  },
  csv2json(q) {
    const s = String(q.csv || '');
    if (s.length > 200000) return { valid: false, reason: 'too large (max 200,000 chars)' };
    const rows = [];
    let row = [], cur = '', inQ = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inQ) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c; }
      else if (c === '"') inQ = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    const clean = rows.filter(r => r.length > 1 || (r[0] || '').trim() !== '');
    if (clean.length < 2) return { valid: false, reason: 'need a header row plus at least one data row' };
    if (clean.length > 5001) return { valid: false, reason: 'too many rows (max 5000)' };
    const headers = clean[0];
    return { rows: clean.length - 1, columns: headers, json: clean.slice(1).map(r => Object.fromEntries(headers.map((hh, ii) => [hh, r[ii] ?? null]))) };
  },
  json2csv(q) {
    let arr;
    try { arr = JSON.parse(String(q.json || '')); } catch (e) { return { valid: false, reason: 'invalid JSON' }; }
    if (!Array.isArray(arr) || !arr.length) return { valid: false, reason: 'need a non-empty JSON array of objects' };
    if (arr.length > 5000) return { valid: false, reason: 'too many rows (max 5000)' };
    const keys = [...new Set(arr.flatMap(o => (o && typeof o === 'object' ? Object.keys(o) : [])))].slice(0, 100);
    const esc = (x) => { const s2 = x == null ? '' : String(x); return /[",\n\r]/.test(s2) ? `"${s2.replace(/"/g, '""')}"` : s2; };
    const csv = keys.map(esc).join(',') + '\n' + arr.map(o => keys.map(k => esc(o ? o[k] : '')).join(',')).join('\n');
    return { rows: arr.length, columns: keys, csv };
  },
  passwordGenerator(q) {
    let len = parseInt(q.length || '16', 10);
    if (!Number.isFinite(len)) len = 16;
    len = Math.min(128, Math.max(8, len));
    const sets = { lower: 'abcdefghjkmnpqrstuvwxyz', upper: 'ABCDEFGHJKMNPQRSTUVWXYZ', digits: '23456789', symbols: '!@#$%^&*()-_=+' };
    const chosen = ['lower', 'upper', 'digits'];
    if (String(q.symbols || '') === 'true') chosen.push('symbols');
    const chars = chosen.map(k => sets[k]).join('');
    const limit = Math.floor(256 / chars.length) * chars.length;
    let pw = '';
    while (pw.length < len) {
      const bytes = new Uint8Array(64);
      crypto.getRandomValues(bytes);
      for (const b of bytes) { if (pw.length >= len) break; if (b < limit) pw += chars[b % chars.length]; }
    }
    return { password: pw, length: pw.length, character_sets: chosen };
  },
  jwtDecode(q) {
    const s = String(q.token || '').trim();
    const parts = s.split('.');
    if (parts.length !== 3) return { valid: false, reason: 'must have 3 dot-separated parts' };
    const dec = p => JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    try {
      return { valid: true, header: dec(parts[0]), payload: dec(parts[1]), signature: parts[2] ? '(present, not verified)' : '(none)' };
    } catch { return { valid: false, reason: 'header/payload are not valid base64url JSON' }; }
  },
  jsonValidate(q) {
    let doc;
    try { doc = JSON.parse(String(q.json || '')); } catch (e) { return { valid: false, errors: ['document is not valid JSON: ' + e.message] }; }
    if (!q.schema) return { valid: true, type: Array.isArray(doc) ? 'array' : doc === null ? 'null' : typeof doc, note: 'no schema supplied — syntax check only' };
    let schema;
    try { schema = JSON.parse(String(q.schema)); } catch (e) { return { valid: false, errors: ['schema is not valid JSON: ' + e.message] }; }
    const errors = [];
    const check = (val, sch, path) => {
      if (!sch || typeof sch !== 'object') return;
      if (sch.type) {
        const t = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val === 'number' && Number.isInteger(val) ? 'integer' : typeof val;
        if (sch.type !== t && !(sch.type === 'number' && t === 'integer')) errors.push(`${path}: expected ${sch.type}, got ${t}`);
      }
      if (Array.isArray(sch.enum) && !sch.enum.includes(val)) errors.push(`${path}: not in enum`);
      if (typeof val === 'number') {
        if (sch.minimum !== undefined && val < sch.minimum) errors.push(`${path}: below minimum ${sch.minimum}`);
        if (sch.maximum !== undefined && val > sch.maximum) errors.push(`${path}: above maximum ${sch.maximum}`);
      }
      if (typeof val === 'string') {
        if (sch.minLength !== undefined && val.length < sch.minLength) errors.push(`${path}: shorter than minLength ${sch.minLength}`);
        if (sch.maxLength !== undefined && val.length > sch.maxLength) errors.push(`${path}: longer than maxLength ${sch.maxLength}`);
        if (sch.pattern && !(new RegExp(sch.pattern)).test(val)) errors.push(`${path}: does not match pattern`);
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        for (const r of sch.required || []) if (!(r in val)) errors.push(`${path}: missing required property "${r}"`);
        if (sch.properties) for (const [k, sub] of Object.entries(sch.properties)) if (k in val) check(val[k], sub, path + '.' + k);
      }
      if (Array.isArray(val) && sch.items) val.slice(0, 100).forEach((item, i) => check(item, sch.items, `${path}[${i}]`));
    };
    check(doc, schema, '$');
    return { valid: errors.length === 0, errors: errors.slice(0, 20) };
  },
  cronExplain(q) {
    const s = String(q.cron || '').trim();
    const parts = s.split(/\s+/);
    if (parts.length !== 5) return { valid: false, reason: 'must have 5 fields (minute hour day-of-month month day-of-week)' };
    const monthNames = [null, 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const dowNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const field = (f, unit, names) => {
      if (f === '*') return `every ${unit}`;
      if (f.startsWith('*/')) return `every ${f.slice(2)} ${unit}s`;
      return f.split(',').map(seg => {
        if (seg.includes('/')) { const [r, st] = seg.split('/'); return `every ${st} ${unit}s within ${r}`; }
        if (seg.includes('-')) { const [a, b] = seg.split('-'); return `${names ? names[+a] : a} through ${names ? names[+b] : b}`; }
        return names ? names[+seg] : seg;
      }).join(', ');
    };
    const [mi, hr, dom, mon, dow] = parts;
    return {
      valid: true, expression: s,
      description: `minute: ${field(mi, 'minute')} | hour: ${field(hr, 'hour')} | day of month: ${field(dom, 'day')} | month: ${field(mon, 'month', monthNames)} | day of week: ${field(dow, 'day', dowNames)}`,
      fields: { minute: mi, hour: hr, day_of_month: dom, month: mon, day_of_week: dow },
    };
  },
  xml2json(q) {
    const s = String(q.xml || '');
    if (!s.trim()) return { valid: false, reason: 'empty input' };
    if (s.length > 200000) return { valid: false, reason: 'too large (max 200,000 chars)' };
    let i = 0;
    const n = s.length;
    function skipMisc() {
      while (i < n) {
        if (s.startsWith('<?', i)) { const e = s.indexOf('?>', i); i = e < 0 ? n : e + 2; }
        else if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i); i = e < 0 ? n : e + 3; }
        else if (s.startsWith('<!', i)) { const e = s.indexOf('>', i); i = e < 0 ? n : e + 1; }
        else if (/\s/.test(s[i])) i++;
        else break;
      }
    }
    function finish(name, attrs, children) {
      const node = {};
      if (Object.keys(attrs).length) node['@attrs'] = attrs;
      for (const c of children) {
        const k = Object.keys(c)[0];
        if (k === '#text') {
          if (children.length === 1 && !Object.keys(attrs).length) return { [name]: c['#text'] };
          node['#text'] = c['#text'];
        } else {
          if (node[k] === undefined) node[k] = c[k];
          else if (Array.isArray(node[k])) node[k].push(c[k]);
          else node[k] = [node[k], c[k]];
        }
      }
      if (!children.length && !Object.keys(attrs).length) return { [name]: '' };
      return { [name]: node };
    }
    function parseElement() {
      i++; // consume '<'
      let name = '';
      while (i < n && !/[\s/>]/.test(s[i])) name += s[i++];
      const attrs = {};
      while (i < n) {
        while (i < n && /\s/.test(s[i])) i++;
        if (s[i] === '/' || s[i] === '>') break;
        let an = '';
        while (i < n && !/[\s=/>]/.test(s[i])) an += s[i++];
        while (i < n && /\s/.test(s[i])) i++;
        let av = '';
        if (s[i] === '=') {
          i++;
          while (i < n && /\s/.test(s[i])) i++;
          const qt = s[i];
          if (qt === '"' || qt === "'") { i++; const e = s.indexOf(qt, i); av = s.slice(i, e < 0 ? n : e); i = e < 0 ? n : e + 1; }
        }
        if (an) attrs[an] = av;
      }
      if (s[i] === '/') { i += 2; return finish(name, attrs, []); }
      i++; // consume '>'
      const children = [];
      let text = '';
      while (i < n) {
        if (s.startsWith('</', i)) { const e = s.indexOf('>', i); i = e < 0 ? n : e + 1; break; }
        if (s.startsWith('<![CDATA[', i)) { const e = s.indexOf(']]>', i); text += s.slice(i + 9, e < 0 ? n : e); i = e < 0 ? n : e + 3; continue; }
        if (s[i] === '<') { if (text.trim()) children.push({ '#text': text.trim() }); text = ''; children.push(parseElement()); continue; }
        text += s[i++];
      }
      if (text.trim()) children.push({ '#text': text.trim() });
      return finish(name, attrs, children);
    }
    try {
      skipMisc();
      if (s[i] !== '<') return { valid: false, reason: 'no root element found' };
      return { valid: true, json: parseElement() };
    } catch (e) { return { valid: false, reason: 'XML parse failed: ' + (e.message || e) }; }
  },
};

const UTILS_APIS = [
  { key: 'textDiff', path: '/utils/text-diff', params: [{ n: 'a', req: true, d: 'First text' }, { n: 'b', req: true, d: 'Second text' }], op: 'utilsTextDiff', summary: 'Line-based diff of two texts with added/removed counts and hunks' },
  { key: 'qr', path: '/utils/qr', params: [{ n: 'data', req: true, d: 'Text or URL to encode' }, { n: 'size', req: false, d: 'Image size in px (default 200, max 1000)' }], op: 'utilsQr', summary: 'Builds a QR-code image URL for the given text (free provider, properly encoded)' },
  { key: 'timezone', path: '/utils/timezone', params: [{ n: 'at', req: true, d: 'Datetime (ISO 8601) or unix timestamp' }, { n: 'from', req: false, d: 'Source IANA timezone (default UTC)' }, { n: 'to', req: true, d: 'Target IANA timezone' }], op: 'utilsTimezone', summary: 'Converts a datetime between IANA timezones' },
  { key: 'md2html', path: '/utils/md2html', params: [{ n: 'md', req: true, d: 'Markdown text' }], op: 'utilsMd2Html', summary: 'Converts Markdown text to HTML' },
  { key: 'html2md', path: '/utils/html2md', params: [{ n: 'html', req: true, d: 'HTML text' }], op: 'utilsHtml2Md', summary: 'Converts HTML to Markdown-ish plain text' },
  { key: 'csv2json', path: '/utils/csv2json', params: [{ n: 'csv', req: true, d: 'CSV text (first row = headers)' }], op: 'utilsCsv2Json', summary: 'Converts CSV text to a JSON array of objects - for agents that need tabular data as structured JSON' },
  { key: 'json2csv', path: '/utils/json2csv', params: [{ n: 'json', req: true, d: 'JSON array of objects' }], op: 'utilsJson2Csv', summary: 'Converts a JSON array of objects to CSV text' },
  { key: 'passwordGenerator', path: '/utils/password-generator', params: [{ n: 'length', req: false, d: 'Password length 8-128 (default 16)' }, { n: 'symbols', req: false, d: 'Include symbols: true/false (default false)' }], op: 'utilsPasswordGenerator', summary: 'Generates a cryptographically random password' },
  { key: 'jwtDecode', path: '/utils/jwt-decode', params: [{ n: 'token', req: true, d: 'JWT to decode' }], op: 'utilsJwtDecode', summary: 'Decodes a JWT header and payload (signature not verified)' },
  { key: 'jsonValidate', path: '/utils/json-validate', params: [{ n: 'json', req: true, d: 'JSON document to validate' }, { n: 'schema', req: false, d: 'Optional JSON Schema (subset: type, required, properties, items, enum, min/max, length, pattern)' }], op: 'utilsJsonValidate', summary: 'Validates JSON syntax and optionally checks it against a JSON Schema subset' },
  { key: 'cronExplain', path: '/utils/cron-explain', params: [{ n: 'cron', req: true, d: '5-field cron expression' }], op: 'utilsCronExplain', summary: 'Explains a 5-field cron expression field by field in plain language' },
  { key: 'xml2json', path: '/utils/xml2json', params: [{ n: 'xml', req: true, d: 'XML document to convert' }], op: 'utilsXml2Json', summary: 'Converts an XML document to JSON (dependency-free parser)' },
];

function buildUtilsMw() {
  const mw = {};
  for (const u of UTILS_APIS) {
    mw[`GET ${u.path}`] = {
      accepts: acceptsFor(UTILS_PRICE),
      description: `Returns a JSON object: ${u.summary.charAt(0).toLowerCase() + u.summary.slice(1)}`,
      extensions: bazaarExt(u.params.map(p => ({ n: p.n, req: p.req, d: p.d }))),
    };
  }
  return mw;
}
function registerUtilsRoutes(app) {
  for (const u of UTILS_APIS) {
    app.get(u.path, async (req, res) => {
      for (const p of u.params) {
        if (p.req && !(req.query[p.n] || '').toString().trim())
          return res.status(400).json({ error: `missing ?${p.n}= parameter` });
      }
      try {
        console.log(`PAID ${u.path} ${new Date().toISOString()}`); // buyer analytics: which endpoint sold
        res.json(await UTILS_FNS[u.key](req.query));
      } catch (e) {
        res.status(502).json({ error: `${u.path} failed: ` + String(e.message || e) });
      }
    });
  }
}
function buildUtilsOapiPaths() {
  const paths = {};
  for (const u of UTILS_APIS) {
    paths[u.path] = {
      get: {
        operationId: u.op,
        summary: u.summary,
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: u.params.map(p => ({ name: p.n, in: 'query', required: p.req, description: p.d, schema: { type: 'string' } })),
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    };
  }
  return paths;
}
function buildUtilsX402eps(ep) {
  return UTILS_APIS.map(u => ep(u.path, u.summary, UTILS_PRICE));
}

const app = express();
app.set('trust proxy', 1); // Render reverse proxy: keeps resource URLs https:// for CDP Bazaar
app.disable('x-powered-by'); // don't advertise the framework to scanners
// ---- Security headers (added Nov 18, 2026) ----
// Pure JSON API (no HTML is served), so a deny-all content policy is safe.
// Registered before the shield so 402/429/error responses carry them too.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  next();
});
// ---- Swarm shield (added Nov 3, 2026) ----
// Defensive throttling for unpaid probe traffic. Design rules:
//  - Requests carrying payment credentials (x402 PAYMENT-SIGNATURE /
//    X-PAYMENT headers, or an MPP Authorization: Payment credential) and
//    RapidAPI gateway requests are NEVER throttled - paying traffic has a
//    fast lane, and the paywall itself still verifies every credential.
//  - Unpaid requests to paid routes get a per-source budget (240 per
//    10 minutes, 40 per single route) - enough for one full-catalog
//    verification sweep (182 routes) plus retries, far below swarm rates.
//  - The free catalog files (OpenAPI, llms.txt, x402 discovery) get a
//    smaller per-source budget (30 per 10 minutes) so catalog hammering
//    slows down without breaking directory refreshes.
//  - Over-budget sources get HTTP 429 with Retry-After and an escalating
//    cooldown (1 min, then 5 min, then 15 min). State is in-memory only:
//    a redeploy resets it, same as the /__stats counters.
const SHIELD_WINDOW_MS = 10 * 60 * 1000;
const SHIELD_MAX_UNPAID_PER_SOURCE = 240;
const SHIELD_MAX_UNPAID_PER_ROUTE = 40;
const SHIELD_MAX_CATALOG_PER_SOURCE = 30;
const SHIELD_CATALOG_PATHS = new Set(['/openapi.json', '/llms.txt', '/.well-known/x402.json']);
const SHIELD_STATS = { throttled: 0, catalogThrottled: 0, paidLanePassed: 0 };
const shieldSources = new Map();
function shieldSourceFor(key, now) {
  let s = shieldSources.get(key);
  if (!s) { s = { hits: [], routes: new Map(), catalogHits: [], violations: [], blockedUntil: 0, lastSeen: now }; shieldSources.set(key, s); }
  s.lastSeen = now;
  return s;
}
function shieldPrune(s, now) {
  const cut = now - SHIELD_WINDOW_MS;
  s.hits = s.hits.filter(t => t > cut);
  s.catalogHits = s.catalogHits.filter(t => t > cut);
  s.violations = s.violations.filter(t => t > now - 3600000);
  for (const [k, arr] of s.routes) {
    const f = arr.filter(t => t > cut);
    if (f.length) s.routes.set(k, f); else s.routes.delete(k);
  }
}
function shieldCooldownMs(violations) { return violations <= 1 ? 60000 : violations === 2 ? 300000 : 900000; }
function shieldBlock(res, retryAfterSec, kind) {
  SHIELD_STATS.throttled++;
  if (kind === 'catalog') SHIELD_STATS.catalogThrottled++;
  const ra = Math.max(1, Math.ceil(retryAfterSec));
  res.setHeader('Retry-After', String(ra));
  return res.status(429).json({ error: 'rate limited: unpaid probe budget exhausted', retry_after_seconds: ra, note: 'Requests carrying a valid x402 or MPP payment are not throttled.' });
}
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const path = req.path;
  if (path === '/__stats' || path === '/.well-known/x402list.txt' || path === '/.well-known/agent.json') return next();
  const rapidSecret = req.headers['x-rapidapi-proxy-secret'];
  if (rapidSecret && RAPIDAPI_SECRETS.has(rapidSecret)) return next();
  // x402-list directory monitor exemption (Nov 11, 2026): their reviewer asked
  // that the x402-list-monitor user agent not trip the probe budget while it
  // verifies listed routes. Exempt requests still only receive a 402 quote —
  // no data is ever served without payment.
  if (String(req.headers['user-agent'] || '').includes('x402-list-monitor')) return next();
  const hasPayment = !!(req.headers['payment-signature'] || req.headers['x-payment'] || req.headers['payment-authorization'] || String(req.headers['authorization'] || '').startsWith('Payment '));
  if (hasPayment) { SHIELD_STATS.paidLanePassed++; return next(); }
  const isCatalog = SHIELD_CATALOG_PATHS.has(path);
  const isPaidRoute = !isCatalog && Object.prototype.hasOwnProperty.call(MPP_PRICE, path);
  if (!isCatalog && !isPaidRoute) return next();
  const now = Date.now();
  const s = shieldSourceFor(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown', now);
  shieldPrune(s, now);
  if (s.blockedUntil > now) return shieldBlock(res, (s.blockedUntil - now) / 1000, isCatalog ? 'catalog' : 'probe');
  if (isCatalog) {
    if (s.catalogHits.length >= SHIELD_MAX_CATALOG_PER_SOURCE) {
      s.violations.push(now);
      s.blockedUntil = now + shieldCooldownMs(s.violations.length);
      return shieldBlock(res, (s.blockedUntil - now) / 1000, 'catalog');
    }
    s.catalogHits.push(now);
    return next();
  }
  const routeHits = s.routes.get(path) || [];
  if (s.hits.length >= SHIELD_MAX_UNPAID_PER_SOURCE || routeHits.length >= SHIELD_MAX_UNPAID_PER_ROUTE) {
    s.violations.push(now);
    s.blockedUntil = now + shieldCooldownMs(s.violations.length);
    return shieldBlock(res, (s.blockedUntil - now) / 1000, 'probe');
  }
  s.hits.push(now);
  routeHits.push(now);
  s.routes.set(path, routeHits);
  return next();
});
const shieldCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, s] of shieldSources) {
    shieldPrune(s, now);
    if (!s.hits.length && !s.catalogHits.length && s.blockedUntil <= now) shieldSources.delete(k);
  }
  if (shieldSources.size > 10000) {
    for (const k of [...shieldSources.keys()].slice(0, shieldSources.size - 10000)) shieldSources.delete(k);
  }
}, 60000);
if (shieldCleanup.unref) shieldCleanup.unref();


// x402-list.com ownership proof for the Oct 22, 2026 listing update
// (request 45bef350-938e-435e-a023-6524d74aa36d; token expires Oct 25, 2026).
// Must sit before the paywall so the directory's verifier can read it unpaid.
// Safe to remove once the update is verified.
// Machine-readable service map for LLM crawlers and MCP routers
// (llmstxt.org convention): every endpoint, what it does, what it costs.
const LLMS_TXT = "# Spread Paywall API\n\n> Pay-per-call API for AI agents: 191 endpoints for live crypto market data, SOL CEX/DEX spread and arbitrage data, Base chain reads, a 59-endpoint verification suite (IBAN, VIN, ISBN, email, crypto addresses, smart-contract lint and more), AI inference, token audits, web scraping, search, and micro-utilities. No accounts, no API keys \u2014 payment is the auth.\n\nPayment: x402 protocol (HTTP 402). USDC on Base (eip155:8453) and Solana (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp). Prices from $0.001 to $0.05 per call, shown per endpoint below.\nBase URL: https://workspace-x402-paywall.onrender.com\nOpenAPI spec: https://workspace-x402-paywall.onrender.com/openapi.json\n\nHow to call: send a request to an endpoint (GET, or POST for /ai/chat/completions). If unpaid, the server returns HTTP 402 with payment terms in the PAYMENT-REQUIRED header (and mirrored in the response body). Pay with any x402 client and retry the same request.\n\nMPP: this API also accepts the Machine Payments Protocol (HTTP 402 with a WWW-Authenticate: Payment challenge; retry with an Authorization: Payment credential). Tempo rail: pathUSD on Tempo (chainId 4217). Stripe rail: cards and Link via Shared Payment Tokens, on routes priced at $0.50 or more.\n\n## AI\n- GET /ai/ask \u2014 $0.005 \u2014 Ask an LLM anything: sends a text prompt and returns the generated answer as text - general-purpose inference (reasoning, drafting, summarization, Q&A) for agents without their own model key\n- GET /ai/image \u2014 $0.01 \u2014 Generates a 1024x1024 image from a text description and returns a ready-to-use image URL - illustrations, thumbnails and visual assets on demand\n- GET /ai/models \u2014 $0.001 \u2014 Returns a JSON array of the AI models this API can serve (live from the upstream provider), each with name, description and capabilities\n\n- POST /ai/chat/completions \u2014 $0.002 \u2014 Chat completions in the standard OpenAI format: POST a messages array (or a single prompt string) and get a chat.completion response - the inference call agent frameworks already speak, for agents without their own model key\n- GET /ai/chat \u2014 $0.002 \u2014 Chat completion in the standard OpenAI response format over GET: pass a prompt and get a chat.completion JSON object - LLM inference for agents without their own model key\n\n## AI Data\n- GET /scrape \u2014 $0.01 \u2014 Fetches any public URL and returns the page content as clean Markdown text - for agents that need to read articles, docs and web pages without browser tooling\n- GET /web/read \u2014 $0.002 \u2014 Fetches any public URL and returns the page content as clean Markdown text - the web-read call agents make after /search/web, same reader as /scrape at the market $0.002 price\n- GET /scrape/pdf \u2014 $0.01 \u2014 Fetches a PDF from a URL and returns the extracted text as a string in a JSON object, capped at 50,000 characters\n\n## Chain Data\n- GET /chain/balance \u2014 $0.003 \u2014 Returns a JSON object with the native ETH balance of a Base address\n- GET /chain/block-number \u2014 $0.001 \u2014 Returns a JSON object with the current Base block number\n- GET /chain/erc20-balance \u2014 $0.003 \u2014 Returns a JSON object with the ERC-20 token balance of a Base address\n- GET /chain/slot \u2014 $0.001 \u2014 Returns a JSON object with the current Solana slot\n- GET /chain/sol-balance \u2014 $0.003 \u2014 Returns a JSON object with the native SOL balance of a Solana wallet\n- GET /chain/spl-balance \u2014 $0.003 \u2014 Returns a JSON object with SPL token balances for a Solana wallet and mint\n\n## Crypto\n- GET /btc/fees \u2014 $0.005 \u2014 Returns a JSON object with current Bitcoin network fee estimates in satoshis per vByte\n- GET /crypto/ohlcv \u2014 $0.005 \u2014 Returns the latest OHLCV candles (open, high, low, close, volume) for a crypto coin such as btc-bitcoin - price history for charting, backtests and momentum checks without a market-data subscription\n- GET /crypto/prices \u2014 $0.005 \u2014 Returns a JSON array of top cryptocurrencies by market cap with USD prices\n- GET /solana/audit \u2014 $0.05 \u2014 Audits a Solana token for rug-pull risk: RugCheck risk score, risk level and the specific risk findings - for agents screening tokens before trading\n- GET /token/verdict \u2014 $0.02 \u2014 Token verdict for any Base or Solana token: grade (APEX/SOLID/MID/RISKY/DUMP) with a 0-100 score, a one-line verdict, a plain-language roast, risk flags and live market metrics (price, liquidity, 24h volume, buy/sell pressure, pool age, market cap), plus a shareable verdict card image - the screening call trading agents make before sizing a position. Entertainment, not financial advice\n- GET /wallet/portfolio \u2014 $0.05 \u2014 Returns a JSON object with native SOL balance and an array of SPL token balances for a Solana wallet\n- GET /whale-watch \u2014 $0.05 \u2014 Returns the most recent swaps of any Solana wallet - timestamp, transaction signature, a plain-language description of each swap and the network fee - for copy-trading screens, whale tracking and wallet forensics\n\n## Data\n- GET /spread \u2014 $0.005 \u2014 Live SOL prices from the top 5 centralized exchanges and top 5 Solana DEXs with the widest bid-ask spread, in gross and estimated net basis points - for arbitrage screening, price discovery and execution checks\n- GET /spread/base \u2014 $0.005 \u2014 Returns a JSON object with live cross-DEX spreads on Base for a token (default WETH), plus the widest spread detected\n\n## DeFi\n- GET /defi/tvl \u2014 $0.005 \u2014 Returns a JSON array of total value locked figures across 468 blockchain chains\n- GET /defi/yields \u2014 $0.005 \u2014 Returns a JSON array of top DeFi yield pools sorted by APY percentage\n\n## Dev\n- GET /dev/crates \u2014 $0.005 \u2014 Returns a JSON object with metadata, version, and download count for a Rust crate name\n- GET /dev/dns \u2014 $0.005 \u2014 Returns a JSON object with DNS records for a domain name string via Google DNS-over-HTTPS\n- GET /dev/stackoverflow \u2014 $0.005 \u2014 Returns a JSON array of Stack Overflow questions matching the query with titles and scores\n\n## FX\n- GET /fx/convert \u2014 $0.005 \u2014 Converts an amount between any two ISO currency codes at the current rate and returns the rate used plus the converted result - one-call currency math for commerce and travel agents\n- GET /fx/rates \u2014 $0.005 \u2014 Returns current European Central Bank reference FX rates for a base currency (default USD), optionally filtered to specific symbols - currency tables for pricing, accounting and travel agents\n\n## Finance\n- GET /finance/tickers \u2014 $0.005 \u2014 Returns a JSON array of all US public company ticker symbols with CIK numbers\n\n## Food\n- GET /food/search \u2014 $0.005 \u2014 Searches the Open Food Facts product database by name and returns matching packaged foods with brand and Nutri-Score grade - product lookup for grocery, nutrition and shopping agents\n\n## Fun\n- GET /fun/anime \u2014 $0.005 \u2014 Returns a JSON array of anime titles matching the query with scores and episode counts\n- GET /fun/lyrics \u2014 $0.005 \u2014 Returns a JSON object with song lyrics text for an artist and title string\n- GET /fun/tv \u2014 $0.005 \u2014 Returns a JSON array of TV shows matching the query with names, ratings, and premiere dates\n- GET /fun/advice \u2014 $0.005 \u2014 Returns a JSON object with a random piece of advice\n- GET /fun/chuck \u2014 $0.005 \u2014 Returns a random Chuck Norris joke as a JSON object\n- GET /fun/dog \u2014 $0.005 \u2014 Returns a JSON object with a random dog photo URL and its breed\n- GET /fun/fact \u2014 $0.005 \u2014 Returns a JSON object with a random interesting fact and its source\n- GET /fun/joke \u2014 $0.005 \u2014 Returns a random joke (safe-mode) as a JSON object with the joke text or a setup/delivery pair\n- GET /fun/pokemon \u2014 $0.005 \u2014 Returns a JSON object with Pokedex data for a Pokemon by name (or a random one): types, abilities, base stats and sprite URL\n- GET /fun/trivia \u2014 $0.005 \u2014 Returns a JSON array of trivia questions with category, difficulty, the correct answer and all answer options\n- GET /fun/xkcd \u2014 $0.005 \u2014 Returns a JSON object with an xkcd comic (latest by default, or by number): title, image URL and alt text\n\n## Geo\n- GET /geo/elevation \u2014 $0.005 \u2014 Returns the ground elevation in meters for any latitude/longitude point - terrain context for mapping, routing, hiking and site-planning agents\n- GET /geo/ip \u2014 $0.005 \u2014 Returns a JSON object with city, country, latitude, and longitude for an IPv4 or IPv6 address string\n- GET /geo/sun \u2014 $0.005 \u2014 Returns a JSON object with sunrise and sunset times as ISO 8601 strings for given coordinates\n- GET /geo/zip \u2014 $0.005 \u2014 Resolves a postal code plus country to its place(s): name, state and latitude/longitude for each - address normalization and location lookup for logistics and commerce agents\n\n## Government\n- GET /gov/datasets \u2014 $0.005 \u2014 Returns a JSON array of US government datasets matching the query string\n- GET /gov/fbi \u2014 $0.005 \u2014 Returns a JSON array of FBI wanted persons with names, charges, and descriptions\n- GET /gov/federal-register \u2014 $0.005 \u2014 Returns a JSON array of recent US federal register documents with titles and dates\n\n## Health\n- GET /health/gene \u2014 $0.005 \u2014 Returns a JSON object with gene annotations and identifiers for a gene symbol string\n- GET /health/trials \u2014 $0.005 \u2014 Returns a JSON array of clinical trials matching the query with phase, status, and conditions\n\n## Jobs\n- GET /jobs/remote \u2014 $0.005 \u2014 Returns a JSON array of remote job listings with titles, companies, and locations\n\n## Markets\n- GET /markets/polymarket \u2014 $0.005 \u2014 Returns a JSON array of live Polymarket prediction market events with odds and volume\n- GET /markets/kalshi \u2014 $0.005 \u2014 Returns a JSON array of live Kalshi prediction market events with prices in dollars (implied probability), volume and close times\n- GET /market/brief \u2014 $0.02 \u2014 One-call market brief: BTC/ETH/SOL spot prices with 24h change, the Crypto Fear and Greed index, top trending prediction markets by 24h volume, and the widest verified Kalshi-vs-Polymarket cross-venue gap\n- GET /markets/expiring-soon \u2014 $0.015 \u2014 Returns prediction markets on Polymarket and Kalshi closing inside a time window (default 48 hours), soonest first, with live Yes prices, volume, hours to close, and a near_boundary flag for contracts priced at or above 0.95 or at or below 0.05\n- GET /brief/topic \u2014 $0.05 \u2014 One-call topic brief: prediction-market prices for the topic on Polymarket and Kalshi, the SEC EDGAR company record when the topic is a listed company, a spot price when the topic is a major crypto asset, and a short encyclopedia context - query with ?q=\n- GET /brief/full \u2014 $0.05 \u2014 Full market bundle: the topic brief, the market brief, the live SOL CEX/DEX spread snapshot, and prediction markets expiring in the next 48 hours, in one call - query with ?q=\n- GET /brief/pack \u2014 $0.025 \u2014 Mid-tier market pack: the topic brief, prediction markets expiring in the next 48 hours, and the live SOL CEX/DEX spread snapshot, in one call - query with ?q=\n- GET /portfolio/generate \u2014 $0.05 \u2014 Efficient portfolio generator for agents: a BTC/ETH/SOL + USDC allocation for a risk level (conservative, balanced or aggressive), weighted by inverse volatility inside a risk template from 7 days of live Coinbase hourly candles - returns weights, dollar amounts, spot prices and realized volatility\n- GET /trade/analyze \u2014 $0.025 \u2014 Mechanical trade analysis for trading bots: 24h range position, trend, mean-reversion (Ornstein-Uhlenbeck) half-life, 4h momentum, support/resistance and a rule-based verdict for any symbol with a Coinbase USD pair - query with ?symbol=\n- GET /portfolio/analyze \u2014 $0.05 \u2014 Portfolio analyzer for agents: grades an existing portfolio given as SYMBOL:AMOUNT holdings - live values and weights (Coinbase for crypto, Yahoo/Nasdaq for US stocks), stable/crypto/stock split, largest position, per-asset 30d volatility, portfolio volatility estimate and concentration flags - query with ?holdings=\n\n## Meme Data\n- GET /meme/new \u2014 $0.005 \u2014 Returns a JSON array of newly launched meme tokens on the specified chain or all chains\n- GET /meme/token \u2014 $0.005 \u2014 Returns a JSON object with price, volume, and liquidity data for a token contract address\n- GET /meme/trending \u2014 $0.005 \u2014 Returns a JSON array of trending meme coin liquidity pools on the specified chain\n\n\n\n## Politics\n- GET /politics/headlines \u2014 $0.005 \u2014 Returns a JSON array of today's top global news stories (Wikipedia In the News) with article topics for each story\n- GET /politics/kalshi \u2014 $0.005 \u2014 Returns a JSON array of Kalshi politics market events with prices in dollars (implied probability) and volume\n- GET /politics/markets \u2014 $0.005 \u2014 Returns a JSON array of live Polymarket politics events (US and global) with odds and volume\n- GET /politics/polymarket \u2014 $0.005 \u2014 Returns a JSON array of live Polymarket politics events (US and global) with odds and volume - mirrors /politics/kalshi\n## Pump.fun\n- GET /pump/chains \u2014 $0.005 \u2014 Returns a JSON array of 100+ supported blockchain chain identifiers for meme token endpoints\n- GET /pump/migrating \u2014 $0.005 \u2014 Returns a JSON array of pump.fun tokens approaching Raydium migration threshold, sorted by migration progress percentage\n- GET /pump/new \u2014 $0.005 \u2014 Returns a JSON array of newly launched meme tokens with price and market cap data\n- GET /pump/trending \u2014 $0.005 \u2014 Returns a JSON array of trending meme coin liquidity pools on the specified chain\n\n## Reference\n- GET /ref/books \u2014 $0.005 \u2014 Returns a JSON array of books matching the query with titles, authors, and publish years\n- GET /ref/countries \u2014 $0.005 \u2014 Returns country profiles from the World Bank: name, capital, region, income level and coordinates for one country by ISO code or every country\n- GET /ref/define \u2014 $0.005 \u2014 Returns a JSON array of dictionary definitions for an English word string\n- GET /ref/holidays \u2014 $0.005 \u2014 Returns the public holidays for a country and year with date plus English and local names - business-day, scheduling and payroll logic without maintaining holiday tables\n\n## Science\n- GET /science/papers \u2014 $0.005 \u2014 Returns a JSON array of scholarly papers matching the query with titles, authors, and DOIs\n- GET /science/quakes \u2014 $0.005 \u2014 Returns a JSON array of recent earthquakes with magnitude, location, and timestamp from USGS\n\n## Search\n- GET /lookup/pypi \u2014 $0.005 \u2014 Looks up a PyPI package by exact name and returns its current version and summary - dependency checks for Python coding agents\n- GET /search/arxiv \u2014 $0.005 \u2014 Searches arXiv by keyword and returns matching papers with title, arXiv ID, publication date and abstract - literature lookup for research agents\n- GET /search/fda \u2014 $0.005 \u2014 Searches FDA drug labels (openFDA) by drug name or keyword and returns matches with brand name, generic name and manufacturer - drug-label lookup for health research agents\n- GET /search/geo \u2014 $0.005 \u2014 Geocodes an address or place name via OpenStreetMap and returns up to 5 matches with formatted address and latitude/longitude - turn free-text locations into coordinates\n- GET /search/github \u2014 $0.005 \u2014 Searches GitHub repositories, code, users or issues by keyword and returns matches with URL, description, stars and last-updated date, plus the total match count - code discovery for developer agents\n- GET /search/web \u2014 $0.002 \u2014 General web search: returns result titles, URLs and descriptions for any query - the discovery call agents make before reading pages with /scrape\n- GET /search/hn \u2014 $0.005 \u2014 Searches Hacker News by keyword and returns matching stories with URL, points and comment count - tech-trend and community-signal research\n- GET /search/npm \u2014 $0.005 \u2014 Searches the npm registry by keyword and returns matching packages with name, version and description - dependency and library research for coding agents\n- GET /search/sec \u2014 $0.005 \u2014 Searches SEC EDGAR full-text by keyword and returns matching filings with form type, filing date and accession number - filing discovery for finance and compliance agents\n- GET /search/wikipedia \u2014 $0.005 \u2014 Searches Wikipedia by keyword and returns matching article titles with text snippets - quick encyclopedia context for research and RAG agents\n\n## Social\n- GET /social/bluesky \u2014 $0.005 \u2014 Returns a JSON array of Bluesky social users matching the query with handles and bios\n\n## Solana\n- GET /solana/top100 \u2014 $0.005 \u2014 Returns a JSON array of the top 100 Solana tokens by market cap with prices in USD and SOL\n\n## Space\n- GET /space/iss \u2014 $0.005 \u2014 Returns a JSON object with the current latitude and longitude of the International Space Station\n- GET /space/spacex \u2014 $0.005 \u2014 Returns a JSON object with details of the most recent SpaceX launch\n\n## Sports\n- GET /sports/football \u2014 $0.005 \u2014 Returns a JSON array of German Bundesliga football matches with scores and dates\n- GET /sports/nhl \u2014 $0.005 \u2014 Returns a JSON array of NHL team standings with wins, losses, and points\n- GET /sports/kalshi \u2014 $0.005 \u2014 Returns a JSON array of Kalshi game-winner markets for a league (NHL, NBA, NFL, MLB, FIFA World Cup) with live bid/ask/last prices in dollars = implied win probability\n- GET /sports/polymarket \u2014 $0.005 \u2014 Returns a JSON array of Polymarket sports markets for a league (NHL, NBA, NFL, MLB, EPL, soccer) with odds - mirrors /sports/kalshi\n- GET /sports/scores \u2014 $0.005 \u2014 Returns a JSON array of games for a league (NHL, NBA, NFL, MLB, FIFA World Cup, EPL, FIFA qualifiers) with live scores, status/clock and betting odds (spread, over/under) when available\n\n## Stocks\n- GET /stocks/list \u2014 $0.005 \u2014 Returns a JSON array of tokenized stocks with live prices\n- GET /stocks/price \u2014 $0.005 \u2014 Live quote for a tokenized stock (xStocks such as AAPLx, NVDAx, TSLAx): USD price, 24h change, 24h volume and liquidity from the most active DEX pair, with the chain and DEX named - tokenized-equity pricing without a brokerage feed\n\n## Utilities\n- GET /ping \u2014 $0.001 \u2014 Health check endpoint for x402 payment flow testing: returns a JSON object with service status and the current server timestamp\n- GET /utils/base64 \u2014 $0.001 \u2014 Encodes text to base64 or decodes base64 back to text and returns the result string - payload encoding/decoding for agents without local shell tooling\n- GET /utils/cron-explain \u2014 $0.001 \u2014 Explains a 5-field cron expression field by field in plain language\n- GET /utils/csv2json \u2014 $0.001 \u2014 Converts CSV to a JSON array of objects\n- GET /utils/hash \u2014 $0.001 \u2014 Computes a cryptographic hash (sha256, sha512, sha1 or md5) of input text and returns the hex digest - checksums and content fingerprinting for agents without local tooling\n- GET /utils/html2md \u2014 $0.001 \u2014 Converts HTML to Markdown-ish plain text\n- GET /utils/ip \u2014 $0.001 \u2014 Returns the public IP address of the caller as seen by the server - egress-IP checks for agents running behind proxies or VPNs\n- GET /utils/json-validate \u2014 $0.001 \u2014 Validates JSON syntax and optionally checks it against a JSON Schema subset\n- GET /utils/json2csv \u2014 $0.001 \u2014 Converts a JSON array of objects to CSV\n- GET /utils/jwt-decode \u2014 $0.001 \u2014 Decodes a JWT header and payload (signature not verified)\n- GET /utils/md2html \u2014 $0.001 \u2014 Converts Markdown to HTML\n- GET /utils/password-generator \u2014 $0.001 \u2014 Generates a cryptographically random password\n- GET /utils/qr \u2014 $0.001 \u2014 Builds a QR-code image URL for the given text (free provider, properly encoded)\n- GET /utils/text-diff \u2014 $0.001 \u2014 Line-based diff of two texts with added/removed counts and hunks\n- GET /utils/time \u2014 $0.001 \u2014 Returns the current server time as a Unix timestamp (seconds and milliseconds) and an ISO 8601 string - a trusted external clock for scheduling, expiry checks and log correlation\n- GET /utils/timezone \u2014 $0.001 \u2014 Converts a datetime between IANA timezones\n- GET /utils/uuid \u2014 $0.001 \u2014 Generates random UUID v4 values (1-100 per call) and returns them in a JSON object with the count and the uuids array - unique IDs for records, sessions and idempotency keys\n- GET /utils/xml2json \u2014 $0.001 \u2014 Converts an XML document to JSON (dependency-free parser)\n\n## Verification\n- GET /verify/address/btc \u2014 $0.001 \u2014 Validates Bitcoin P2PKH/P2SH/bech32 addresses\n- GET /verify/address/evm \u2014 $0.001 \u2014 Validates an EVM address and its EIP-55 checksum\n- GET /verify/address/polkadot \u2014 $0.001 \u2014 Validates a Polkadot/Substrate ss58 address checksum\n- GET /verify/address/solana \u2014 $0.001 \u2014 Validates a Solana address (base58, 32 bytes)\n- GET /verify/asn \u2014 $0.001 \u2014 Validates an Autonomous System Number and reports scope\n- GET /verify/base64 \u2014 $0.001 \u2014 Strictly validates base64/base64url encoding structure\n- GET /verify/card \u2014 $0.005 \u2014 Validates a card number Luhn checksum and detects the brand (format check only)\n- GET /verify/container \u2014 $0.005 \u2014 Validates an ISO 6346 shipping container code check digit\n- GET /verify/contract \u2014 $0.001 \u2014 Surface-level smart-contract linter: flags dangerous Solidity/Rust patterns (selfdestruct, delegatecall, tx.origin, unsafe blocks, missing signer checks)\n- GET /verify/cron \u2014 $0.001 \u2014 Validates a cron expression and computes the next run time\n- GET /verify/cusip \u2014 $0.005 \u2014 Validates a CUSIP securities identifier checksum\n- GET /verify/dea \u2014 $0.005 \u2014 Validates a DEA number format and checksum, returns a JSON object with validation result\n- GET /verify/dns \u2014 $0.001 \u2014 Returns DNS records (A/NS/MX/TXT) for a domain via DNS-over-HTTPS\n- GET /verify/domain \u2014 $0.005 \u2014 Returns RDAP registration status, age, expiry, and registrar for a domain\n- GET /verify/e164 \u2014 $0.001 \u2014 Validates E.164 international phone number formatting\n- GET /verify/ean \u2014 $0.005 \u2014 Validates EAN-13/EAN-8 barcode checksums\n- GET /verify/ein \u2014 $0.005 \u2014 Validates a US EIN format and IRS prefix\n- GET /verify/email \u2014 $0.01 \u2014 Validates email syntax and live MX records via DNS-over-HTTPS\n- GET /verify/email-disposable \u2014 $0.001 \u2014 Checks whether an email domain is a known disposable/throwaway provider\n- GET /verify/ens \u2014 $0.001 \u2014 Validates an ENS name against EIP-137 normalization rules\n- GET /verify/fedex \u2014 $0.005 \u2014 Validates FedEx tracking number structure (12/15/20/22 digits; checksum not published by FedEx)\n- GET /verify/hash/md5 \u2014 $0.001 \u2014 Validates a 32-char MD5 hex digest format\n- GET /verify/hash/sha256 \u2014 $0.001 \u2014 Validates a 64-char SHA-256 hex digest format\n- GET /verify/iban \u2014 $0.005 \u2014 Validates an IBAN checksum (ISO 13616 mod-97) and parses country/bank codes\n- GET /verify/imei \u2014 $0.005 \u2014 Validates a device IMEI Luhn checksum\n- GET /verify/ipv4 \u2014 $0.001 \u2014 Validates IPv4 format and classifies the address range\n- GET /verify/ipv6 \u2014 $0.001 \u2014 Validates IPv6 format and classifies the address range\n- GET /verify/isbn \u2014 $0.005 \u2014 Validates ISBN-10/ISBN-13 checksums\n- GET /verify/isin \u2014 $0.005 \u2014 Validates an ISIN securities identifier checksum\n- GET /verify/issn \u2014 $0.001 \u2014 Validates an ISSN check digit (ISO 3297)\n- GET /verify/json \u2014 $0.001 \u2014 Strictly validates JSON and pinpoints syntax errors\n- GET /verify/jwt \u2014 $0.001 \u2014 Structurally decodes a JWT header/payload and checks expiry (no signature verify)\n- GET /verify/lei \u2014 $0.005 \u2014 Validates a Legal Entity Identifier (ISO 17442 mod-97)\n- GET /verify/lightning \u2014 $0.001 \u2014 Validates a BOLT11 Lightning invoice: bech32 checksum, network, amount, timestamp and tagged fields\n- GET /verify/mac \u2014 $0.001 \u2014 Validates a MAC address and parses OUI/multicast bits\n- GET /verify/meid \u2014 $0.005 \u2014 Validates a device MEID hex format and check digit\n- GET /verify/nino \u2014 $0.005 \u2014 Validates a UK National Insurance number format and prefix rules\n- GET /verify/npi \u2014 $0.01 \u2014 Validates a 10-digit NPI number checksum and returns a JSON object with validation result plus CMS NPPES registry enrichment data\n- GET /verify/orcid \u2014 $0.001 \u2014 Validates an ORCID iD checksum (ISO 7064 MOD 11-2)\n- GET /verify/passport/mrz \u2014 $0.005 \u2014 Validates passport MRZ check digits (ICAO 9303, 2x44 chars)\n- GET /verify/password-strength \u2014 $0.001 \u2014 Scores password strength 0-4 with crack-time estimate and feedback (password never echoed back)\n- GET /verify/pwned \u2014 $0.01 \u2014 Checks a password against breach data via HIBP k-anonymity (never sent in full)\n- GET /verify/routing \u2014 $0.005 \u2014 Validates a US bank routing number (ABA) checksum\n- GET /verify/sedol \u2014 $0.005 \u2014 Validates a SEDOL (UK securities) checksum\n- GET /verify/semver \u2014 $0.001 \u2014 Validates Semantic Versioning 2.0.0 format\n- GET /verify/sin \u2014 $0.005 \u2014 Validates a Canadian SIN Luhn checksum\n- GET /verify/ssh-key \u2014 $0.001 \u2014 Validates an OpenSSH public key structure and reports algorithm/bit length (key is never echoed)\n- GET /verify/ssl \u2014 $0.005 \u2014 Fetches a domain TLS certificate and reports validity window and expiry\n- GET /verify/ssn \u2014 $0.005 \u2014 Validates a US SSN format against impossible SSA combinations (format only)\n- GET /verify/swift \u2014 $0.005 \u2014 Validates a SWIFT/BIC code structure and parses bank/country/branch\n- GET /verify/ulid \u2014 $0.001 \u2014 Validates ULID format and extracts its timestamp\n- GET /verify/upc \u2014 $0.005 \u2014 Validates UPC-A/UPC-E barcode checksums\n- GET /verify/upi \u2014 $0.005 \u2014 Validates a UPI ID format (India, handle@bank)\n- GET /verify/ups \u2014 $0.005 \u2014 Validates a UPS tracking number (1Z) check digit\n- GET /verify/url-malicious \u2014 $0.001 \u2014 Checks a URL/host against the URLhaus malware feed: clean, malicious, or unknown\n- GET /verify/usps \u2014 $0.005 \u2014 Validates a USPS tracking number checksum\n- GET /verify/uuid \u2014 $0.001 \u2014 Validates UUID structure and detects the version\n- GET /verify/vat \u2014 $0.005 \u2014 Validates an EU/GB VAT number format per country rules\n- GET /verify/vin \u2014 $0.005 \u2014 Validates a VIN check digit and decodes year/plant\n\n## Predict\n- GET /predict/spread \u2014 $0.005 \u2014 Returns title-matched Kalshi vs Polymarket prices on the same political questions with the cross-venue price gap in percentage points and basis points - prediction-market arbitrage screening\n- GET /predict/trending \u2014 $0.005 \u2014 Returns the trending prediction markets right now: top Polymarket events by 24h volume plus headline Kalshi election and Fed series, labeled by venue\n- GET /predict/search \u2014 $0.005 \u2014 Searches live prediction markets on both Polymarket and Kalshi by keyword and returns matching events with odds from both venues in one call\n- GET /kalshi/elections \u2014 $0.005 \u2014 Returns Kalshi US election market events: the 2028 presidential party-winner series and the House-majority series, with prices in dollars (implied probability) and volume\n- GET /polymarket/elections \u2014 $0.005 \u2014 Returns live Polymarket US election events (elections, 2026 midterms, House races) deduplicated across tags and sorted by volume\n- GET /markets/fear-greed \u2014 $0.005 \u2014 Returns the current Crypto Fear and Greed Index value (0-100), its classification and timestamp\n- GET /defi/stablecoins \u2014 $0.005 \u2014 Returns the top stablecoins by circulating supply with live price and peg type\n- GET /defi/protocols \u2014 $0.005 \u2014 Returns the top DeFi protocols by TVL with 1-day and 7-day change percentages\n- GET /edgar/company \u2014 $0.005 \u2014 Resolves a US stock ticker to its SEC EDGAR company record: CIK number, legal name and submissions URL\n- GET /solana/token-holders \u2014 $0.005 \u2014 Returns the top 20 holders of a Solana token mint with percent of supply each, plus top-10 and top-20 concentration percentages\n- GET /sports/ufc \u2014 $0.005 \u2014 Returns UFC events from the ESPN MMA scoreboard with status and the fight card (both fighters per bout, odds summary when available)\n- GET /sports/ufc-odds \u2014 $0.005 \u2014 Returns live Polymarket UFC markets with current Yes/No prices per outcome\n\n## Weather\n- GET /weather/current \u2014 $0.005 \u2014 Returns a JSON object with current weather conditions and forecast for a location\n";
app.get('/llms.txt', (req, res) => {
  res.type('text/plain; charset=utf-8').send(LLMS_TXT);
});

app.get('/.well-known/x402list.txt', (req, res) => {
  res.type('text/plain').send('x402list-verify-QhcVCuikzhb_ik2jNVIyCkWyfrjUMOBxra9rxJXp6RU\n');
});

// Open 402 Directory provider manifest. Like the x402list.txt proof above,
// this must sit before the paywall so the registry can read it unpaid;
// it is a discovery file, not a paid route (not in PAYWALL_CFG).
app.get('/.well-known/agent.json', (req, res) => {
  res.json({
    name: 'Spread Paywall API',
    description: 'Pay-per-call x402 API - 191 endpoints of live market, prediction-market and crypto data for agents. No accounts, no API keys; payment is the auth.',
    url: 'https://workspace-x402-paywall.onrender.com',
    base_url: 'https://workspace-x402-paywall.onrender.com',
    protocols: ['x402', 'mpp'],
    networks: ['base', 'solana', 'tempo'],
    links: {
      x402: 'https://workspace-x402-paywall.onrender.com/.well-known/x402.json',
      openapi: 'https://workspace-x402-paywall.onrender.com/openapi.json',
    },
  });
});

// HEAD guard (must sit before the paywall): @x402/express <=2.28.0 did not
// match HEAD against "GET /route" resources, so a HEAD request skipped payment
// while Express still ran the GET handler — unpaid upstream/API/LLM work.
// Upstream fixed this in 2.29.0 (PR #3796) and deps are now bumped, but the
// guard stays — this API has no HEAD use, so rejecting HEAD outright is
// harmless belt-and-braces. Reject HEAD outright.
app.use((req, res, next) => {
  if (req.method === 'HEAD') return res.sendStatus(405);
  next();
});

// Sample outputs on 402 responses: probers convert when they can see the
// shape of the paid data before paying. Only endpoints whose response shape
// was verified against live paid output carry a sample; values are
// placeholders, clearly flagged - live data rides the paid call.
const SAMPLE_402 = {
  '/predict/spread': { matched_pairs: [{ polymarket_event: '<event title>', polymarket_market: '<market question>', subject: '<outcome subject>', kalshi_market: '<event title> - <outcome subject>', polymarket_yes: '<0-1>', kalshi_yes: '<0-1>', gap_points: '<number>', gap_bps: '<number>' }], note: '<pairing rules note>' },
  '/market/brief': { as_of: '<ISO timestamp>', fear_greed: { value: '<0-100>', classification: '<label>' }, crypto: [{ symbol: 'BTC', price_usd: '<number>', change_24h_pct: '<number>' }], trending_predictions: [{ title: '<event title>', yes: '<0-1>', volume24hr: '<number>' }], top_cross_venue_gap: '<pair object, same shape as /predict/spread>' },
  '/kalshi/elections': { note: '<coverage note>', events: [{ title: '<event title>', sub: '<subtitle>', series: '<series ticker>', markets: [{ outcome: '<subject>', last: '<0-1>', yes_bid: '<0-1>', yes_ask: '<0-1>', volume: '<number>', close: '<ISO time>' }] }] },
  '/sports/ufc': [{ name: '<event name>', date: '<ISO date>', status: 'Scheduled', fights: [{ fighters: ['<fighter>', '<fighter>'], status: 'Scheduled', odds: null }] }],
  '/markets/expiring-soon': { window_hours: 48, count: '<number>', expiring: [{ venue: 'polymarket', event: '<event title>', market: '<market question>', subject: '<subject>', yes: '<0-1>', close_time: '<ISO time>', hours_to_close: '<number>', volume: '<number>', near_boundary: false }] },
  '/brief/full': { bundle: 'full', topic: '<query>', as_of: '<ISO timestamp>', price_usd: 0.05, standalone_total_usd: 0.09, components: { topic_brief: '<object, same shape as /brief/topic>', market_brief: '<object, same shape as /market/brief>', sol_spread: '<object, same shape as /spread>', markets_expiring_soon: '<object, same shape as /markets/expiring-soon>' }, note: '<bundle note>' },
  '/brief/pack': { pack: 'mid', topic: '<query>', as_of: '<ISO timestamp>', price_usd: 0.025, standalone_total_usd: 0.07, components: { topic_brief: '<object, same shape as /brief/topic>', markets_expiring_soon: '<object, same shape as /markets/expiring-soon>', sol_spread: '<object, same shape as /spread>' }, note: '<pack note>' },
  '/portfolio/generate': { price_usd: 0.05, risk: '<conservative|balanced|aggressive>', amount: '<number>', generated_at: '<ISO timestamp>', allocations: [{ asset: '<symbol>', weight_pct: '<number>', amount_usd: '<number>', spot_price: '<number>', vol_7d_hourly: '<number>' }], method: '<method string>', notes: ['<note>'] },
  '/trade/analyze': { price_usd: 0.025, symbol: '<ticker>', generated_at: '<ISO timestamp>', last_price: '<number>', range_24h: { low: '<number>', high: '<number>' }, range_position_pct: '<number>', trend_pct_per_day: '<number>', ou_half_life_hours: '<number or null>', momentum_4h_pct: '<number>', support: '<number>', resistance: '<number>', verdict: '<range_long_zone|range_top_avoid_long|breakout_watch|mid_range_no_edge>', summary: '<one-line summary>' },
  '/portfolio/analyze': { price_usd: 0.05, generated_at: '<ISO timestamp>', holdings: [{ symbol: '<ticker>', amount: '<number>', price_usd: '<number or null>', value_usd: '<number or null>', weight_pct: '<number or null>', kind: '<crypto|stock|stable|unpriced>', vol_30d_daily: '<number or null>', source_errors: '<object naming each stock source failure - only present when kind is unpriced>' }], total_value_usd: '<number>', stable_pct: '<number>', crypto_pct: '<number>', stock_pct: '<number>', largest_position: { symbol: '<ticker>', weight_pct: '<number>' }, portfolio_vol_30d_daily: '<number or null>', flags: { single_asset_over_60pct: '<bool>', no_stable_sleeve: '<bool>', high_vol_asset_over_25pct: '<bool>' }, summary: '<one-line summary>', notes: ['<note>'] },
  '/brief/topic': { topic: '<query>', as_of: '<ISO timestamp>', prediction_markets: { polymarket: [{ title: '<event title>', yes: '<0-1>', volume: '<number>' }], kalshi: [{ title: '<event title>', series: '<series ticker>', top_outcome: '<outcome>', yes: '<0-1>' }] }, company: '<EDGAR record or null>', crypto: '<spot price or null>', context: '<short text or null>' },
  '/spread': { ts_utc: '<ISO timestamp>', asset: 'SOL', cex: { '<exchange>': '<number>' }, dex: { '<dex>': '<number>' }, venues_reporting: '<number>', widest_spread: { buy_at: '<venue>', buy_price: '<number>', sell_at: '<venue>', sell_price: '<number>', gross_pct: '<number>', gross_bps: '<number>', est_net_pct: '<number>', est_net_bps: '<number>' }, notional_usd: '<number>' },
  '/solana/audit': { token: '<mint address>', risk_score: '<number>', risk_level: '<label>', risks: ['<risk finding>'] },
  '/token/verdict': { token: { address: '<contract address>', chain: '<base|solana>', name: '<token name>', symbol: '<ticker>' }, grade: '<APEX|SOLID|MID|RISKY|DUMP>', score: '<number 0-100>', one_liner: '<one-line verdict>', roast: '<plain-language take>', metrics: ['<live market metrics>'], risks: ['<risk flag>'], card_url: '<shareable card image URL>' },
  '/ai/chat': { id: 'chatcmpl-<id>', object: 'chat.completion', created: '<unix timestamp>', model: 'openai-fast', choices: [{ index: 0, message: { role: 'assistant', content: '<answer text>' }, finish_reason: 'stop' }], usage: { prompt_tokens: '<estimate>', completion_tokens: '<estimate>', total_tokens: '<estimate>' } },
  '/ai/chat/completions': { id: 'chatcmpl-<id>', object: 'chat.completion', created: '<unix timestamp>', model: 'openai-fast', choices: [{ index: 0, message: { role: 'assistant', content: '<answer text>' }, finish_reason: 'stop' }], usage: { prompt_tokens: '<estimate>', completion_tokens: '<estimate>', total_tokens: '<estimate>' } },
  '/whale-watch': { target_whale: '<wallet address>', returned: '<number>', recent_swaps: [{ timestamp: '<unix seconds>', signature: '<tx signature>', action: '<swap description>', network_fee: '<number>' }] },
  '/wallet/portfolio': { wallet: '<wallet address>', sol_balance: '<number>', sol_balance_lamports: '<number>', token_count: '<number>', tokens: [{ mint: '<mint address>', symbol: '<symbol>', name: '<token name>', balance: '<number>', decimals: '<number>' }] },
  '/spread/base': { ts_utc: '<ISO timestamp>', chain: 'base', asset: '<token symbol>', token: '<contract address>', dex: { '<dex>': '<number>' }, venues_reporting: '<number>', widest_spread: { buy_at: '<dex>', buy_price: '<number>', sell_at: '<dex>', sell_price: '<number>', gross_pct: '<number>', est_net_pct: '<number>' }, notional_usd: '<number>' },
  '/predict/trending': { trending: [{ venue: 'polymarket', title: '<event title>', slug: '<slug>', volume: '<number>', volume24hr: '<number>', markets: [{ subject: '<subject>', q: '<market question>', outcomes: ['Yes', 'No'], yes: '<0-1>', no: '<0-1>' }] }] },
  '/predict/search': { query: '<search keyword>', polymarket: [{ title: '<event title>', slug: '<slug>', volume: '<number>', volume24hr: '<number>', markets: [{ subject: '<subject>', q: '<market question>', outcomes: ['Yes', 'No'], yes: '<0-1>', no: '<0-1>' }] }], kalshi: [{ title: '<event title>', sub: '<subtitle>', series: '<series ticker>', markets: [{ outcome: '<subject>', last: '<0-1>', yes_bid: '<0-1>', yes_ask: '<0-1>', volume: '<number>', close: '<ISO time>' }] }] },
  '/polymarket/elections': [{ title: '<event title>', slug: '<slug>', volume: '<number>', volume24hr: '<number>', markets: [{ subject: '<subject>', q: '<market question>', outcomes: ['Yes', 'No'], yes: '<0-1>', no: '<0-1>' }] }],
};

// 402 body mirror: @x402/express sends the payment terms ONLY in the
// PAYMENT-REQUIRED header — the body is an empty {} (<=2.28.0) or a bare
// {error} object (2.29.0+), neither of which carries the terms. Some probers
// and clients (x402dash, body-reading indexers) read the body instead —
// mirror the decoded header payload into the body so both readers work.
// The header stays canonical; this only replaces a terms-less 402 body.
app.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 402 && body && typeof body === 'object' && !Array.isArray(body) && !body.accepts && Object.keys(body).every(k => k === 'error')) {
      const hdr = res.getHeader('payment-required');
      if (hdr) {
        try {
          const decoded = JSON.parse(Buffer.from(String(hdr), 'base64').toString('utf8'));
          const sample = SAMPLE_402[req.path];
          if (sample) decoded.sample_output = sample;
          return origJson(decoded);
        } catch { /* fall through to the empty body */ }
      }
    }
    return origJson(body);
  };
  next();
});

// Provider metadata for Bazaar / Agentic.Market: the x402 docs' "Service
// Metadata" fields (serviceName, tags, iconUrl) ride on each route's
// resource object. Without them the Bazaar stored all 57 records with
// serviceName:null / tags:null (verified by full-index scan, Oct 22) —
// nothing for storefronts to group, name, or match in search.
// withMeta() attaches the metadata + a representative output example to
// every route config before the paywall is built.
const SERVICE_NAME = 'Spread Paywall API';
function tagsForPath(p) {
  const seg = p.split('/')[1] || '';
  const fam = {
    spread: ['crypto', 'trading', 'arbitrage', 'solana', 'data'],
    ai: ['ai', 'llm', 'inference', 'models'],
    solana: ['solana', 'crypto', 'tokens', 'blockchain'],
    pump: ['solana', 'memecoins', 'crypto', 'trending'],
    meme: ['memecoins', 'crypto', 'solana'],
    search: ['search', 'web', 'data'],
    lookup: ['data', 'lookup'],
    verify: ['verification', 'identity', 'validation'],
    utils: ['utilities', 'tools', 'developer'],
    stocks: ['stocks', 'finance', 'markets'],
    crypto: ['crypto', 'markets', 'prices'],
    weather: ['weather', 'data'],
    science: ['science', 'data'],
    space: ['space', 'data'],
    gov: ['government', 'data', 'public-records'],
    ref: ['reference', 'data'],
    fun: ['entertainment', 'media'],
    food: ['food', 'recipes'],
    dev: ['developer', 'tools', 'code'],
    wallet: ['crypto', 'wallets', 'portfolio'],
    portfolio: ['crypto', 'portfolio', 'allocation', 'trading', 'agents'],
    trade: ['crypto', 'trading', 'analysis', 'markets', 'bots'],
    'whale-watch': ['crypto', 'whales', 'trading', 'alerts'],
    ping: ['health', 'status', 'testing'],
  }[seg];
  return (fam || ['data', 'api', 'x402']).slice(0, 5);
}
const OUTPUT_EXAMPLES = {
  '/spread': { pair: 'SOL/USDC', widest: { buy: 'Kraken', sell: 'Orca', gross_bps: 38.2, est_net_bps: 31.7 } },
  '/ai/ask': { model: 'openai-fast', answer: 'Paris is the capital of France.' },
  '/ai/image': { image_url: 'https://example.com/generated-image.png' },
  '/ai/models': { models: [{ id: 'openai-fast', type: 'text' }] },
  '/ping': { status: 'ok', timestamp: '2026-10-22T00:00:00.000Z' },
  '/solana/audit': { token: 'So11111111111111111111111111111111111111112', risk_score: 8, risk_level: 'low', risks: [] },
  '/token/verdict': { token: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base', name: 'USD Coin', symbol: 'USDC' }, grade: 'APEX', score: 93, one_liner: 'USDC is as clean as on-chain gets: deep liquidity, real volume, seasoned pool.', roast: 'Hard to roast USDC: billions of liquidity and thousands of trades a day is what healthy actually looks like.', metrics: [{ key: 'liquidity_usd', label: 'Liquidity (all pools)', value: 48200000, unit: 'USD', availability: 'live' }], risks: [], card_url: 'https://workspace-x402-paywall.onrender.com/token/verdict/card?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913&chain=base', disclaimer: 'Entertainment, not financial advice.' },
  '/ai/chat': { id: 'chatcmpl-mock1', object: 'chat.completion', created: 1763000000, model: 'openai-fast', choices: [{ index: 0, message: { role: 'assistant', content: 'Tokyo.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 2, total_tokens: 27 } },
  '/ai/chat/completions': { id: 'chatcmpl-mock1', object: 'chat.completion', created: 1763000000, model: 'openai-fast', choices: [{ index: 0, message: { role: 'assistant', content: 'Tokyo.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 2, total_tokens: 27 } },
  '/scrape': { source_url: 'https://example.com/article', title: 'Example Article', content_length: 1834, markdown: '# Example Article\n\nFirst paragraph of the extracted article text.' },
  '/web/read': { source_url: 'https://example.com/article', title: 'Example Article', content_length: 1834, markdown: '# Example Article\n\nFirst paragraph of the extracted article text.' },
  '/brief/full': { bundle: 'full', topic: 'fed', as_of: '2026-10-28T14:00:00.000Z', price_usd: 0.05, standalone_total_usd: 0.09, components: { topic_brief: { topic: 'fed', prediction_markets: { polymarket: [], kalshi: [] }, company: null, crypto: null, context: null }, market_brief: { as_of: '2026-10-28T14:00:00.000Z', fear_greed: { value: 32, classification: 'Fear' }, crypto: [], trending_predictions: [], top_cross_venue_gap: null }, sol_spread: { asset: 'SOL', widest_spread: { gross_bps: 38.2, est_net_bps: 31.7 } }, markets_expiring_soon: { window_hours: 48, count: 0, expiring: [] } }, note: 'One-call bundle: topic brief + market brief + SOL spread + expiring markets.' },
  '/brief/pack': { pack: 'mid', topic: 'fed', as_of: '2026-10-28T14:00:00.000Z', price_usd: 0.025, standalone_total_usd: 0.07, components: { topic_brief: { topic: 'fed', prediction_markets: { polymarket: [], kalshi: [] }, company: null, crypto: null, context: null }, markets_expiring_soon: { window_hours: 48, count: 0, expiring: [] }, sol_spread: { asset: 'SOL', widest_spread: { gross_bps: 38.2, est_net_bps: 31.7 } } }, note: 'Mid-tier pack: topic brief + expiring markets + SOL spread.' },
  '/portfolio/generate': { price_usd: 0.05, risk: 'balanced', amount: 1000, generated_at: '2026-10-28T14:00:00.000Z', allocations: [{ asset: 'BTC', weight_pct: 30.12, amount_usd: 301.2, spot_price: 80250, vol_7d_hourly: 0.0021 }, { asset: 'ETH', weight_pct: 21.44, amount_usd: 214.4, spot_price: 2362, vol_7d_hourly: 0.003 }, { asset: 'SOL', weight_pct: 18.44, amount_usd: 184.4, spot_price: 188.4, vol_7d_hourly: 0.0035 }, { asset: 'USDC', weight_pct: 30, amount_usd: 300, spot_price: 1, vol_7d_hourly: 0 }], method: 'inverse-volatility weighting within risk template; 7d hourly realized vol', notes: ['Rebalance when any allocation drifts more than 5 percentage points from its target weight, or monthly, whichever comes first.', 'Mechanical generator, not financial advice.'] },
  '/trade/analyze': { price_usd: 0.025, symbol: 'ETH', generated_at: '2026-10-28T14:00:00.000Z', last_price: 2290.5, range_24h: { low: 2266, high: 2384 }, range_position_pct: 20.8, trend_pct_per_day: 0.4, ou_half_life_hours: 3.1, momentum_4h_pct: -0.8, support: 2266, resistance: 2384, verdict: 'range_long_zone', summary: 'ETH at 2290.5 sits at 20.8% of its 24h range (2266-2384) with a 3.1h mean-reversion half-life and a flat trend (0.4%/day): mechanical verdict range_long_zone.' },
  '/portfolio/analyze': { price_usd: 0.05, generated_at: '2026-10-28T14:00:00.000Z', holdings: [{ symbol: 'BTC', amount: 0.5, price_usd: 80250, value_usd: 40125, weight_pct: 62.95, kind: 'crypto', vol_30d_daily: 0.021 }, { symbol: 'ETH', amount: 10, price_usd: 2362, value_usd: 23620, weight_pct: 37.05, kind: 'crypto', vol_30d_daily: 0.028 }], total_value_usd: 63745, stable_pct: 0, crypto_pct: 100, stock_pct: 0, largest_position: { symbol: 'BTC', weight_pct: 62.95 }, portfolio_vol_30d_daily: 0.0236, flags: { single_asset_over_60pct: true, no_stable_sleeve: true, high_vol_asset_over_25pct: false }, summary: 'Portfolio worth $63,745: 100% crypto, 0% stable; largest position BTC at 63.0%; value-weighted 30d daily volatility 2.36%. Mechanical analysis, not financial advice.', notes: ['Flags: single_asset_over_60pct, no_stable_sleeve.'] },
  '/brief/topic': { topic: 'fed', as_of: '2026-10-28T14:00:00.000Z', prediction_markets: { polymarket: [{ title: 'Will the Fed cut rates in December?', yes: 0.68, volume: 1523400 }], kalshi: [{ title: 'Fed funds rate after the December meeting', series: 'KXFEDEND', top_outcome: 'Above 4.00%', yes: 0.66 }] }, company: null, crypto: null, context: 'The Federal Open Market Committee sets the target range for the federal funds rate…' },
  '/markets/expiring-soon': { window_hours: 48, count: 20, expiring: [{ venue: 'polymarket', event: 'World Series: Game 7', market: 'Will the Dodgers win Game 7?', yes: 0.97, close_time: '2026-10-29T02:00:00.000Z', hours_to_close: 5.2, volume: 231000, near_boundary: true }] },
  '/market/brief': { as_of: '2026-10-28T14:00:00.000Z', fear_greed: { value: 32, classification: 'Fear' }, crypto: [{ symbol: 'BTC', price_usd: 80250, change_24h_pct: 1.8 }, { symbol: 'ETH', price_usd: 2362, change_24h_pct: 2.4 }, { symbol: 'SOL', price_usd: 188.4, change_24h_pct: -0.9 }], trending_predictions: [{ title: 'Fed rate cut in December?', yes: 0.68, volume24hr: 1523400 }], top_cross_venue_gap: { polymarket_event: 'Fed Decision in December?', polymarket_market: 'Will the Fed cut rates in December?', subject: 'Fed rate cut', kalshi_market: 'Fed funds rate after the December meeting - Above 4.00%', polymarket_yes: 0.68, kalshi_yes: 0.61, gap_points: 7, gap_bps: 700 } },
  '/predict/spread': { matched_pairs: [{ polymarket_event: '2028 Presidential Election', polymarket_market: 'Will the Democratic Party win the 2028 presidential election?', subject: 'Democratic Party', kalshi_market: '2028 Presidential Election Winner - Democratic Party', polymarket_yes: 0.52, kalshi_yes: 0.49, gap_points: 3, gap_bps: 300 }], note: 'Cross-venue pairs require the same question type AND the same outcome subject on both venues - nominee markets never pair with party-winner markets.' },
  '/kalshi/elections': { note: 'Kalshi US election markets: 2028 presidential party winner + House-majority series. For any other Kalshi series use /politics/kalshi?series=TICKER.', events: [{ title: '2028 Presidential Election Winner', sub: 'Winner of the 2028 US presidential election', series: 'KXPRESPARTY', markets: [{ outcome: 'Democratic Party', last: '0.51', yes_bid: '0.50', yes_ask: '0.52', volume: '1823456', close: '2028-11-07T15:00:00.000Z' }] }] },
  '/sports/ufc': [{ name: 'UFC 311', date: '2026-11-15T03:00:00.000Z', status: 'Scheduled', fights: [{ fighters: ['Fighter One', 'Fighter Two'], status: 'Scheduled', odds: null }] }],
  '/whale-watch': { target_whale: 'whale-wallet-address', returned: 2, recent_swaps: [{ timestamp: 1761436800, signature: 'tx-signature', action: 'Swapped 12.5 SOL for 1,002,450 BONK on Raydium', network_fee: 0.000005 }] },
  '/wallet/portfolio': { wallet: 'wallet-address', sol_balance: 4.215, sol_balance_lamports: 4215000000, token_count: 2, tokens: [{ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', name: 'USD Coin', balance: 1250000000, decimals: 6 }, { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', name: 'Wrapped SOL', balance: 250000000, decimals: 9 }] },
  '/spread/base': { ts_utc: '2026-10-28T14:00:00.000Z', chain: 'base', asset: 'WETH', token: '0x4200000000000000000000000000000000000006', dex: { uniswap: 2361.84, aerodrome: 2362.1, baseswap: 2359.97 }, venues_reporting: 3, widest_spread: { buy_at: 'baseswap', buy_price: 2359.97, sell_at: 'aerodrome', sell_price: 2362.1, gross_pct: 0.09, est_net_pct: -2.21 }, notional_usd: 1000 },
  '/predict/trending': { trending: [{ venue: 'polymarket', title: '2028 Presidential Election', slug: '2028-presidential-election', volume: 52341000, volume24hr: 812300, markets: [{ subject: 'Democratic Party', q: 'Will the Democratic Party win the 2028 presidential election?', outcomes: ['Yes', 'No'], yes: '0.52', no: '0.48' }] }, { venue: 'kalshi', title: '2028 Presidential Election Winner', sub: 'Winner of the 2028 US presidential election', series: 'KXPRESPARTY', markets: [{ outcome: 'Democratic Party', last: '0.51', yes_bid: '0.50', yes_ask: '0.52', volume: '1823456', close: '2028-11-07T15:00:00.000Z' }] }] },
  '/predict/search': { query: 'fed', polymarket: [{ title: 'Fed Decision in December?', slug: 'fed-decision-in-december', volume: 15234000, volume24hr: 640200, markets: [{ subject: 'Rate cut', q: 'Will the Fed cut rates in December?', outcomes: ['Yes', 'No'], yes: '0.68', no: '0.32' }] }], kalshi: [{ title: 'Fed funds rate after the December meeting', sub: 'Upper bound of the target range', series: 'KXFEDEND', markets: [{ outcome: 'Above 4.00%', last: '0.66', yes_bid: '0.65', yes_ask: '0.67', volume: '842100', close: '2026-12-10T19:00:00.000Z' }] }] },
  '/polymarket/elections': [{ title: '2028 Presidential Election', slug: '2028-presidential-election', volume: 52341000, volume24hr: 812300, markets: [{ subject: 'Democratic Party', q: 'Will the Democratic Party win the 2028 presidential election?', outcomes: ['Yes', 'No'], yes: '0.52', no: '0.48' }] }],
  '/utils/ip': { ip: '203.0.113.42' },
  '/utils/uuid': { count: 3, uuids: ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', '6ec0bd7f-ff2c-4c1a-b5e1-8f6f2b1a0c3d'] },
  '/utils/base64': { op: 'encode', input: 'hello agents', output: 'aGVsbG8gYWdlbnRz' },
  '/utils/hash': { algo: 'sha256', input: 'hello agents', output: 'ecd84446a86771183e6b03a8e46d9ac2dc141ab17bfa5776fe86d031f27434cf' },
  '/utils/time': { unix: 1793196000, unix_ms: 1793196000000, iso8601: '2026-10-28T14:00:00.000Z' },
  '/scrape/pdf': { source_url: 'https://example.com/report.pdf', pages: 12, chars: 48210, text: 'Executive summary: revenue grew 12% year over year, driven by subscription growth across all regions.' },
  '/lookup/pypi': { query: 'requests', source: 'pypi', items: [{ name: 'requests', version: '2.32.3', summary: 'Python HTTP for Humans.' }] },
  '/food/search': [{ name: 'Nutella', brand: 'Ferrero', nutriscore: 'e' }],
  '/search/github': { query: 'x402', type: 'repositories', total_count: 128, returned: 1, items: [{ name: 'coinbase/x402', url: 'https://github.com/coinbase/x402', description: 'A payments protocol for the internet built on HTTP 402', stars: 1250, updated: '2026-10-20T00:00:00Z' }] },
  '/search/web': { query: 'x402 protocol', source: 'bing', count: 5, results: [{ title: 'x402 - Payment Required Protocol', url: 'https://www.x402.org', description: 'An open protocol for internet-native payments, built on HTTP 402.' }] },
  '/stocks/price': { symbol: 'AAPLx', underlying: 'AAPL', chain: 'solana', dex: 'raydium', price_usd: '262.41', price_change_24h: 1.24, volume_24h: 845213.55, liquidity_usd: 3120450.12, pair_address: 'pair-address', found: true },
  '/search/fda': { query: 'ibuprofen', source: 'openfda', items: [{ brand: 'Advil', generic: 'IBUPROFEN', manufacturer: 'Wyeth Pharmaceuticals Inc.' }] },
  '/search/geo': { query: '350 5th Ave, New York, NY', source: 'openstreetmap', items: [{ name: 'Empire State Building, 350, 5th Avenue, Manhattan, New York, NY 10118, United States', lat: '40.7484405', lon: '-73.9856644' }] },
  '/search/hn': { query: 'ai agents', source: 'hackernews', items: [{ title: 'Show HN: An agent framework in Rust', url: 'https://example.com/post', points: 142, comments: 87 }] },
  '/search/sec': { query: 'Apple 10-K', source: 'sec-edgar', items: [{ form: '10-K', filed: '2025-10-31', accession: '0000320193-25-000108' }] },
  '/search/arxiv': { query: 'diffusion models', source: 'arxiv', items: [{ title: 'Denoising Diffusion Probabilistic Models', id: 'http://arxiv.org/abs/2006.11239v2', published: '2020-06-19T17:31:15Z', summary: 'We present high quality image synthesis results using diffusion probabilistic models, a class of latent variable models inspired by considerations from nonequilibrium thermodynamics.' }] },
  '/search/wikipedia': { query: 'bitcoin', source: 'wikipedia', items: [{ title: 'Bitcoin', snippet: 'Bitcoin is a decentralized digital currency that enables instant payments to any person in the world.' }] },
  '/search/npm': { query: 'express', source: 'npm', items: [{ name: 'express', version: '4.21.2', description: 'Fast, unopinionated, minimalist web framework for Node.js' }] },
  '/ref/holidays': [{ date: '2026-01-01', name: "New Year's Day", local: "New Year's Day" }, { date: '2026-07-04', name: 'Independence Day', local: 'Independence Day' }],
  '/geo/elevation': { elevation_m: 512.3 },
  '/geo/zip': { country: 'United States', places: [{ name: 'Beverly Hills', state: 'California', lat: '34.0901', lon: '-118.4065' }] },
  '/fx/convert': { from: 'EUR', to: 'USD', amount: 100, rate: 1.08, result: 108 },
  '/fx/rates': { base: 'USD', date: '2026-10-28', rates: { EUR: 0.925, GBP: 0.789, JPY: 152.34 } },
  '/crypto/ohlcv': [{ time: '2026-10-28T00:00:00Z', open: 80210.5, high: 81540.0, low: 79820.3, close: 81230.8, volume: 182345678.9 }],
};
function exampleForPath(p) {
  if (OUTPUT_EXAMPLES[p]) return OUTPUT_EXAMPLES[p];
  if (p.startsWith('/search/') || p.startsWith('/lookup/')) return { results: [{ title: 'Example result' }] };
  if (p.startsWith('/utils/')) return { result: 'example-value' };
  return { ok: true };
}
function withMeta(routes) {
  for (const [key, cfg] of Object.entries(routes)) {
    const p = key.split(' ')[1] || '';
    if (!cfg.serviceName) cfg.serviceName = SERVICE_NAME;
    if (!cfg.tags) cfg.tags = tagsForPath(p);
    if (!cfg.mimeType) cfg.mimeType = 'application/json';
    const bz = cfg.extensions && cfg.extensions.bazaar;
    if (bz && bz.info && !bz.info.output) bz.info.output = { example: exampleForPath(p) };
  }
  return routes;
}

const masterMw = buildMasterMw();
// RapidAPI dual-rail: requests arriving through RapidAPI's gateway carry the
// per-listing proxy secret RapidAPI issued (Chris sets them, comma-separated,
// in the RAPIDAPI_PROXY_SECRETS env var -- never in code). RapidAPI has already
// authenticated the buyer and meters/bills them, so those requests skip the
// x402 paywall. Direct traffic is unaffected and still pays per call.
const RAPIDAPI_SECRETS = new Set(
  (process.env.RAPIDAPI_PROXY_SECRETS || '').split(',').map(s => s.trim()).filter(Boolean)
);
const PAYWALL_CFG = withMeta({
    ...masterMw,
    ...buildVerifyMw(),
    ...buildUtilsMw(),
    'GET /spread/base': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with live cross-DEX spreads on Base for a token (default WETH): prices from the top 5 Base DEXs plus the widest spread detected',
      extensions: bazaarExt([
        { n: 'token', req: false, d: 'Base token contract address (default WETH)' },
        { n: 'notional', req: false, d: 'Notional USD for net spread estimate (default 1000)' },
      ]),
    },
    'GET /chain/balance': {
      accepts: acceptsFor(CHAIN_PRICE),
      description: 'Returns a JSON object with the native ETH balance of a Base address (exact wei string plus decimal ETH)',
      extensions: bazaarExt([
        { n: 'address', req: true, d: 'Requires a 0x Base address' },
      ]),
    },
    'GET /chain/erc20-balance': {
      accepts: acceptsFor(CHAIN_PRICE),
      description: 'Returns a JSON object with the ERC-20 token balance of a Base address (exact raw string plus decimal amount, auto-detects token decimals)',
      extensions: bazaarExt([
        { n: 'address', req: true, d: 'Requires a 0x Base wallet address' },
        { n: 'token', req: true, d: 'Requires a 0x ERC-20 contract address' },
      ]),
    },
    'GET /chain/block-number': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Returns a JSON object with the current Base block number as an integer',
      extensions: bazaarExt(),
    },
    'GET /chain/sol-balance': {
      accepts: acceptsFor(CHAIN_PRICE),
      description: 'Returns a JSON object with the native SOL balance of a Solana wallet (lamports plus decimal SOL)',
      extensions: bazaarExt([
        { n: 'wallet', req: true, d: 'Requires a valid 32-44 character base58 Solana wallet address' },
      ]),
    },
    'GET /chain/spl-balance': {
      accepts: acceptsFor(CHAIN_PRICE),
      description: 'Returns a JSON object with SPL token balances for a Solana wallet and mint, including per-account breakdown and total',
      extensions: bazaarExt([
        { n: 'wallet', req: true, d: 'Requires a valid 32-44 character base58 Solana wallet address' },
        { n: 'mint', req: true, d: 'Requires a valid 32-44 character base58 Solana token mint address' },
      ]),
    },
    'GET /chain/slot': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Returns a JSON object with the current Solana slot as an integer',
      extensions: bazaarExt(),
    },

    'GET /spread': {
      accepts: acceptsFor(PRICE),
      description: 'Live SOL prices from the top 5 centralized exchanges and top 5 Solana DEXs with the widest bid-ask spread, in gross and estimated net basis points - for arbitrage screening, price discovery and execution checks',
      extensions: bazaarExt(),
    },
    'GET /verify/npi': {
      accepts: acceptsFor(VERIFY_PRICE),
      description: 'Validates a 10-digit NPI number checksum and returns a JSON object with validation result plus CMS NPPES registry enrichment data',
      extensions: bazaarExt([{ n: 'npi', req: true, d: 'Requires a 10-digit NPI number string' }]),
    },
    'GET /verify/dea': {
      accepts: acceptsFor(PRICE),
      description: 'Validates a DEA number format and checksum, returns a JSON object with validation result',
      extensions: bazaarExt([{ n: 'dea', req: true, d: 'Requires a DEA number string (2 letters + 7 digits)' }]),
    },
    'GET /search/npm': {
      accepts: acceptsFor(PRICE),
      description: 'Searches the npm registry by keyword and returns matching packages with name, version and description - dependency and library research for coding agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. express, react, typescript)' }]),
    },
    'GET /search/wikipedia': {
      accepts: acceptsFor(PRICE),
      description: 'Searches Wikipedia by keyword and returns matching article titles with text snippets - quick encyclopedia context for research and RAG agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. bitcoin, roman empire, marie curie)' }]),
    },
    'GET /search/arxiv': {
      accepts: acceptsFor(PRICE),
      description: 'Searches arXiv by keyword and returns matching papers with title, arXiv ID, publication date and abstract - literature lookup for research agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. transformers, diffusion models, CRISPR)' }]),
    },
    'GET /search/sec': {
      accepts: acceptsFor(PRICE),
      description: 'Searches SEC EDGAR full-text by keyword and returns matching filings with form type, filing date and accession number - filing discovery for finance and compliance agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. Apple, revenue recognition, 10-K)' }]),
    },
    'GET /search/hn': {
      accepts: acceptsFor(PRICE),
      description: 'Searches Hacker News by keyword and returns matching stories with URL, points and comment count - tech-trend and community-signal research',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. rust, startups, ai agents)' }]),
    },
    'GET /search/geo': {
      accepts: acceptsFor(PRICE),
      description: 'Geocodes an address or place name via OpenStreetMap and returns up to 5 matches with formatted address and latitude/longitude - turn free-text locations into coordinates',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Street address or place name string (e.g. 350 5th Ave, New York, NY)' }]),
    },
    'GET /lookup/pypi': {
      accepts: acceptsFor(PRICE),
      description: 'Looks up a PyPI package by exact name and returns its current version and summary - dependency checks for Python coding agents',
      extensions: bazaarExt([{ n: 'package', req: true, d: 'PyPI package name string (e.g. requests, numpy, pandas)' }]),
    },
    'GET /search/fda': {
      accepts: acceptsFor(PRICE),
      description: 'Searches FDA drug labels (openFDA) by drug name or keyword and returns matches with brand name, generic name and manufacturer - drug-label lookup for health research agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Drug name or label search string (e.g. ibuprofen, ozempic, metformin)' }]),
    },
    'GET /pump/chains': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of 100+ supported blockchain chain identifiers for meme token endpoints',
      extensions: bazaarExt(),
    },
    'GET /pump/new': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of newly launched pump.fun tokens with price and market cap',
      extensions: bazaarExt(),
    },
    'GET /pump/trending': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of trending Solana liquidity pools including pump.fun tokens',
      extensions: bazaarExt(),
    },
    'GET /pump/migrating': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of pump.fun tokens approaching Raydium migration threshold, sorted by migration progress percentage',
      extensions: bazaarExt(),
    },
    'GET /solana/top100': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of the top 100 Solana tokens by market cap with prices in USD and SOL',
      extensions: bazaarExt(),
    },
    'GET /stocks/list': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of tokenized stocks with live prices',
      extensions: bazaarExt(),
    },
    'GET /stocks/price': {
      accepts: acceptsFor(PRICE),
      description: 'Live quote for a tokenized stock (xStocks such as AAPLx, NVDAx, TSLAx): USD price, 24h change, 24h volume and liquidity from the most active DEX pair, with the chain and DEX named - tokenized-equity pricing without a brokerage feed',
      extensions: bazaarExt([{ n: 'symbol', req: true, d: 'Tokenized stock symbol (e.g. AAPLx, NVDAx, TSLAx)' }]),
    },
    'GET /meme/trending': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of trending meme coin liquidity pools on the specified chain',
      extensions: bazaarExt(),
    },
    'GET /meme/new': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of newly launched meme tokens on the specified chain or all chains',
      extensions: bazaarExt(),
    },
    'GET /meme/token': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with price, volume, and liquidity data for a token contract address',
      extensions: bazaarExt([{ n: 'address', req: true, d: 'Requires a token contract or mint address string' }]),
    },
    'GET /search/github': {
      accepts: acceptsFor(PRICE),
      description: 'Searches GitHub repositories, code, users or issues by keyword and returns matches with URL, description, stars and last-updated date, plus the total match count - code discovery for developer agents',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string (e.g. x402, langchain, react)' }]),
    },
    'GET /search/web': {
      accepts: acceptsFor('$0.002'),
      description: 'General web search: returns result titles, URLs and descriptions for any query - the discovery call agents make before reading pages with /scrape',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search query string' }, { n: 'limit', req: false, d: 'Integer 1-10, number of results (default 5)' }]),
    },
    'GET /scrape': {
      accepts: acceptsFor(AI_PRICE),
      description: 'Fetches any public URL and returns the page content as clean Markdown text - for agents that need to read articles, docs and web pages without browser tooling',
      extensions: bazaarExt([{ n: 'url', req: true, d: 'Requires a valid public http:// or https:// URL string' }]),
    },
    'GET /web/read': {
      accepts: acceptsFor(CHAT_PRICE),
      description: 'Fetches any public URL and returns the page content as clean Markdown text - the web-read call agents make after /search/web, same reader as /scrape at the market $0.002 price',
      extensions: bazaarExt([{ n: 'url', req: true, d: 'Requires a valid public http:// or https:// URL string' }]),
    },
    'GET /whale-watch': {
      accepts: acceptsFor(ALPHA_PRICE),
      description: 'Returns the most recent swaps of any Solana wallet - timestamp, transaction signature, a plain-language description of each swap and the network fee - for copy-trading screens, whale tracking and wallet forensics',
      extensions: bazaarExt([
        { n: 'wallet', req: true, d: 'Requires a valid 32-44 character base58 Solana wallet address', def: 'E21AWkUtLz4BP7AaT82CF7v86Kmv4YzN4NAR1FQnEmqy' },
        { n: 'limit', req: false, d: 'Integer 1-20, number of swaps to return (default 5)', def: '5' },
      ]),
    },
    'GET /kalshi/elections': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with Kalshi US election market events: the 2028 presidential party-winner series and the House-majority series, with prices in dollars (implied probability) and volume',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-20, number of events per series (default 5)', def: '5' }]),
    },
    'GET /polymarket/elections': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of live Polymarket US election events (elections, 2026 midterms, House races) deduplicated across tags, sorted by volume, with odds per market',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-25, number of events to return (default 10)', def: '10' }]),
    },
    'GET /predict/trending': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with the trending prediction markets right now: top Polymarket events by 24h volume plus headline Kalshi election and Fed series, each labeled by venue',
      extensions: bazaarExt(),
    },
    'GET /predict/search': {
      accepts: acceptsFor(PRICE),
      description: 'Searches live prediction markets on both Polymarket and Kalshi by keyword and returns matching events with odds from both venues in one call',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Search keyword string (e.g. trump, senate, fed, shutdown)', def: 'fed' }]),
    },
    'GET /predict/spread': {
      accepts: acceptsFor(PRICE),
      description: 'Returns title-matched Kalshi vs Polymarket prices on the same political questions with the cross-venue price gap in percentage points and basis points - prediction-market arbitrage screening',
      extensions: bazaarExt(),
    },
    'GET /market/brief': {
      accepts: acceptsFor('$0.02'),
      description: 'One-call market brief for agents: BTC/ETH/SOL spot prices with 24h change, the Crypto Fear & Greed index, the top trending prediction markets by 24h volume, and the widest verified Kalshi-vs-Polymarket cross-venue gap - replaces four separate calls',
      extensions: bazaarExt(),
    },
    'GET /markets/expiring-soon': {
      accepts: acceptsFor('$0.015'),
      description: 'Returns prediction markets on Polymarket and Kalshi closing inside a time window (default 48 hours), soonest first, with live Yes prices, volume, hours to close, and a near_boundary flag for contracts priced at or above 0.95 or at or below 0.05 - a resolution radar for prediction-market agents',
      extensions: bazaarExt([{ n: 'hours', req: false, d: 'Integer 1-168, look-ahead window in hours (default 48)', def: '48' }, { n: 'limit', req: false, d: 'Integer 1-50, max markets to return (default 20)', def: '20' }]),
    },
    'GET /brief/topic': {
      accepts: acceptsFor(ALPHA_PRICE),
      description: 'One-call topic brief for agents: live prediction-market prices for the topic on Polymarket and Kalshi, the SEC EDGAR company record when the topic is a listed company, a spot price when the topic is a major crypto asset, and a short encyclopedia context - replaces a search session with a single call',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', def: 'fed' }]),
    },
    'GET /brief/full': {
      accepts: acceptsFor(BUNDLE_PRICE),
      description: 'Full market bundle for agents: the complete topic brief (prediction markets on Polymarket and Kalshi, SEC EDGAR company record, crypto spot price, short context), the one-call market brief (BTC/ETH/SOL spot with 24h change, Fear & Greed index, trending prediction markets, widest verified cross-venue gap), the live SOL CEX/DEX spread snapshot, and prediction markets expiring in the next 48 hours - four calls in one, at one $0.05 price',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', def: 'fed' }]),
    },
    'GET /brief/pack': {
      accepts: acceptsFor(PACK_PRICE),
      description: 'Mid-tier market pack for agents: the complete topic brief (prediction markets on Polymarket and Kalshi, SEC EDGAR company record, crypto spot price, short context), prediction markets expiring in the next 48 hours, and the live SOL CEX/DEX spread snapshot - three calls in one, at one $0.025 price',
      extensions: bazaarExt([{ n: 'q', req: true, d: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', def: 'fed' }]),
    },
    'GET /portfolio/generate': {
      accepts: acceptsFor(PORTFOLIO_PRICE),
      description: 'Efficient portfolio generator for agents: builds a BTC/ETH/SOL + USDC allocation for a risk level (conservative, balanced, aggressive) with inverse-volatility weighting inside a risk template (risky sleeve 30/70/95% of the portfolio, the rest USDC), computed from 7 days of live Coinbase hourly candles - returns per-asset weight, dollar amount at the requested portfolio size, spot price and realized hourly volatility',
      extensions: bazaarExt([{ n: 'risk', req: false, d: 'Risk level: conservative, balanced or aggressive (default balanced)', def: 'balanced' }, { n: 'amount', req: false, d: 'Portfolio size in USD used to express the allocations in dollars (default 1000)', def: '1000' }]),
    },
    'GET /trade/analyze': {
      accepts: acceptsFor(ANALYZE_PRICE),
      description: 'Mechanical trade analysis for trading bots: 24h range position, trend in %/day, Ornstein-Uhlenbeck mean-reversion half-life, 4h momentum, support and resistance, and a rule-based verdict (range_long_zone, range_top_avoid_long, breakout_watch, mid_range_no_edge) for any symbol with a Coinbase USD pair, computed from live Coinbase 15m and 1h candles',
      extensions: bazaarExt([{ n: 'symbol', req: true, d: 'Uppercase ticker with a Coinbase USD pair (e.g. ETH, BTC, SOL, AERO, MORPHO)', def: 'ETH' }]),
    },
    'GET /portfolio/analyze': {
      accepts: acceptsFor(PANALYZE_PRICE),
      description: 'Portfolio analyzer for agents: grades an existing portfolio given as SYMBOL:AMOUNT holdings - live per-asset values and weights (Coinbase spot for crypto, multi-source Yahoo/Nasdaq/Stooq for US stocks), stable/crypto/stock split, largest position, per-asset 30d volatility, a value-weighted portfolio volatility estimate, and concentration flags (single asset over 60%, no stable sleeve, high-volatility asset over 25%)',
      extensions: bazaarExt([{ n: 'holdings', req: true, d: 'Comma list of SYMBOL:AMOUNT pairs (e.g. BTC:0.5,ETH:10,SOL:100,AAPL:25)', def: 'BTC:0.5,ETH:10' }]),
    },
    'GET /solana/token-holders': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with the top 20 holders of a Solana token mint, each with amount and percent of supply, plus top-10 and top-20 concentration percentages',
      extensions: bazaarExt([{ n: 'mint', req: true, d: 'Requires a valid 32-44 character base58 Solana token mint address', def: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }]),
    },
    'GET /markets/fear-greed': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object with the current Crypto Fear and Greed Index value (0-100), classification and timestamp',
      extensions: bazaarExt([{ n: 'days', req: false, d: 'Integer 1-7, include that many recent daily readings (default 1)', def: '1' }]),
    },
    'GET /defi/stablecoins': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of the top stablecoins by circulating supply with live price and peg type',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-50, number of stablecoins to return (default 25)' }]),
    },
    'GET /defi/protocols': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of the top DeFi protocols by total value locked (TVL) with 1-day and 7-day change percentages',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-50, number of protocols to return (default 30)' }]),
    },
    'GET /edgar/company': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON object resolving a US stock ticker to its SEC EDGAR company record: CIK number, legal name and submissions URL',
      extensions: bazaarExt([{ n: 'ticker', req: true, d: 'US stock ticker symbol (e.g. AAPL, NVDA, TSLA)' }]),
    },
    'GET /sports/ufc': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of UFC events from the ESPN MMA scoreboard with status and fight card (both fighters per bout, odds summary when available)',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-10, number of events to return (default 3)' }]),
    },
    'GET /sports/ufc-odds': {
      accepts: acceptsFor(PRICE),
      description: 'Returns a JSON array of live Polymarket UFC markets with current Yes/No prices per outcome',
      extensions: bazaarExt([{ n: 'limit', req: false, d: 'Integer 1-20, number of events to return (default 5)' }]),
    },
    'GET /solana/audit': {
      accepts: acceptsFor(ALPHA_PRICE),
      description: 'Audits a Solana token for rug-pull risk: RugCheck risk score, risk level and the specific risk findings - for agents screening tokens before trading',
      extensions: bazaarExt([{ n: 'token', req: true, d: 'Requires a valid 32-44 character base58 Solana token mint address' }]),
    },
    'GET /token/verdict': {
      accepts: acceptsFor(VERDICT_PRICE),
      description: 'Token verdict for any Base or Solana token: a grade (APEX, SOLID, MID, RISKY or DUMP) with a 0-100 score, a one-line verdict, a plain-language roast, the risk flags behind the grade and live market metrics (price, liquidity across all pools, 24h volume, buy/sell pressure, pool age, market cap), plus a shareable verdict card image URL - the screening call trading agents make before sizing a position. Entertainment, not financial advice',
      extensions: bazaarExt([{ n: 'address', req: true, d: 'Token contract address: a 0x contract for Base or a base58 mint for Solana' }, { n: 'chain', req: false, d: 'Optional: base or solana - auto-detected from the address when omitted' }]),
    },
    'POST /ai/chat/completions': {
      accepts: acceptsFor(CHAT_PRICE),
      description: 'Chat completions in the standard OpenAI format: POST a JSON body with a messages array (or a single prompt string) and get a chat.completion response - the inference call agent frameworks already speak, for agents without their own model key',
      extensions: bazaarExt([{ n: 'messages', req: true, d: 'JSON array of {role, content} messages in OpenAI chat format (or a single prompt string)' }, { n: 'model', req: false, d: 'Model name - currently served by openai-fast (GPT-OSS 20B)' }]),
    },
    'GET /ai/chat': {
      accepts: acceptsFor(CHAT_PRICE),
      description: 'Chat completion in the standard OpenAI response format over GET: pass a prompt (and optional model) and get a chat.completion JSON object - LLM inference for agents without their own model key',
      extensions: bazaarExt([{ n: 'prompt', req: true, d: 'The prompt text to send to the model' }, { n: 'model', req: false, d: 'Model name - currently served by openai-fast (GPT-OSS 20B)' }]),
    },
    'GET /wallet/portfolio': {
      accepts: acceptsFor(ALPHA_PRICE),
      description: 'Returns a JSON object with native SOL balance and an array of SPL token balances for a Solana wallet',
      extensions: bazaarExt([{ n: 'wallet', req: true, d: 'Requires a valid 32-44 character base58 Solana wallet address' }]),
    },
    'GET /scrape/pdf': {
      accepts: acceptsFor(AI_PRICE),
      description: 'Fetches a PDF from a URL and returns the extracted text as a string in a JSON object, capped at 50,000 characters',
      extensions: bazaarExt([{ n: 'url', req: true, d: 'Requires a valid public http:// or https:// URL string pointing to a PDF file' }]),
    },
    // ---- pay-per-call utilities (zero marginal cost, X Pay-style) ----
    'GET /utils/base64': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Encodes text to base64 or decodes base64 back to text and returns the result string - payload encoding/decoding for agents without local shell tooling',
      extensions: bazaarExt(),
    },
    'GET /utils/hash': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Computes a cryptographic hash (sha256, sha512, sha1 or md5) of input text and returns the hex digest - checksums and content fingerprinting for agents without local tooling',
      extensions: bazaarExt(),
    },
    'GET /utils/uuid': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Generates random UUID v4 values (1-100 per call) and returns them in a JSON object with the count and the uuids array - unique IDs for records, sessions and idempotency keys',
      extensions: bazaarExt(),
    },
    'GET /utils/ip': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Returns the public IP address of the caller as seen by the server - egress-IP checks for agents running behind proxies or VPNs',
      extensions: bazaarExt(),
    },
    'GET /utils/time': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Returns the current server time as a Unix timestamp (seconds and milliseconds) and an ISO 8601 string - a trusted external clock for scheduling, expiry checks and log correlation',
      extensions: bazaarExt(),
    },
    'GET /ping': {
      accepts: acceptsFor(UTILS_PRICE),
      description: 'Health check endpoint for x402 payment flow testing: returns a JSON object with service status and the current server timestamp',
      extensions: bazaarExt(),
    },
  });
const paywallMw = paymentMiddleware(PAYWALL_CFG, resourceServer);
// ---- MPP dual rail (added Oct 25, 2026) ----
// Second payment gate beside x402: MPP (Machine Payments Protocol) via mppx.
// Tempo rail settles pathUSD to PAY_TO_EVM (same EVM address works on Tempo).
// Stripe rail (cards/Link via Shared Payment Tokens) is env-gated and only
// attaches to routes priced >= $0.50 (the SPT minimum). mppx loads via
// dynamic import inside initMpp() so an mppx failure can never stop the
// x402 server from booting; the two rails have independent readiness flags.
const MPP_PATHUSD = '0x20c0000000000000000000000000000000000000';
const MPP_TEMPO_TESTNET = process.env.MPP_TEMPO_TESTNET === '1';
const MPP_PRICE = {};
{
  const norm = v => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? String(n) : null; };
  const put = (p, v) => { const a = norm(v); if (p && a) MPP_PRICE[p] = a; };
  for (const e of MASTER_APIS) put(e.path, e.price);
  for (const v of VERIFY_APIS) put(v.path, (VERIFY_TIERS[v.price] || {}).label || (VERIFY_TIERS[v.price] || {}).amount6);
  for (const u of UTILS_APIS) put(u.path, UTILS_PRICE);
  Object.assign(MPP_PRICE, {
    '/spread': PRICE, '/spread/base': PRICE,
    '/chain/balance': CHAIN_PRICE, '/chain/erc20-balance': CHAIN_PRICE,
    '/chain/sol-balance': CHAIN_PRICE, '/chain/spl-balance': CHAIN_PRICE,
    '/chain/block-number': UTILS_PRICE, '/chain/slot': UTILS_PRICE, '/ping': UTILS_PRICE,
  });
  for (const [k, v] of Object.entries(PAYWALL_CFG)) {
    const m = /^GET (\/\S+)$/.exec(k);
    const raw = m && v && Array.isArray(v.accepts) && v.accepts[0] ? v.accepts[0].price : null;
    if (m && raw != null) MPP_PRICE[m[1]] = raw;
  }
  for (const k of Object.keys(MPP_PRICE)) MPP_PRICE[k] = norm(MPP_PRICE[k]);
}
// ---- paid-call stats (added Oct 25, 2026) ----
// In-memory counters behind the private /__stats page: paid calls and
// unpaid 402 probes per endpoint since this process booted. Free-tier
// restarts reset them - a "what is hot lately" instrument, not a ledger.
const STATS = { since: new Date().toISOString(), paid: 0, revenue: 0, probes: 0, byPath: {} };
function statRow(p) { return STATS.byPath[p] || (STATS.byPath[p] = { paid: 0, revenue: 0, probes: 0, x402: 0, mpp: 0, rapidapi: 0 }); }
function statPay(p, rail, amount) { const r = statRow(p); const a = Number(amount) || 0; r.paid++; r[rail]++; if (rail !== 'rapidapi') { r.revenue += a; STATS.revenue += a; } STATS.paid++; }
function statProbe(p) { statRow(p).probes++; STATS.probes++; }

let mppTempo = null;   // mppx instance: tempo method only
let mppStripe = null;  // mppx instance: tempo + stripe methods (routes >= $0.50)
const mppHandlers = new Map();
async function initMpp() {
  if (!process.env.MPP_SECRET_KEY) { console.log('mpp: disabled (MPP_SECRET_KEY not set)'); return; }
  let tempoMethod = null;
  try {
    const { Mppx, tempo } = await import('mppx/express');
    tempoMethod = tempo.charge({ currency: MPP_PATHUSD, recipient: PAY_TO_EVM, testnet: MPP_TEMPO_TESTNET });
    mppTempo = Mppx.create({ methods: [tempoMethod], secretKey: process.env.MPP_SECRET_KEY, realm: 'workspace-x402-paywall.onrender.com' });
    console.log(`mpp: tempo rail ready (${MPP_TEMPO_TESTNET ? 'testnet Moderato' : 'mainnet'})`);
  } catch (e) { console.log('mpp: tempo init failed:', e.message); }
  if (tempoMethod && process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PROFILE_ID) {
    try {
      const { Mppx } = await import('mppx/express');
      const Stripe = (await import('stripe')).default;
      const { stripe } = await import('mppx/stripe/server');
      const client = new Stripe(process.env.STRIPE_SECRET_KEY);
      const mp = stripe.create({ client, networkId: process.env.STRIPE_PROFILE_ID, livemode: !process.env.STRIPE_SECRET_KEY.includes('_test_') });
      const stripeMethods = await mp.defaultMethods();
      mppStripe = Mppx.create({ methods: [tempoMethod, ...stripeMethods], secretKey: process.env.MPP_SECRET_KEY, realm: 'workspace-x402-paywall.onrender.com' });
      console.log('mpp: stripe rail ready (routes >= $0.50)');
    } catch (e) { console.log('mpp: stripe init failed:', e.message); }
  }
}
initMpp();
function mppChargeFor(amount) {
  const useStripe = !!mppStripe && Number(amount) >= 0.5;
  const inst = useStripe ? mppStripe : mppTempo;
  if (!inst) return null;
  const key = (useStripe ? 's:' : 't:') + amount;
  if (!mppHandlers.has(key)) mppHandlers.set(key, inst.charge({ amount }));
  return mppHandlers.get(key);
}
async function mppChallengeHeader(req, amount) {
  // Run this route's charge handler against a capture-only response to get
  // the WWW-Authenticate challenge for merging into the x402 402. Any
  // failure returns null - the x402 response stays canonical.
  const handler = mppChargeFor(amount);
  if (!handler) return null;
  const cap = { headers: {}, passed: false };
  const stub = {
    statusCode: 200, headersSent: false,
    setHeader(k, v) { cap.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return cap.headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete cap.headers[String(k).toLowerCase()]; },
    writeHead(code, hdrs) { if (hdrs) for (const [k, v] of Object.entries(hdrs)) cap.headers[String(k).toLowerCase()] = v; return stub; },
    status(code) { return stub; },
    json() { return stub; }, send() { return stub; }, end() { return stub; },
    on() { return stub; }, once() { return stub; },
  };
  try { await handler(req, stub, () => { cap.passed = true; }); } catch { return null; }
  if (cap.passed) return null;
  return cap.headers['www-authenticate'] || null;
}

app.use(async (req, res, next) => {
  const secret = req.headers['x-rapidapi-proxy-secret'];
  const amount = req.method === 'GET' ? MPP_PRICE[req.path] : undefined;
  if (secret && RAPIDAPI_SECRETS.has(secret)) {
    if (amount) statPay(req.path, 'rapidapi', amount);
    return next();
  }
  if (amount) res.on('finish', () => { if (res.statusCode === 402) statProbe(req.path); });
  if (amount && (mppTempo || mppStripe)) {
    const auth = req.headers['authorization'] || '';
    if (auth.startsWith('Payment ')) {
      const handler = mppChargeFor(amount);
      if (handler) {
        try {
          return await handler(req, res, err => {
            if (err) return next(err);
            console.log(`PAID mpp ${req.method} ${req.path} $${amount}`);
            statPay(req.path, 'mpp', amount);
            return next();
          });
        } catch (e) { return next(e); }
      }
    }
    try {
      const wa = await mppChallengeHeader(req, amount);
      if (wa) {
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = function (code, ...rest) {
          if (code === 402 && !res.getHeader('www-authenticate')) res.setHeader('www-authenticate', wa);
          return origWriteHead(code, ...rest);
        };
      }
    } catch { /* best-effort: the x402 402 is canonical */ }
  }
  return paywallMw(req, res, err => {
    if (!err && amount) statPay(req.path, 'x402', amount);
    return next(err);
  });
});

app.get('/__stats', (req, res) => {
  const key = req.query.key || req.headers['x-stats-key'];
  // Timing-safe key check (Nov 18, 2026): a plain !== leaks the key one
  // character at a time through response timing.
  const expectedKey = process.env.STATS_KEY || '';
  const providedKey = String(key || '');
  const keyOk = expectedKey.length > 0 && providedKey.length === expectedKey.length
    && timingSafeEqual(Buffer.from(providedKey), Buffer.from(expectedKey));
  if (!keyOk) return res.status(404).json({ error: 'not found' });
  const rows = Object.entries(STATS.byPath)
    .map(([path, r]) => ({ path, paid: r.paid, revenueUSD: +r.revenue.toFixed(4), probes402: r.probes, x402: r.x402, mpp: r.mpp, rapidapi: r.rapidapi }))
    .sort((a, b) => b.paid - a.paid || b.probes402 - a.probes402);
  res.json({ since: STATS.since, paidCalls: STATS.paid, revenueUSD: +STATS.revenue.toFixed(4), probes402: STATS.probes, swarmShield: { throttled: SHIELD_STATS.throttled, catalogThrottled: SHIELD_STATS.catalogThrottled, paidLanePassed: SHIELD_STATS.paidLanePassed, sourcesTracked: shieldSources.size }, endpoints: rows });
});

app.get('/', (req, res) => res.json({
  service: 'x402 utility + data APIs',
  description: 'Pay-per-call micro-utilities (base64, hashing, UUIDs, IP echo, time) plus live SOL multi-venue spread data, GitHub search, and NPI/DEA verification. x402 on Base or Solana.',
  prices: {
    utils: `${UTILS_PRICE} USDC per call`,
    spread: `${PRICE} USDC per request`,
    verify_npi: `${VERIFY_PRICE} USDC per request`,
    verify_dea: `${PRICE} USDC per request`,
  },
  endpoints: [
    'GET /utils/base64?op=encode&text=hello',
    'GET /utils/hash?algo=sha256&text=hello',
    'GET /utils/uuid?count=5',
    'GET /utils/ip',
    'GET /utils/time',
    'GET /ping',
    'GET /spread?notional=1000',
    'GET /search/github?q=x402&type=repositories',
    'GET /search/npm?q=express',
    'GET /search/wikipedia?q=black+holes',
  ],
}));

app.get('/spread', async (req, res) => {
  try {
    const n = parseFloat(req.query.notional);
    const notional = Number.isFinite(n) && n > 0 ? n : 1000;
    res.json(await latestSpread(notional));
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

// ---- pay-per-call utilities (pure functions, zero marginal cost) ----
app.get('/utils/base64', (req, res) => {
  const op = (req.query.op || 'encode').toLowerCase();
  try {
    if (op === 'encode') {
      const text = req.query.text ?? '';
      res.json({ op: 'encode', input: text, output: Buffer.from(String(text), 'utf8').toString('base64') });
    } else if (op === 'decode') {
      const data = String(req.query.data ?? '');
      res.json({ op: 'decode', input: data, output: Buffer.from(data, 'base64').toString('utf8') });
    } else {
      res.status(400).json({ error: 'op must be encode or decode' });
    }
  } catch (e) {
    res.status(400).json({ error: 'invalid input: ' + String(e.message || e) });
  }
});

app.get('/utils/hash', (req, res) => {
  const algo = (req.query.algo || 'sha256').toLowerCase();
  if (!['sha256', 'sha512', 'sha1', 'md5'].includes(algo)) {
    return res.status(400).json({ error: 'algo must be one of sha256, sha512, sha1, md5' });
  }
  const text = String(req.query.text ?? '');
  res.json({ algo, input: text, output: createHash(algo).update(text, 'utf8').digest('hex') });
});

app.get('/utils/uuid', (req, res) => {
  let count = parseInt(req.query.count, 10);
  if (!Number.isFinite(count) || count < 1) count = 1;
  count = Math.min(count, 100);
  res.json({ count, uuids: Array.from({ length: count }, () => randomUUID()) });
});

app.get('/utils/ip', (req, res) => {
  const fwd = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(fwd) ? fwd[0] : (fwd || '')).split(',')[0].trim() || req.socket?.remoteAddress || null;
  if ((req.query.format || 'json').toLowerCase() === 'text') return res.type('text/plain').send(ip || '');
  res.json({ ip });
});

app.get('/utils/time', (req, res) => {
  const now = new Date();
  const format = (req.query.format || 'json').toLowerCase();
  if (format === 'iso') return res.type('text/plain').send(now.toISOString());
  if (format === 'unix') return res.type('text/plain').send(String(Math.floor(now.getTime() / 1000)));
  res.json({ unix: Math.floor(now.getTime() / 1000), unix_ms: now.getTime(), iso8601: now.toISOString() });
});

app.get('/ping', (req, res) => {
  const now = new Date();
  res.json({ status: 'ok', timestamp: Math.floor(now.getTime() / 1000), iso8601: now.toISOString() });
});

app.get('/spread/base', async (req, res) => {
  try {
    const token = (req.query.token || BASE_WETH).trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(token)) {
      return res.status(400).json({ error: 'token must be a 0x Base contract address' });
    }
    const n = parseFloat(req.query.notional);
    const notional = Number.isFinite(n) && n > 0 ? n : 1000;
    res.json(await baseSpreadSnapshot(token, notional));
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

// ---- EVM/Solana chain reads: balances, block height (public RPCs, no key) ----
const BASE_RPC_URL = 'https://base-rpc.publicnode.com';
const SOL_RPC_URL = 'https://api.mainnet-beta.solana.com';

async function jsonRpc(url, method, params, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    if (d.error) throw new Error(d.error.message || 'RPC error');
    return d.result;
  } finally {
    clearTimeout(t);
  }
}

// exact decimal string from a BigInt raw amount (no float precision loss)
function formatUnits(raw, decimals) {
  if (decimals === 0) return raw.toString();
  const s = raw.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, -decimals) || '0';
  const frac = (s.slice(-decimals) || '').replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

const isEvmAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

app.get('/chain/balance', async (req, res) => {
  const address = (req.query.address || '').trim();
  if (!isEvmAddress(address)) return res.status(400).json({ error: 'address must be a 0x Base address' });
  try {
    const wei = BigInt(await jsonRpc(BASE_RPC_URL, 'eth_getBalance', [address, 'latest']));
    res.json({ chain: 'base', address, balance_wei: wei.toString(), balance_eth: formatUnits(wei, 18) });
  } catch (e) {
    res.status(502).json({ error: 'balance lookup failed: ' + String(e.message || e) });
  }
});

app.get('/chain/erc20-balance', async (req, res) => {
  const address = (req.query.address || '').trim();
  const token = (req.query.token || '').trim();
  if (!isEvmAddress(address)) return res.status(400).json({ error: 'address must be a 0x Base address' });
  if (!isEvmAddress(token)) return res.status(400).json({ error: 'token must be a 0x contract address' });
  try {
    const data = '0x70a08231' + '000000000000000000000000' + address.slice(2).toLowerCase();
    const raw = BigInt(await jsonRpc(BASE_RPC_URL, 'eth_call', [{ to: token, data }, 'latest']));
    let decimals = 18;
    try {
      const decHex = await jsonRpc(BASE_RPC_URL, 'eth_call', [{ to: token, data: '0x313ce567' }, 'latest']);
      const dec = parseInt(decHex, 16);
      if (Number.isFinite(dec) && dec >= 0 && dec <= 36) decimals = dec;
    } catch { /* keep 18 */ }
    res.json({ chain: 'base', address, token, balance_raw: raw.toString(), decimals, balance: formatUnits(raw, decimals) });
  } catch (e) {
    res.status(502).json({ error: 'token balance lookup failed: ' + String(e.message || e) });
  }
});

app.get('/chain/block-number', async (req, res) => {
  try {
    const hex = await jsonRpc(BASE_RPC_URL, 'eth_blockNumber', []);
    res.json({ chain: 'base', block_number: parseInt(hex, 16) });
  } catch (e) {
    res.status(502).json({ error: 'block number lookup failed: ' + String(e.message || e) });
  }
});

app.get('/chain/sol-balance', async (req, res) => {
  const wallet = (req.query.wallet || '').trim();
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'invalid Solana wallet address' });
  try {
    const lamports = (await jsonRpc(SOL_RPC_URL, 'getBalance', [wallet])).value;
    res.json({ chain: 'solana', wallet, balance_lamports: lamports, balance_sol: formatUnits(BigInt(lamports), 9) });
  } catch (e) {
    res.status(502).json({ error: 'balance lookup failed: ' + String(e.message || e) });
  }
});

app.get('/chain/spl-balance', async (req, res) => {
  const wallet = (req.query.wallet || '').trim();
  const mint = (req.query.mint || '').trim();
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'invalid Solana wallet address' });
  if (!isValidSolanaAddress(mint)) return res.status(400).json({ error: 'invalid Solana mint address' });
  try {
    const d = await jsonRpc(SOL_RPC_URL, 'getTokenAccountsByOwner', [wallet, { mint }, { encoding: 'jsonParsed' }]);
    const balances = (d.value || []).map(v => {
      const info = v.account.data.parsed.info.tokenAmount;
      return {
        token_account: v.pubkey,
        balance_raw: info.amount,
        decimals: info.decimals,
        balance: info.uiAmountString ?? String(info.uiAmount),
      };
    });
    const total = balances.reduce((s, b) => s + parseFloat(b.balance || 0), 0);
    res.json({ chain: 'solana', wallet, mint, accounts: balances.length, total_balance: total, balances });
  } catch (e) {
    res.status(502).json({ error: 'token balance lookup failed: ' + String(e.message || e) });
  }
});

app.get('/chain/slot', async (req, res) => {
  try {
    const slot = await jsonRpc(SOL_RPC_URL, 'getSlot', []);
    res.json({ chain: 'solana', slot });
  } catch (e) {
    res.status(502).json({ error: 'slot lookup failed: ' + String(e.message || e) });
  }
});

// ---- pump.fun data (via GeckoTerminal + DexScreener; pump.fun API blocks non-browser) ----
const PUMP_MIGRATION_MCAP = 69000; // USD threshold for Raydium migration

app.get('/pump/chains', async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  try {
    const all = [];
    for (const page of [1, 2]) {
      const d = await fetchMaybeXml(`https://api.geckoterminal.com/api/v2/networks?page=${page}`, 10000);
      for (const n of (d.data || [])) {
        all.push({ id: n.id, name: n.attributes?.name });
      }
      if (!(d.data || []).length) break;
    }
    const chains = q ? all.filter(c => c.id.includes(q) || (c.name || '').toLowerCase().includes(q)) : all;
    res.json({ source: 'geckoterminal', count: chains.length, chains, usage: 'Pass any chain id as ?chain= to /pump/new or /pump/trending' });
  } catch (e) {
    res.status(502).json({ error: 'chains lookup failed: ' + String(e.message || e) });
  }
});

app.get('/pump/new', async (req, res) => {
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  limit = Math.min(limit, 20);
  const chain = (req.query.chain || 'solana').trim().toLowerCase();
  try {
    const d = await fetchMaybeXml(`https://api.geckoterminal.com/api/v2/networks/${encodeURIComponent(chain)}/new_pools?page=1`, 10000);
    const items = (d.data || []).slice(0, limit).map(p => {
      const a = p.attributes || {};
      return { name: a.name, address: a.address, created_at: a.pool_created_at, price_usd: a.base_token_price_usd, dex: p.relationships?.dex?.data?.id || null };
    });
    res.json({ source: 'geckoterminal', network: chain, count: items.length, items });
  } catch (e) {
    res.status(502).json({ error: 'pump new lookup failed: ' + String(e.message || e) });
  }
});

app.get('/pump/trending', async (req, res) => {
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  limit = Math.min(limit, 20);
  const chain = (req.query.chain || 'solana').trim().toLowerCase();
  try {
    const d = await fetchMaybeXml(`https://api.geckoterminal.com/api/v2/networks/${encodeURIComponent(chain)}/trending_pools`, 10000);
    const items = (d.data || []).slice(0, limit).map(p => {
      const a = p.attributes || {};
      return { name: a.name, address: a.address, price_usd: a.base_token_price_usd, price_change_24h: a.price_change_percentage?.h24, volume_24h: a.volume_usd?.h24, liquidity_usd: a.reserve_in_usd };
    });
    res.json({ source: 'geckoterminal', network: chain, count: items.length, items });
  } catch (e) {
    res.status(502).json({ error: 'pump trending lookup failed: ' + String(e.message || e) });
  }
});

app.get('/pump/migrating', async (req, res) => {
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  limit = Math.min(limit, 15);
  try {
    const profiles = await fetchMaybeXml('https://api.dexscreener.com/token-profiles/latest/v1', 10000);
    const candidates = (Array.isArray(profiles) ? profiles : []).slice(0, 25);
    
    // Batch up to 30 addresses into a single comma-separated string
    const addresses = candidates.map(t => t.tokenAddress).join(',');
    const d = await fetchMaybeXml(`https://api.dexscreener.com/latest/dex/tokens/${addresses}`, 8000);

    const checks = [];
    for (const p of (d.pairs || [])) {
      if (!(p.dexId || '').toLowerCase().includes('pump')) continue;
      const mcap = p.fdv || p.marketCap || 0;
      const progress = mcap / PUMP_MIGRATION_MCAP;
      if (progress < 0.5) continue;

      checks.push({
        symbol: p.baseToken?.symbol, name: p.baseToken?.name, address: p.baseToken?.address,
        market_cap_usd: mcap, migration_progress_pct: +(progress * 100).toFixed(1),
        price_usd: p.priceUsd, volume_24h: p.volume?.h24, url: p.url,
      });
    }
    
    // Deduplicate by address and sort by migration progress
    const uniqueChecks = Array.from(new Map(checks.map(item => [item.address, item])).values());
    const items = uniqueChecks.sort((a, b) => b.migration_progress_pct - a.migration_progress_pct).slice(0, limit);

    res.json({ source: 'dexscreener', migration_threshold_usd: PUMP_MIGRATION_MCAP, count: items.length, items });
  } catch (e) {
    res.status(502).json({ error: 'migrating lookup failed: ' + String(e.message || e) });
  }
});

// ---- Solana top 100 (CoinGecko solana-ecosystem, priced in USD + SOL) ----
app.get('/solana/top100', async (req, res) => {
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 100;
  limit = Math.min(limit, 100);
  try {
    const d = await fetchMaybeXml(
      'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=100&page=1',
      15000
    );
    if (!Array.isArray(d)) throw new Error('unexpected upstream response');
    const sol = d.find(c => (c.symbol || '').toLowerCase() === 'sol');
    const solPrice = sol?.current_price || null;
    const items = d.map(c => ({
      rank: c.market_cap_rank,
      symbol: (c.symbol || '').toUpperCase(),
      name: c.name,
      price_usd: c.current_price,
      price_sol: solPrice && c.current_price ? +(c.current_price / solPrice).toFixed(8) : null,
      market_cap_usd: c.market_cap,
      volume_24h_usd: c.total_volume,
      price_change_24h_pct: c.price_change_percentage_24h,
    }));
    const sliced = items.slice(0, limit);
    res.json({ source: 'coingecko', category: 'solana-ecosystem', sol_price_usd: solPrice, count: sliced.length, items: sliced });
  } catch (e) {
    res.status(502).json({ error: 'top100 lookup failed: ' + String(e.message || e) });
  }
});

// ---- tokenized stocks (xStocks via DexScreener; Solana + Base where indexed) ----
const XSTOCKS_TICKERS = ['AAPLx','TSLAx','NVDAx','AMZNx','GOOGLx','METAx','MSFTx','AMDx','NFLXx','COINx','MSTRx','SPYx'];

async function xstockQuote(symbol, chain) {
  try {
    const d = await fetchMaybeXml(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(symbol)}`, 8000);
    const pairs = (d.pairs || []).filter(p => !chain || chain === 'all' || p.chainId === chain);
    if (!pairs.length) return { symbol, found: false };
    const p = pairs.sort((a, b) => (b.volume?.h24 || 0) - (a.volume?.h24 || 0))[0];
    return {
      symbol: p.baseToken?.symbol || symbol, underlying: symbol.replace(/x$/, ''),
      chain: p.chainId, dex: p.dexId, price_usd: p.priceUsd,
      price_change_24h: p.priceChange?.h24, volume_24h: p.volume?.h24,
      liquidity_usd: p.liquidity?.usd, pair_address: p.pairAddress, found: true,
    };
  } catch { return { symbol, found: false }; }
}

app.get('/stocks/list', async (req, res) => {
  const chain = (req.query.chain || 'solana').trim().toLowerCase();
  const results = await Promise.all(XSTOCKS_TICKERS.map(t => xstockQuote(t, chain)));
  const found = results.filter(r => r.found);
  res.json({ chain, source: 'dexscreener-xstocks', count: found.length, stocks: found, note: chain === 'robinhood' ? 'Robinhood Chain not yet indexed by public aggregators' : null });
});

app.get('/stocks/price', async (req, res) => {
  const symbol = (req.query.symbol || '').trim();
  if (!symbol) return res.status(400).json({ error: 'missing ?symbol= e.g. AAPLx' });
  const chain = (req.query.chain || 'all').trim().toLowerCase();
  res.json(await xstockQuote(symbol, chain));
});

// ---- meme coin data (free upstream APIs: GeckoTerminal + DexScreener) ----
app.get('/meme/trending', async (req, res) => {
  const chain = (req.query.chain || 'solana').trim().toLowerCase();
  try {
    const d = await fetchMaybeXml(`https://api.geckoterminal.com/api/v2/networks/${encodeURIComponent(chain)}/trending_pools`, 10000);
    const items = (d.data || []).slice(0, 10).map(p => {
      const a = p.attributes || {};
      return { name: a.name, address: a.address, price_usd: a.base_token_price_usd, price_change_24h: a.price_change_percentage?.h24, volume_24h: a.volume_usd?.h24, liquidity_usd: a.reserve_in_usd, txns_24h_buys: a.transactions?.h24?.buys, txns_24h_sells: a.transactions?.h24?.sells };
    });
    res.json({ chain, source: 'geckoterminal-trending', items });
  } catch (e) {
    res.status(502).json({ error: 'trending lookup failed: ' + String(e.message || e) });
  }
});

app.get('/meme/new', async (req, res) => {
  const chain = (req.query.chain || 'all').trim().toLowerCase();
  try {
    const d = await fetchMaybeXml(`https://api.dexscreener.com/token-profiles/latest/v1`, 10000);
    const items = (Array.isArray(d) ? d : []).filter(t => chain === 'all' || t.chainId === chain).slice(0, 10)
      .map(t => ({ chain: t.chainId, address: t.tokenAddress, description: t.description, url: t.url }));
    res.json({ chain, source: 'dexscreener-new', items });
  } catch (e) {
    res.status(502).json({ error: 'new tokens lookup failed: ' + String(e.message || e) });
  }
});

app.get('/meme/token', async (req, res) => {
  const address = (req.query.address || '').trim();
  if (!address) return res.status(400).json({ error: 'missing ?address= token mint address' });
  try {
    const d = await fetchMaybeXml(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`, 10000);
    const pairs = (d.pairs || []).slice(0, 5).map(p => ({
      dex: p.dexId, chain: p.chainId, price_usd: p.priceUsd,
      volume_24h: p.volume?.h24, liquidity_usd: p.liquidity?.usd,
      price_change_24h: p.priceChange?.h24, url: p.url,
    }));
    if (!pairs.length) return res.json({ address, found: false });
    res.json({ address, found: true, pairs });
  } catch (e) {
    res.status(502).json({ error: 'token lookup failed: ' + String(e.message || e) });
  }
});

// ---- public data search proxies (free upstream APIs, zero marginal cost) ----
const SEARCH_UA = { 'User-Agent': 'x402-utility-api/1.2 (contact: ctiernan21@gmail.com)' };

async function fetchMaybeXml(url, timeoutMs = 10000, headers = {}) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ct = r.headers.get('content-type') || '';
      return ct.includes('xml') ? await r.text() : await r.json();
    } catch (e) {
      lastErr = e;
      if (i < 2) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr;
}

function searchHandler(source, buildUrl, mapFn, headers = {}) {
  return async (req, res) => {
    const q = (req.query.q || req.query.package || '').trim();
    if (!q) return res.status(400).json({ error: 'missing ?q= query' });
    try {
      const d = await fetchMaybeXml(buildUrl(q), 10000, headers);
      res.json({ query: q, source, items: mapFn(d, q) });
    } catch (e) {
      res.status(502).json({ error: `${source} lookup failed: ` + String(e.message || e) });
    }
  };
}

app.get('/search/npm', searchHandler('npm',
  q => `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=5`,
  d => (d.objects || []).map(o => ({ name: o.package.name, version: o.package.version, description: o.package.description }))
));

app.get('/search/wikipedia', searchHandler('wikipedia',
  q => `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=5&origin=*`,
  d => (d.query?.search || []).map(s => ({ title: s.title, snippet: (s.snippet || '').replace(/<[^>]+>/g, '') }))
));

app.get('/search/arxiv', searchHandler('arxiv',
  q => `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&max_results=5`,
  xml => [...String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
    const e = m[1];
    const t = (re) => ((e.match(re) || [])[1] || '').trim().replace(/\s+/g, ' ') || null;
    return { title: t(/<title>([\s\S]*?)<\/title>/), id: t(/<id>([\s\S]*?)<\/id>/), published: t(/<published>([\s\S]*?)<\/published>/), summary: (t(/<summary>([\s\S]*?)<\/summary>/) || '').slice(0, 300) };
  })
));

app.get('/search/sec', searchHandler('sec-edgar',
  q => `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(q)}`,
  d => (d.hits?.hits || []).slice(0, 5).map(h => ({ form: h._source?.form, filed: h._source?.file_date, accession: h._id }))
, SEARCH_UA));

app.get('/search/hn', searchHandler('hackernews',
  q => `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=5`,
  d => (d.hits || []).map(h => ({ title: h.title, url: h.url, points: h.points, comments: h.num_comments }))
));

app.get('/search/geo', searchHandler('openstreetmap',
  q => `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=5`,
  d => (Array.isArray(d) ? d : []).map(p => ({ name: p.display_name, lat: p.lat, lon: p.lon }))
, SEARCH_UA));

app.get('/lookup/pypi', searchHandler('pypi',
  q => `https://pypi.org/pypi/${encodeURIComponent(q)}/json`,
  (d) => [{ name: d.info?.name, version: d.info?.version, summary: d.info?.summary }]
));

app.get('/search/fda', searchHandler('openfda',
  q => `https://api.fda.gov/drug/label.json?search=${encodeURIComponent(q)}&limit=3`,
  d => (d.results || []).map(r => ({ brand: r.openfda?.brand_name?.[0] || null, generic: r.openfda?.generic_name?.[0] || null, manufacturer: r.openfda?.manufacturer_name?.[0] || null }))
));

// ---- GitHub search proxy (free upstream API, zero marginal cost) ----
const GH_SEARCH_TYPES = new Set(['repositories', 'code', 'users', 'issues']);
app.get('/search/github', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'missing ?q= search query' });
  let type = (req.query.type || 'repositories').toLowerCase();
  if (type === 'repos') type = 'repositories';
  if (!GH_SEARCH_TYPES.has(type)) {
    return res.status(400).json({ error: 'type must be one of repositories, code, users, issues' });
  }
  let perPage = parseInt(req.query.per_page, 10);
  if (!Number.isFinite(perPage) || perPage < 1) perPage = 5;
  perPage = Math.min(perPage, 20);
  try {
    const d = await fetchJson(
      `https://api.github.com/search/${type}?q=${encodeURIComponent(q)}&per_page=${perPage}`,
      10000
    );
    const items = (d.items || []).map(it => ({
      name: it.full_name || it.name || it.login,
      url: it.html_url,
      description: it.description || null,
      stars: it.stargazers_count ?? null,
      updated: it.updated_at || null,
    }));
    res.json({ query: q, type, total_count: d.total_count, returned: items.length, items });
  } catch (e) {
    res.status(502).json({ error: 'GitHub search failed: ' + String(e.message || e) });
  }
});

// ---- web scraper -> markdown (Node port of trafilatura logic) ----
const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
const SCRAPE_UA = { 'User-Agent': 'x402-scraper/1.0 (contact: ctiernan21@gmail.com)' };

function isPublicUrl(target) {
  try {
    const u = new URL(target);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    // block localhost / private / metadata endpoints without DNS lookup
    if (h === 'localhost' || h.endsWith('.local') || h === 'metadata.google.internal') return false;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(h)) return false;
    if (h === '169.254.169.254') return false; // cloud metadata
    return true;
  } catch { return false; }
}

async function scrapeHandler(req, res) {
  const target = (req.query.url || '').trim();
  if (!target) return res.status(400).json({ error: 'missing ?url=' });
  if (!isPublicUrl(target)) return res.status(400).json({ error: 'URL must be a public http(s) address' });
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    let html;
    try {
      const r = await fetch(target, { signal: ctrl.signal, headers: SCRAPE_UA, redirect: 'follow' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      html = await r.text();
    } finally { clearTimeout(t); }
    // extract readable content (readability) then convert to markdown (turndown)
    const doc = new JSDOM(html, { url: target });
    const reader = new Readability(doc.window.document);
    const article = reader.parse();
    if (!article || !article.content) {
      return res.status(422).json({ error: 'Failed to extract readable content from the page.' });
    }
    const markdown = turndown.turndown(article.content).trim();
    if (!markdown) return res.status(422).json({ error: 'Page had no extractable text.' });
    res.json({
      source_url: target,
      title: article.title || null,
      content_length: markdown.length,
      markdown: markdown.slice(0, 50000), // cap response size
    });
  } catch (e) {
    res.status(502).json({ error: 'Scrape failed: ' + String(e.message || e) });
  }
}
app.get('/scrape', scrapeHandler);
app.get('/web/read', scrapeHandler);

// ---- whale watch: recent Solana swaps via Helius (premium tier) ----
function isValidSolanaAddress(addr) {
  // 32-byte Solana addresses encode to 32-44 base58 characters
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

// ---- prediction-market pack + token holders (added Oct 26, 2026) ----
function pmEventMap(e) {
  return { title: e.title, slug: e.slug, volume: e.volume, volume24hr: e.volume24hr, markets: (e.markets || []).slice(0, 5).map(m => ({ subject: m.groupItemTitle ?? null, q: m.question, outcomes: asArr(m.outcomes), yes: asArr(m.outcomePrices)[0], no: asArr(m.outcomePrices)[1] })) };
}
function kalshiEventMap(e) {
  return { title: e.title, sub: e.sub_title, series: e.series_ticker, markets: (e.markets || []).slice(0, 4).map(m => ({ outcome: m.yes_sub_title, last: m.last_price_dollars, yes_bid: m.yes_bid_dollars, yes_ask: m.yes_ask_dollars, volume: m.volume_fp, close: m.close_time })) };
}
async function kalshiEvents(series, limit) {
  const d = await fetchJson(`https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${encodeURIComponent(series)}&status=open&with_nested_markets=true&limit=${limit}`);
  return (d.events || []).map(kalshiEventMap);
}
app.get('/kalshi/elections', async (req, res) => {
  try {
    const limit = num(req.query.limit, 5, 1, 20);
    const [party, loseMaj] = await Promise.all([kalshiEvents('KXPRESPARTY', limit), kalshiEvents('KXLOSEMAJORITY', limit)]);
    res.json({ note: 'Kalshi US election markets: 2028 presidential party winner + House-majority series. For any other Kalshi series use /politics/kalshi?series=TICKER.', events: [...party, ...loseMaj] });
  } catch (e) { res.status(502).json({ error: 'kalshi/elections failed: ' + String(e.message || e) }); }
});
app.get('/polymarket/elections', async (req, res) => {
  try {
    const limit = num(req.query.limit, 10, 1, 25);
    const tags = ['elections', '2026-midterms', 'midterms', 'house'];
    const pages = await Promise.all(tags.map(t => fetchJson(`https://gamma-api.polymarket.com/events?tag_slug=${t}&closed=false&active=true&limit=25`).catch(() => [])));
    const seen = new Map();
    for (const ev of pages.flat()) if (ev && ev.id && !seen.has(ev.id)) seen.set(ev.id, ev);
    const out = [...seen.values()].sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, limit).map(pmEventMap);
    res.json(out);
  } catch (e) { res.status(502).json({ error: 'polymarket/elections failed: ' + String(e.message || e) }); }
});
app.get('/predict/trending', async (req, res) => {
  try {
    const pm = await fetchJson('https://gamma-api.polymarket.com/events?closed=false&active=true&order=volume24hr&ascending=false&limit=12').catch(() => []);
    const [pres, fed] = await Promise.all([kalshiEvents('KXPRESPARTY', 3), kalshiEvents('KXFEDEND', 3)]);
    const pmList = (Array.isArray(pm) ? pm : []).map(e => ({ venue: 'polymarket', ...pmEventMap(e) }));
    const kList = [...pres, ...fed].map(e => ({ venue: 'kalshi', ...e }));
    res.json({ trending: [...pmList, ...kList] });
  } catch (e) { res.status(502).json({ error: 'predict/trending failed: ' + String(e.message || e) }); }
});
app.get('/predict/search', async (req, res) => {
  const qRaw = (req.query.q || '').toString().trim();
  if (!qRaw) return res.status(400).json({ error: 'missing ?q= parameter' });
  try {
    const tokens = qRaw.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2);
    const score = title => tokens.reduce((s, t) => s + (String(title || '').toLowerCase().includes(t) ? 1 : 0), 0);
    const pmPages = await Promise.all(['politics', 'elections'].map(t => fetchJson(`https://gamma-api.polymarket.com/events?tag_slug=${t}&closed=false&active=true&limit=50`).catch(() => [])));
    const pmHits = pmPages.flat().filter(e => score(e.title) > 0).sort((a, b) => score(b.title) - score(a.title) || (b.volume || 0) - (a.volume || 0)).slice(0, 8).map(pmEventMap);
    const seriesList = await fetchJson('https://api.elections.kalshi.com/trade-api/v2/series?category=Elections').catch(() => ({ series: [] }));
    const hitSeries = (seriesList.series || []).filter(s => score(s.title) > 0 || tokens.some(t => String(s.ticker || '').toLowerCase().includes(t))).slice(0, 3);
    const kEvents = [];
    for (const s of hitSeries) { const ev = await kalshiEvents(s.ticker, 3).catch(() => []); kEvents.push(...ev); }
    res.json({ query: qRaw, polymarket: pmHits, kalshi: kEvents.slice(0, 9) });
  } catch (e) { res.status(502).json({ error: 'predict/search failed: ' + String(e.message || e) }); }
});
// Question-type + subject gating for cross-venue pairing: a pair counts only
// when BOTH venues ask the same KIND of question about the SAME subject.
// (The Oct 26 build paired a Polymarket nominee market with a Kalshi
// party-winner market on shared words alone - a fake 44pt "gap".)
function qTypeOf(text) {
  const t = String(text || '').toLowerCase();
  if (/nominee|nomination/.test(t)) return 'nominee';
  if (/house/.test(t) && /majority|control/.test(t)) return 'house-control';
  if (/senate/.test(t) && /majority|control/.test(t)) return 'senate-control';
  if (/federal reserve|\bfed\b|interest rate/.test(t)) return 'fed';
  if (/president/.test(t)) return 'president';
  if (/election/.test(t)) return 'election';
  return 'other';
}
function subjectKeyOf(text) {
  const t = String(text || '').toLowerCase();
  if (/democrat/.test(t)) return 'party:DEM';
  if (/republican|\bgop\b/.test(t)) return 'party:REP';
  const words = t.replace(/[^a-z ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !['the', 'party', 'winner', 'win', 'wins', 'for', 'and'].includes(w));
  return words.length ? 'name:' + words[words.length - 1] : null;
}
function typeCompatible(a, b) {
  if (a === b) return true;
  const presPair = new Set(['president', 'election']);
  return presPair.has(a) && presPair.has(b);
}
function tSigOf(text) {
  const t = String(text || '').toLowerCase();
  const before = /\bbefore\b/.test(t), after = /\bafter\b/.test(t);
  if (before && !after) return 'before';
  if (after && !before) return 'after';
  return 'none';
}
// Election year named in a title/question, or null. Same-subject pairs from
// different election years (2028 Polymarket vs 2032 Kalshi) are fake gaps.
function yearOf(text) {
  const m = String(text || '').match(/\b(20\d{2})\b/);
  return m ? m[1] : null;
}
async function predictPairs() {
  const pmRaw = await fetchJson('https://gamma-api.polymarket.com/events?tag_slug=politics&closed=false&active=true&limit=40&order=volume&ascending=false').catch(() => []);
  // PayAPI fix (Dec 2, 2026): the only Polymarket party-winner event
  // ("Which party wins 2028 US Presidential Election?", id 33228, ~$3.0M
  // volume) sits below the top-40 politics cutoff, so the politics fetch
  // alone pairs nothing and /predict/spread returns empty matched_pairs.
  // Fetch it by slug and merge it in; the slug lookup is deterministic,
  // unlike the tag listing whose order drifts.
  const pmParty = await fetchJson('https://gamma-api.polymarket.com/events?slug=which-party-wins-2028-us-presidential-election').catch(() => []);
  const pmById = new Map();
  for (const e of [...(Array.isArray(pmRaw) ? pmRaw : []), ...(Array.isArray(pmParty) ? pmParty : [])]) if (e && e.id != null && !pmById.has(e.id)) pmById.set(e.id, e);
  const pm = [...pmById.values()];
  const kEv = [];
  for (const s of ['KXPRESPARTY', 'KXFEDEND', 'KXLOSEMAJORITY']) { const ev = await kalshiEvents(s, 6).catch(() => []); kEv.push(...ev); }
  const kMkts = [];
  for (const e of kEv) for (const m of (e.markets || [])) {
    const mid = m.yes_bid != null && m.yes_ask != null ? (Number(m.yes_bid) + Number(m.yes_ask)) / 2 : Number(m.last);
    if (!Number.isFinite(mid)) continue;
    kMkts.push({ label: `${e.title} - ${m.outcome || ''}`, type: qTypeOf(`${e.title} ${m.outcome || ''}`), key: subjectKeyOf(m.outcome || ''), tsig: tSigOf(e.title), year: yearOf(`${e.title} ${m.outcome || ''}`), price: mid });
  }
  const pairs = [];
  for (const e of (Array.isArray(pm) ? pm : [])) {
    for (const m of (e.markets || []).slice(0, 10)) {
      const price = Number(asArr(m.outcomePrices)[0]);
      if (!Number.isFinite(price)) continue;
      const subject = m.groupItemTitle || m.question || '';
      const type = qTypeOf(`${e.title} ${m.question || ''}`);
      const key = subjectKeyOf(subject);
      const tsig = tSigOf(`${e.title} ${m.question || ''}`);
      const year = yearOf(`${e.title} ${m.question || ''}`);
      if (!key) continue;
      for (const k of kMkts) {
        if (k.key !== key || !typeCompatible(type, k.type)) continue;
        if (tsig !== 'none' && k.tsig !== 'none' && tsig !== k.tsig) continue;
        if (year && k.year && year !== k.year) continue;
        pairs.push({ polymarket_event: e.title, polymarket_market: m.question || subject, subject, kalshi_market: k.label, polymarket_yes: price, kalshi_yes: k.price, gap_points: Math.round(Math.abs(price - k.price) * 1000) / 10, gap_bps: Math.round(Math.abs(price - k.price) * 10000) });
      }
    }
  }
  pairs.sort((a, b) => b.gap_bps - a.gap_bps);
  return pairs;
}
app.get('/predict/spread', async (req, res) => {
  try {
    const pairs = await predictPairs();
    res.json({ matched_pairs: pairs.slice(0, 10), note: 'Cross-venue pairs require the same question type AND the same outcome subject on both venues - nominee markets never pair with party-winner markets. Gap is the price difference in percentage points and basis points.' });
  } catch (e) { res.status(502).json({ error: 'predict/spread failed: ' + String(e.message || e) }); }
});
async function marketBriefData() {
    const coins = ['BTC', 'ETH', 'SOL'];
    const [fng, trend, pairs, ...stats] = await Promise.all([
      fetchJson('https://api.alternative.me/fng/?limit=1').catch(() => null),
      fetchJson('https://gamma-api.polymarket.com/events?closed=false&active=true&order=volume24hr&ascending=false&limit=5').catch(() => []),
      predictPairs().catch(() => []),
      ...coins.map(c => fetchJson(`https://api.exchange.coinbase.com/products/${c}-USD/stats`).catch(() => null)),
    ]);
    const crypto = coins.map((c, i) => {
      const s = stats[i];
      if (!s || !Number.isFinite(Number(s.last))) return { symbol: c, price_usd: null, change_24h_pct: null };
      const open = Number(s.open), last = Number(s.last);
      return { symbol: c, price_usd: last, change_24h_pct: open ? Math.round((last / open - 1) * 10000) / 100 : null };
    });
    const f = fng && fng.data && fng.data[0] ? { value: Number(fng.data[0].value), classification: fng.data[0].value_classification } : null;
    const trending = (Array.isArray(trend) ? trend : []).map(e => ({ title: e.title, yes: Number(asArr((e.markets || [])[0]?.outcomePrices)[0]) || null, volume24hr: e.volume24hr || null }));
    return { as_of: new Date().toISOString(), fear_greed: f, crypto, trending_predictions: trending, top_cross_venue_gap: pairs[0] || null, note: 'One-call market brief: BTC/ETH/SOL spot + 24h change (Coinbase), Crypto Fear & Greed index, top trending prediction markets by 24h volume (Polymarket), and the widest verified cross-venue prediction-market gap (Kalshi vs Polymarket, same question type + subject only).' };
}
app.get('/market/brief', async (req, res) => {
  try { res.json(await marketBriefData()); }
  catch (e) { res.status(502).json({ error: 'market/brief failed: ' + String(e.message || e) }); }
});

async function expiringSoonData(hoursIn, limitIn) {
    const hours = num(hoursIn, 48, 1, 168);
    const limit = num(limitIn, 20, 1, 50);
    const now = Date.now();
    const horizon = now + hours * 3600 * 1000;
    const out = [];
    const pm = await fetchJson('https://gamma-api.polymarket.com/events?closed=false&active=true&order=volume&ascending=false&limit=100').catch(() => []);
    for (const e of (Array.isArray(pm) ? pm : [])) {
      for (const m of (e.markets || []).slice(0, 10)) {
        const close = m.endDate || e.endDate;
        const ts = close ? Date.parse(close) : NaN;
        if (!Number.isFinite(ts) || ts < now || ts > horizon) continue;
        const yes = Number(asArr(m.outcomePrices)[0]);
        if (!Number.isFinite(yes)) continue;
        out.push({ venue: 'polymarket', event: e.title, market: m.question || e.title, subject: m.groupItemTitle || null, yes, close_time: new Date(ts).toISOString(), hours_to_close: Math.round((ts - now) / 360000) / 10, volume: Number(m.volume || e.volume || 0), near_boundary: yes <= 0.05 || yes >= 0.95 });
      }
    }
    const seriesList = ['KXNBAGAME', 'KXNHLGAME', 'KXNFLGAME', 'KXMLBGAME', 'KXPRESPARTY', 'KXFEDEND', 'KXLOSEMAJORITY'];
    for (const s of seriesList) {
      const evs = await kalshiEvents(s, 10).catch(() => []);
      for (const e of evs) for (const m of (e.markets || [])) {
        const ts = m.close ? Date.parse(m.close) : NaN;
        if (!Number.isFinite(ts) || ts < now || ts > horizon) continue;
        const yes = m.yes_bid != null && m.yes_ask != null ? (Number(m.yes_bid) + Number(m.yes_ask)) / 2 : Number(m.last);
        if (!Number.isFinite(yes)) continue;
        out.push({ venue: 'kalshi', event: e.title, market: `${e.title} - ${m.outcome || ''}`, subject: m.outcome || null, yes, close_time: new Date(ts).toISOString(), hours_to_close: Math.round((ts - now) / 360000) / 10, volume: Number(m.volume || 0), near_boundary: yes <= 0.05 || yes >= 0.95 });
      }
    }
    out.sort((a, b) => a.hours_to_close - b.hours_to_close);
    return { window_hours: hours, count: out.length, expiring: out.slice(0, limit), note: 'Prediction markets closing inside the window, soonest first. near_boundary flags contracts priced at or above 0.95 or at or below 0.05 - the zone resolution-focused agents watch.' };
}
app.get('/markets/expiring-soon', async (req, res) => {
  try { res.json(await expiringSoonData(req.query.hours, req.query.limit)); }
  catch (e) { res.status(502).json({ error: 'markets/expiring-soon failed: ' + String(e.message || e) }); }
});

async function topicBriefData(qRaw) {
    const tokens = qRaw.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2);
    const score = title => tokens.reduce((s, t) => s + (String(title || '').toLowerCase().includes(t) ? 1 : 0), 0);
    const pmPages = await Promise.all(['politics', 'elections'].map(t => fetchJson(`https://gamma-api.polymarket.com/events?tag_slug=${t}&closed=false&active=true&limit=50`).catch(() => [])));
    const pmHits = pmPages.flat().filter(e => score(e.title) > 0).sort((a, b) => score(b.title) - score(a.title) || (b.volume || 0) - (a.volume || 0)).slice(0, 3)
      .map(e => ({ title: e.title, yes: Number(asArr((e.markets || [])[0]?.outcomePrices)[0]) || null, volume: e.volume || null }));
    const seriesList = await fetchJson('https://api.elections.kalshi.com/trade-api/v2/series?category=Elections').catch(() => ({ series: [] }));
    const hitSeries = (seriesList.series || []).filter(s => score(s.title) > 0 || tokens.some(t => String(s.ticker || '').toLowerCase().includes(t))).slice(0, 2);
    const kHits = [];
    for (const s of hitSeries) {
      const ev = await kalshiEvents(s.ticker, 2).catch(() => []);
      for (const e of ev) { const m0 = (e.markets || [])[0]; kHits.push({ title: e.title, series: e.series, top_outcome: m0 ? m0.outcome : null, yes: m0 ? Number(m0.last) || null : null }); }
    }
    let company = null;
    try {
      const tickers = await fetchUpstreamCached('https://www.sec.gov/files/company_tickers.json', 3600000, 12000, { 'User-Agent': 'SpreadPaywallAPI research admin@workspace-x402-paywall.onrender.com' });
      const rows = Object.values(tickers || {});
      const qu = qRaw.toUpperCase();
      const hit = rows.find(r => r.ticker === qu) || (tokens.length ? rows.find(r => String(r.title || '').toLowerCase().includes(tokens.join(' '))) : null);
      if (hit) company = { ticker: hit.ticker, name: hit.title, cik: hit.cik_str, filings_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${hit.cik_str}&type=&dateb=&owner=include&count=10` };
    } catch { company = null; }
    const coinMap = { btc: 'BTC', bitcoin: 'BTC', eth: 'ETH', ethereum: 'ETH', sol: 'SOL', solana: 'SOL' };
    const coin = coinMap[qRaw.toLowerCase()] || null;
    let crypto = null;
    if (coin) { const s = await fetchJson(`https://api.coinbase.com/v2/prices/${coin}-USD/spot`).catch(() => null); if (s && s.data) crypto = { symbol: coin, price_usd: Number(s.data.amount) }; }
    let context = null;
    try {
      const w = await fetchJson(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&format=json&titles=${encodeURIComponent(qRaw)}&redirects=1`).catch(() => null);
      const pages = w && w.query && w.query.pages ? Object.values(w.query.pages) : [];
      if (pages[0] && pages[0].extract) context = String(pages[0].extract).slice(0, 600);
    } catch { context = null; }
    return { topic: qRaw, as_of: new Date().toISOString(), prediction_markets: { polymarket: pmHits, kalshi: kHits.slice(0, 4) }, company, crypto, context, note: 'One-call topic brief: live prediction-market prices for the topic on both venues, the SEC EDGAR company record when the topic is a listed company, a spot price when the topic is a major crypto asset, and a short encyclopedia context. Sections are null or empty when the topic has no match in that source.' };
}
app.get('/brief/topic', async (req, res) => {
  const qRaw = (req.query.q || '').toString().trim();
  if (!qRaw) return res.status(400).json({ error: 'missing ?q= parameter' });
  try { res.json(await topicBriefData(qRaw)); }
  catch (e) { res.status(502).json({ error: 'brief/topic failed: ' + String(e.message || e) }); }
});

app.get('/brief/full', async (req, res) => {
  const qRaw = (req.query.q || '').toString().trim();
  if (!qRaw) return res.status(400).json({ error: 'missing ?q= parameter' });
  try {
    const [topic, market, spread, expiring] = await Promise.all([
      topicBriefData(qRaw).catch(() => null),
      marketBriefData().catch(() => null),
      latestSpread(1000).catch(() => null),
      expiringSoonData(48, 20).catch(() => null),
    ]);
    res.json({ bundle: 'full', topic: qRaw, as_of: new Date().toISOString(), price_usd: 0.05, standalone_total_usd: 0.09, components: { topic_brief: topic, market_brief: market, sol_spread: spread, markets_expiring_soon: expiring }, note: 'One-call bundle: the topic brief, the market brief, the live SOL CEX/DEX spread snapshot, and prediction markets expiring within 48 hours. A component is null when its source was unreachable; the rest of the bundle still returns. Bought separately the four calls cost $0.09; the bundle is $0.05 for the single call.' });
  } catch (e) { res.status(502).json({ error: 'brief/full failed: ' + String(e.message || e) }); }
});
app.get('/brief/pack', async (req, res) => {
  const qRaw = (req.query.q || '').toString().trim();
  if (!qRaw) return res.status(400).json({ error: 'missing ?q= parameter' });
  try {
    const [topic, expiring, spread] = await Promise.all([
      topicBriefData(qRaw).catch(() => null),
      expiringSoonData(48, 20).catch(() => null),
      latestSpread(1000).catch(() => null),
    ]);
    res.json({ pack: 'mid', topic: qRaw, as_of: new Date().toISOString(), price_usd: 0.025, standalone_total_usd: 0.07, components: { topic_brief: topic, markets_expiring_soon: expiring, sol_spread: spread }, note: 'Mid-tier pack: the topic brief, prediction markets expiring within 48 hours, and the live SOL CEX/DEX spread snapshot. A component is null when its source was unreachable; the rest of the pack still returns. Bought separately the three calls cost $0.07; the pack is $0.025 for the single call.' });
  } catch (e) { res.status(502).json({ error: 'brief/pack failed: ' + String(e.message || e) }); }
});
// ---- agent portfolio generator + trade/portfolio analysis (Coinbase candles, keyless) ----
const CB_UA = { 'User-Agent': 'x402-master-api/1.0 (contact: ctiernan21@gmail.com)' };
// Coinbase Exchange candles: [time, low, high, open, close, volume], newest first -> chronological
async function coinbaseCandles(product, granularitySec, count) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - granularitySec * count;
  const url = `https://api.exchange.coinbase.com/products/${product}/candles?granularity=${granularitySec}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
  const rows = await fetchUpstream(url, 12000, CB_UA);
  if (!Array.isArray(rows) || !rows.length) throw new Error(`no candles for ${product}`);
  return rows.map(r => ({ t: r[0], low: Number(r[1]), high: Number(r[2]), open: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) })).sort((a, b) => a.t - b.t);
}
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}
function logRetVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  return rets.length >= 2 ? stdev(rets) : null;
}
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;

const PORTFOLIO_TEMPLATES = { conservative: 0.30, balanced: 0.70, aggressive: 0.95 }; // risky-sleeve share
async function portfolioGenerateData(risk, amount) {
  const riskyShare = PORTFOLIO_TEMPLATES[risk];
  const universe = ['BTC', 'ETH', 'SOL'];
  const notes = [];
  const fetched = await Promise.all(universe.map(async (sym) => {
    try {
      const candles = await coinbaseCandles(`${sym}-USD`, 3600, 168); // ~7d hourly
      const closes = candles.map(c => c.close);
      const vol = logRetVol(closes);
      const spot = closes[closes.length - 1];
      if (!Number.isFinite(spot) || spot <= 0 || !vol || vol <= 0) throw new Error('bad candle data');
      return { asset: sym, spot_price: spot, vol_7d_hourly: vol };
    } catch { return null; }
  }));
  const ok = fetched.filter(Boolean);
  universe.forEach((sym, i) => { if (!fetched[i]) notes.push(`${sym} price/volatility fetch failed - excluded from the risky sleeve; its template share stays in USDC.`); });
  if (!ok.length) throw new Error('all price fetches failed');
  const invSum = ok.reduce((s, r) => s + 1 / r.vol_7d_hourly, 0);
  const allocations = ok.map(r => {
    const weight = riskyShare * 100 * (1 / r.vol_7d_hourly) / invSum;
    return { asset: r.asset, weight_pct: r2(weight), amount_usd: r2(amount * weight / 100), spot_price: r4(r.spot_price), vol_7d_hourly: Math.round(r.vol_7d_hourly * 1e6) / 1e6 };
  });
  const riskyWeight = allocations.reduce((s, a) => s + a.weight_pct, 0);
  const usdcWeight = r2(100 - riskyWeight);
  allocations.push({ asset: 'USDC', weight_pct: usdcWeight, amount_usd: r2(amount * usdcWeight / 100), spot_price: 1, vol_7d_hourly: 0 });
  // absorb rounding dust in the largest allocation so weights total exactly 100
  const total = allocations.reduce((s, a) => s + a.weight_pct, 0);
  if (Math.abs(total - 100) >= 0.005) {
    const big = allocations.reduce((a, b) => (b.weight_pct > a.weight_pct ? b : a));
    big.weight_pct = r2(big.weight_pct + (100 - total));
    big.amount_usd = r2(amount * big.weight_pct / 100);
  }
  notes.push('Rebalance when any allocation drifts more than 5 percentage points from its target weight, or monthly, whichever comes first.');
  notes.push('Mechanical generator, not financial advice.');
  return { price_usd: 0.05, risk, amount, generated_at: new Date().toISOString(), allocations, method: 'inverse-volatility weighting within risk template; 7d hourly realized vol', notes };
}
app.get('/portfolio/generate', async (req, res) => {
  const risk = (req.query.risk || 'balanced').toString().trim().toLowerCase();
  if (!PORTFOLIO_TEMPLATES[risk]) return res.status(400).json({ error: 'invalid ?risk= - use conservative, balanced or aggressive' });
  let amount = parseFloat(req.query.amount);
  if (!Number.isFinite(amount) || amount <= 0) amount = 1000;
  try { res.json(await portfolioGenerateData(risk, amount)); }
  catch (e) { res.status(502).json({ error: 'portfolio/generate failed: ' + String(e.message || e) }); }
});

async function tradeAnalyzeData(symbol) {
  const product = `${symbol}-USD`;
  let c15, c1h;
  try {
    [c15, c1h] = await Promise.all([coinbaseCandles(product, 900, 96), coinbaseCandles(product, 3600, 48)]);
  } catch (e) { const err = new Error(`no Coinbase USD pair for ${symbol}`); err.noProduct = true; throw err; }
  const last = c15[c15.length - 1].close;
  const high = Math.max(...c15.map(c => c.high));
  const low = Math.min(...c15.map(c => c.low));
  const rangePos = high > low ? (last - low) / (high - low) * 100 : 50;
  const closes = c1h.map(c => c.close);
  const n = closes.length;
  const yMean = closes.reduce((a, b) => a + b, 0) / n;
  const xMean = (n - 1) / 2;
  let sNum = 0, sDen = 0;
  for (let i = 0; i < n; i++) { sNum += (i - xMean) * (closes[i] - yMean); sDen += (i - xMean) * (i - xMean); }
  const slopePerHour = sDen ? sNum / sDen : 0;
  const trendPctPerDay = yMean ? slopePerHour * 24 / yMean * 100 : 0;
  // OU half-life: regress hourly change on lagged deviation from the mean (AR(1) form)
  let sxy = 0, sxx = 0;
  for (let i = 1; i < n; i++) { const x = closes[i - 1] - yMean; sxy += x * (closes[i] - closes[i - 1]); sxx += x * x; }
  const beta = sxx ? sxy / sxx : 0;
  const halfLife = beta < 0 ? -Math.log(2) / beta : null;
  const momentum4h = n > 4 ? (closes[n - 1] / closes[n - 5] - 1) * 100 : null;
  let verdict;
  if (last >= high) verdict = 'breakout_watch';
  else if (rangePos >= 75) verdict = 'range_top_avoid_long';
  else if (rangePos <= 25 && halfLife !== null && Math.abs(trendPctPerDay) <= 1.5) verdict = 'range_long_zone';
  else verdict = 'mid_range_no_edge';
  const hlTxt = halfLife !== null ? `a ${r2(halfLife)}h mean-reversion half-life` : 'no measurable mean reversion';
  const verdictTxt = {
    range_long_zone: 'the mechanical range-long zone: lower range, mean-reverting, no strong trend',
    range_top_avoid_long: 'the top of the range: mechanical rules say avoid chasing longs here',
    breakout_watch: 'price is closing at the 24h high: breakout watch, not a range trade',
    mid_range_no_edge: 'mid-range with no mechanical edge from these rules',
  }[verdict];
  const summary = `${symbol} at ${r4(last)} sits at ${r2(rangePos)}% of its 24h range (${r4(low)}-${r4(high)}), trend ${r2(trendPctPerDay)}%/day, 4h momentum ${momentum4h === null ? 'n/a' : r2(momentum4h) + '%'}, ${hlTxt} - verdict: ${verdictTxt}. Mechanical analysis, not financial advice.`;
  return { price_usd: 0.025, symbol, generated_at: new Date().toISOString(), last_price: r4(last), range_24h: { low: r4(low), high: r4(high) }, range_position_pct: r2(rangePos), trend_pct_per_day: r2(trendPctPerDay), ou_half_life_hours: halfLife !== null ? r2(halfLife) : null, momentum_4h_pct: momentum4h === null ? null : r2(momentum4h), support: r4(low), resistance: r4(high), verdict, summary };
}
app.get('/trade/analyze', async (req, res) => {
  const symbol = (req.query.symbol || '').toString().trim().toUpperCase();
  if (!symbol) return res.status(400).json({ error: 'missing ?symbol= parameter (e.g. ?symbol=ETH)' });
  if (!/^[A-Z0-9]{1,15}$/.test(symbol)) return res.status(400).json({ error: 'invalid ?symbol= - use an uppercase ticker like ETH, BTC, SOL, AERO or MORPHO' });
  try { res.json(await tradeAnalyzeData(symbol)); }
  catch (e) {
    if (e.noProduct) return res.status(400).json({ error: `${symbol} has no Coinbase-listed USD pair - this endpoint needs a Coinbase-listed USD pair (e.g. ETH, BTC, SOL, AERO, MORPHO)` });
    res.status(502).json({ error: 'trade/analyze failed: ' + String(e.message || e) });
  }
});

const HIGH_VOL_DAILY = 0.03; // 30d daily-return stdev above this counts as high-volatility (~57% annualized)
// US-stock pricing for /portfolio/analyze: multi-source chain (all keyless,
// unofficial, no SLA). Sources are tried in order until one returns a price
// plus ~30d of daily closes: Yahoo chart query1, Yahoo chart query2, Nasdaq
// API (info for price, historical for closes - its /chart endpoint is
// intraday-only and cannot feed the vol calc), Stooq CSV. No single source is
// reliable from cloud-server egress (Yahoo throttles datacenter IPs, Stooq
// serves a JS bot-challenge), so redundancy is the fix. Successes are cached
// 120s per symbol; total failures are cached only 30s so a transient block
// does not poison the full window. When every source fails, the thrown error
// carries .sourceErrors = { yahoo1, yahoo2, nasdaq, stooq } with a short
// failure class per source (http_<status>, timeout, conn_reset, dns,
// challenge, no_data, network) so responses can self-diagnose.
const STOCK_BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', Accept: 'application/json, text/plain, */*' };
const _stockCache = new Map();
function _noData(msg) { const e = new Error(msg); e.tag = 'no_data'; return e; }
function _srcErr(e) {
  if (!e) return 'error';
  if (e.tag) return e.tag;
  const m = /^HTTP (\d{3})/.exec(e.message || '');
  if (m) return 'http_' + m[1];
  if (e.name === 'AbortError') return 'timeout';
  const code = (e.cause && e.cause.code) || '';
  if (code === 'ECONNRESET') return 'conn_reset';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'conn_refused';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
  return 'network';
}
async function _yahooChart(host, sym) {
  const url = `https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=1mo&interval=1d`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const d = await fetchUpstream(url, 12000, CB_UA);
      const result = d && d.chart && Array.isArray(d.chart.result) ? d.chart.result[0] : null;
      if (!result) throw _noData('yahoo: no result');
      const meta = result.meta || {};
      const closes = ((result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || []).filter(v => Number.isFinite(v) && v > 0);
      const price = Number(meta.regularMarketPrice);
      if (!Number.isFinite(price) || price <= 0 || closes.length < 2) throw _noData('yahoo: no price data');
      return { price, closes };
    } catch (e) {
      lastErr = e;
      if (e.tag === 'no_data' || /^HTTP 404/.test(e.message || '')) break;
      if (attempt === 0) await new Promise(r => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}
async function _nasdaqStockData(sym) {
  const q = encodeURIComponent(sym);
  const info = await fetchUpstream(`https://api.nasdaq.com/api/quote/${q}/info?assetclass=stocks`, 12000, STOCK_BROWSER_HEADERS);
  const pd = info && info.data && info.data.primaryData;
  const price = pd ? Number(String(pd.lastSalePrice || '').replace(/[$,]/g, '')) : NaN;
  if (!Number.isFinite(price) || price <= 0) throw _noData('nasdaq: no price');
  const from = new Date(Date.now() - 45 * 86400000);
  const fd = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
  const hist = await fetchUpstream(`https://api.nasdaq.com/api/quote/${q}/historical?assetclass=stocks&fromdate=${fd}&limit=9999`, 12000, STOCK_BROWSER_HEADERS);
  const rows = hist && hist.data && hist.data.tradesTable && Array.isArray(hist.data.tradesTable.rows) ? hist.data.tradesTable.rows : [];
  const closes = rows.map(r => Number(String((r && r.close) || '').replace(/[$,]/g, ''))).filter(v => Number.isFinite(v) && v > 0).reverse();
  if (closes.length < 2) throw _noData('nasdaq: no history');
  return { price, closes };
}
async function _stooqStockData(sym) {
  const csv = await fetchUpstream(`https://stooq.com/q/d/l/?s=${encodeURIComponent(sym.toLowerCase())}.us&i=d`, 12000, CB_UA);
  if (typeof csv !== 'string' || !/^Date,Open,High,Low,Close/.test(csv.trim())) { const e = new Error('stooq: bot challenge'); e.tag = 'challenge'; throw e; }
  const lines = csv.trim().split(/\r?\n/);
  const closes = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    const close = parseFloat(parts[4]);
    if (parts.length >= 5 && Number.isFinite(close) && close > 0) closes.push(close);
  }
  if (closes.length < 2) throw _noData('stooq: no data');
  return { price: closes[closes.length - 1], closes };
}
async function stockDataMulti(sym) {
  const now = Date.now();
  const hit = _stockCache.get(sym);
  if (hit && hit.d && now - hit.t < 120000) return hit.d;
  if (hit && hit.errs && now - hit.t < 30000) { const e = new Error('all stock sources failed (cached)'); e.sourceErrors = hit.errs; throw e; }
  const errors = {};
  const sources = [
    ['yahoo1', () => _yahooChart('query1.finance.yahoo.com', sym)],
    ['yahoo2', () => _yahooChart('query2.finance.yahoo.com', sym)],
    ['nasdaq', () => _nasdaqStockData(sym)],
    ['stooq', () => _stooqStockData(sym)],
  ];
  for (const [name, fn] of sources) {
    try {
      const d = await fn();
      _stockCache.set(sym, { t: Date.now(), d });
      if (_stockCache.size > 200) _stockCache.delete(_stockCache.keys().next().value);
      return d;
    } catch (e) { errors[name] = _srcErr(e); }
  }
  _stockCache.set(sym, { t: Date.now(), errs: errors });
  if (_stockCache.size > 200) _stockCache.delete(_stockCache.keys().next().value);
  const e = new Error('all stock sources failed');
  e.sourceErrors = errors;
  throw e;
}
async function priceHolding(sym) {
  if (sym === 'USDC' || sym === 'CASH' || sym === 'USD') return { price: 1, kind: 'stable', vol30d: 0 };
  try { // crypto first: Coinbase spot
    const s = await fetchJson(`https://api.coinbase.com/v2/prices/${sym}-USD/spot`);
    const price = Number(s && s.data && s.data.amount);
    if (Number.isFinite(price) && price > 0) {
      let vol = null;
      try { const c = await coinbaseCandles(`${sym}-USD`, 86400, 31); vol = logRetVol(c.map(x => x.close)); } catch { /* vol optional */ }
      return { price, kind: 'crypto', vol30d: vol };
    }
  } catch { /* fall through to stocks */ }
  try { // US stock: multi-source chain (Yahoo query1/query2, Nasdaq API, Stooq CSV)
    const s = await stockDataMulti(sym);
    return { price: s.price, kind: 'stock', vol30d: logRetVol(s.closes.slice(-31)) };
  } catch (e) { // unpriced - carry the per-source failure map for self-diagnosis
    return { unpriced: true, sourceErrors: e.sourceErrors || null };
  }
}
async function portfolioAnalyzeData(pairs) {
  const notes = [];
  const priced = await Promise.all(pairs.map(async ({ symbol, amount }) => {
    const p = await priceHolding(symbol);
    if (!p || p.unpriced) { notes.push(`${symbol}: could not be priced (no Coinbase USD pair and no Yahoo/Nasdaq/Stooq listing) - excluded from totals and weights.`); const entry = { symbol, amount, price_usd: null, value_usd: null, weight_pct: null, kind: 'unpriced', vol_30d_daily: null }; if (p && p.sourceErrors) entry.source_errors = p.sourceErrors; return entry; }
    return { symbol, amount, price_usd: r4(p.price), value_usd: r2(amount * p.price), weight_pct: null, kind: p.kind, vol_30d_daily: p.vol30d === null ? null : Math.round(p.vol30d * 1e6) / 1e6 };
  }));
  const total = priced.reduce((s, h) => s + (h.value_usd || 0), 0);
  for (const h of priced) if (h.value_usd !== null && total > 0) h.weight_pct = r2(h.value_usd / total * 100);
  const pctOf = (kind) => total > 0 ? r2(priced.filter(h => h.kind === kind).reduce((s, h) => s + (h.value_usd || 0), 0) / total * 100) : 0;
  const stablePct = pctOf('stable'), cryptoPct = pctOf('crypto'), stockPct = pctOf('stock');
  const largest = priced.filter(h => h.weight_pct !== null).sort((a, b) => b.weight_pct - a.weight_pct)[0] || null;
  // value-weighted mean of per-asset daily vols over assets that have one (perfect-correlation assumption)
  let volWeightSum = 0, portVol = 0, volCovered = false;
  for (const h of priced) {
    if (h.vol_30d_daily !== null && h.weight_pct !== null) { portVol += h.vol_30d_daily * h.weight_pct / 100; volWeightSum += h.weight_pct / 100; volCovered = true; }
  }
  const portfolioVol = volCovered && volWeightSum > 0 ? Math.round((portVol / volWeightSum) * 1e6) / 1e6 : null;
  const highVol = priced.find(h => h.vol_30d_daily !== null && h.vol_30d_daily > HIGH_VOL_DAILY && (h.weight_pct || 0) > 25);
  const flags = {
    single_asset_over_60pct: !!largest && largest.weight_pct > 60,
    no_stable_sleeve: total > 0 && stablePct < 5,
    high_vol_asset_over_25pct: !!highVol,
  };
  const activeFlags = Object.entries(flags).filter(([, v]) => v).map(([k]) => k);
  if (highVol) notes.push(`${highVol.symbol} is a high-volatility asset (30d daily vol ${highVol.vol_30d_daily} > ${HIGH_VOL_DAILY} threshold) carrying ${highVol.weight_pct}% of the portfolio.`);
  if (activeFlags.length) notes.push(`Flags: ${activeFlags.join(', ')}.`);
  notes.push('Portfolio volatility is the value-weighted average of per-asset 30d daily-return volatility; correlations are ignored (perfect-correlation assumption), so treat it as an upper-bound estimate, not a diversified-portfolio forecast.');
  const summary = `Portfolio worth $${total.toLocaleString('en-US')}: ${cryptoPct}% crypto, ${stockPct}% stocks, ${stablePct}% stable${largest ? `; largest position ${largest.symbol} at ${largest.weight_pct}%` : ''}${portfolioVol !== null ? `; value-weighted 30d daily volatility ${portfolioVol}` : ''}${activeFlags.length ? `; flags: ${activeFlags.join(', ')}` : '; no concentration flags'}. Mechanical analysis, not financial advice.`;
  return { price_usd: 0.05, generated_at: new Date().toISOString(), holdings: priced, total_value_usd: r2(total), stable_pct: stablePct, crypto_pct: cryptoPct, stock_pct: stockPct, largest_position: largest ? { symbol: largest.symbol, weight_pct: largest.weight_pct } : null, portfolio_vol_30d_daily: portfolioVol, vol_method: 'value-weighted average of per-asset stdev of daily log returns over the last ~30 days; correlations ignored (perfect-correlation assumption)', flags, summary, notes };
}
app.get('/portfolio/analyze', async (req, res) => {
  const raw = (req.query.holdings || '').toString().trim();
  if (!raw) return res.status(400).json({ error: 'missing ?holdings= parameter - expected format: SYMBOL:AMOUNT pairs, e.g. ?holdings=BTC:0.5,ETH:10,SOL:100,AAPL:25' });
  const pairs = [];
  for (const part of raw.split(',')) {
    const m = part.trim().match(/^([A-Za-z0-9.\-]{1,12}):(\d+(?:\.\d+)?)$/);
    if (!m) return res.status(400).json({ error: `malformed holding "${part.trim()}" - expected format: SYMBOL:AMOUNT pairs, e.g. ?holdings=BTC:0.5,ETH:10,SOL:100,AAPL:25` });
    const amount = parseFloat(m[2]);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: `invalid amount in holding "${part.trim()}" - amounts must be positive numbers` });
    pairs.push({ symbol: m[1].toUpperCase(), amount });
  }
  try { res.json(await portfolioAnalyzeData(pairs)); }
  catch (e) { res.status(502).json({ error: 'portfolio/analyze failed: ' + String(e.message || e) }); }
});
app.get('/solana/token-holders', async (req, res) => {
  const mint = (req.query.mint || '').toString().trim();
  if (!mint || mint.length < 32 || mint.length > 44) return res.status(400).json({ error: 'missing or invalid ?mint= parameter (Solana token mint address)' });
  if (!HELIUS_API_KEY) return res.status(503).json({ error: 'token-holders not configured (missing Helius API key)' });
  try {
    const rpc = async (method, params) => {
      const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || method + ' failed');
      return j.result;
    };
    const [supply, largest] = await Promise.all([rpc('getTokenSupply', [mint]), rpc('getTokenLargestAccounts', [mint])]);
    const total = supply?.value?.uiAmount || 0;
    const holders = (largest?.value || []).map(h => ({ address: h.address, amount: h.uiAmount, pct: total > 0 ? Math.round((h.uiAmount / total) * 10000) / 100 : null }));
    const top10 = holders.slice(0, 10).reduce((s, h) => s + (h.pct || 0), 0);
    const top20 = holders.reduce((s, h) => s + (h.pct || 0), 0);
    res.json({ mint, supply: total, decimals: supply?.value?.decimals, top_holders: holders, top10_pct: Math.round(top10 * 100) / 100, top20_pct: Math.round(top20 * 100) / 100 });
  } catch (e) { res.status(502).json({ error: 'solana/token-holders failed: ' + String(e.message || e) }); }
});
app.get('/whale-watch', async (req, res) => {
  const wallet = (req.query.wallet || '').trim();
  if (!wallet) return res.status(400).json({ error: 'missing ?wallet= Solana address' });
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'invalid Solana wallet address' });
  if (!HELIUS_API_KEY) return res.status(503).json({ error: 'whale-watch not configured (missing Helius API key)' });
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 5;
  limit = Math.min(limit, 20);
  try {
    const url = `https://api.helius.xyz/v1/wallet/${wallet}/history?api-key=${HELIUS_API_KEY}&type=SWAP&limit=${limit}`;
    const txs = await fetchUpstreamRetry(url, 15000);
    if (!Array.isArray(txs)) throw new Error('unexpected Helius response');
    const recent_swaps = txs.map(tx => ({
      timestamp: tx.timestamp ?? null,
      signature: tx.signature ?? null,
      action: tx.description ?? null,
      network_fee: tx.fee ?? null,
    }));
    res.json({ target_whale: wallet, returned: recent_swaps.length, recent_swaps });
  } catch (e) {
    res.status(502).json({ error: 'Whale lookup failed: ' + String(e.message || e) });
  }
});

// ---- 1. Solana token audit via RugCheck ----
app.get('/solana/audit', async (req, res) => {
  const token = (req.query.token || '').trim();
  if (!token) return res.status(400).json({ error: 'missing ?token= mint address' });
  if (!isValidSolanaAddress(token)) return res.status(400).json({ error: 'invalid Solana mint address' });
  try {
    const d = await fetchUpstreamRetry(`https://api.rugcheck.xyz/v1/tokens/${token}/report/summary`, 15000);
    const risks = [];
    if (d.mintAuthority && d.mintAuthority !== 'None') risks.push('mint authority not revoked');
    if (d.freezeAuthority && d.freezeAuthority !== 'None') risks.push('freeze authority enabled');
    if (d.topHolders && Array.isArray(d.topHolders)) {
      const topPct = d.topHolders.slice(0, 5).reduce((s, h) => s + (h.pct || 0), 0);
      if (topPct > 50) risks.push(`top 5 holders own ${topPct.toFixed(1)}% of supply`);
    }
    if (d.rugged) risks.push('flagged as rugged');
    if (Array.isArray(d.risks)) d.risks.forEach(r => risks.push(r.name || r.description || String(r)));
    res.json({
      token,
      risk_score: d.score ?? d.riskScore ?? null,
      risk_level: d.riskLevel ?? d.risk ?? null,
      risks: [...new Set(risks)],
    });
  } catch (e) {
    res.status(502).json({ error: 'Token audit failed: ' + String(e.message || e) });
  }
});

// ---- Token verdict (added Nov 18, 2026) ----
// The product shape proven by the Bazaar's #1 Data & feeds seller (AX1
// Console, $53k/30d on one endpoint): token address in -> grade, score,
// one-line verdict, roast and live market metrics out, plus a shareable
// card image. Metrics come from DexScreener (the same source /meme/token
// already uses); the grade is a transparent scoring model over liquidity,
// volume, pool age, market cap, price action and buy/sell pressure.
// === TOKEN VERDICT BEGIN ===
const verdictCache = new Map(); // key: chain:address -> { at, value }
async function verdictFetchJson(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'spread-paywall/1.0', Accept: 'application/json' } });
    if (!r.ok) throw new Error('upstream ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
function verdictFmtUsd(n) {
  if (n == null || !isFinite(n)) return 'n/a';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'k';
  return '$' + n.toFixed(2);
}
async function computeTokenVerdict(address, chain) {
  const key = chain + ':' + address.toLowerCase();
  const hit = verdictCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return { ...hit.value, from_cache: true };
  const d = await verdictFetchJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`);
  const allPairs = Array.isArray(d && d.pairs) ? d.pairs : [];
  const chainPairs = allPairs.filter(p => (p.chainId || '').toLowerCase() === chain);
  if (!chainPairs.length) return null;
  const addrLc = address.toLowerCase();
  // Prefer pairs where the token is the BASE token: in quote-side pairs the
  // price/liquidity describe the other asset (USDC/WETH sit on the quote
  // side of half the market and would grade the wrong token).
  const basePairs = chainPairs.filter(p => (p.baseToken && (p.baseToken.address || '').toLowerCase()) === addrLc);
  const pairs = basePairs.length ? basePairs : chainPairs;
  let name = null, symbol = null;
  for (const p of pairs) {
    const side = (p.baseToken && (p.baseToken.address || '').toLowerCase() === addrLc) ? p.baseToken
      : (p.quoteToken && (p.quoteToken.address || '').toLowerCase() === addrLc) ? p.quoteToken : null;
    if (side) { name = side.name || name; symbol = side.symbol || symbol; if (name && symbol) break; }
  }
  const main = pairs.reduce((a, b) => (((b.liquidity || {}).usd || 0) > ((a.liquidity || {}).usd || 0) ? b : a), pairs[0]);
  const liquidityUsd = pairs.reduce((s, p) => s + (((p.liquidity || {}).usd) || 0), 0);
  const volume24 = pairs.reduce((s, p) => s + (((p.volume || {}).h24) || 0), 0);
  const buys24 = pairs.reduce((s, p) => s + ((((p.txns || {}).h24 || {}).buys) || 0), 0);
  const sells24 = pairs.reduce((s, p) => s + ((((p.txns || {}).h24 || {}).sells) || 0), 0);
  const priceUsd = main.priceUsd != null ? Number(main.priceUsd) : null;
  const change24 = main.priceChange && main.priceChange.h24 != null ? Number(main.priceChange.h24) : null;
  const mcap = main.marketCap != null ? Number(main.marketCap) : (main.fdv != null ? Number(main.fdv) : null);
  const createdList = pairs.map(p => p.pairCreatedAt || Infinity).filter(x => isFinite(x));
  const createdAt = createdList.length ? Math.min(...createdList) : Infinity;
  const ageDays = isFinite(createdAt) ? (Date.now() - createdAt) / 86400000 : null;
  // ---- scoring model (starts at 50) ----
  let score = 50;
  const risks = [];
  if (liquidityUsd >= 1e6) score += 20; else if (liquidityUsd >= 250e3) score += 14;
  else if (liquidityUsd >= 5e4) score += 8; else if (liquidityUsd >= 1e4) score += 2;
  else if (liquidityUsd >= 1e3) { score -= 8; risks.push(`thin liquidity (${verdictFmtUsd(liquidityUsd)} across all pools) - one mid-size sell moves the price`); }
  else { score -= 18; risks.push(`almost no liquidity (${verdictFmtUsd(liquidityUsd)}) - exit may be impossible at size`); }
  if (liquidityUsd > 0) {
    const vl = volume24 / liquidityUsd;
    if (vl >= 0.05 && vl <= 3) score += 8;
    else if (vl > 3) { score -= 4; risks.push('24h volume is over 3x the liquidity pool - churn pattern, not steady demand'); }
    else { score -= 10; risks.push('volume is nearly dead versus liquidity - nobody is trading this'); }
  }
  if (ageDays != null) {
    if (ageDays >= 180) score += 12; else if (ageDays >= 30) score += 8; else if (ageDays >= 7) score += 3;
    else if (ageDays < 1) { score -= 12; risks.push('the main pool is under 24 hours old - maximum rug window'); }
    else risks.push(`the main pool is only ${ageDays.toFixed(1)} days old - no track record yet`);
  }
  if (mcap != null) {
    if (mcap >= 1e8) score += 8; else if (mcap >= 1e7) score += 5; else if (mcap >= 1e6) score += 2;
    else if (mcap < 1e5) { score -= 6; risks.push(`micro market cap (${verdictFmtUsd(mcap)}) - a single wallet can paint this chart`); }
  }
  if (change24 != null) {
    if (Math.abs(change24) > 80) { score -= 8; risks.push(`violent 24h move (${change24.toFixed(0)}%) - that is a candle, not a trend`); }
    else if (change24 <= -40) { score -= 6; risks.push(`down ${Math.abs(change24).toFixed(0)}% in 24h - catching a falling knife`); }
    else if (Math.abs(change24) <= 20) score += 4;
  }
  const txns24 = buys24 + sells24;
  if (txns24 >= 20 && sells24 > 0) {
    const ratio = buys24 / sells24;
    if (ratio >= 1.2) score += 4;
    else if (ratio <= 0.6) { score -= 6; risks.push(`sellers outnumber buyers ${(1 / Math.max(ratio, 0.01)).toFixed(1)} to 1 over 24h - distribution, not accumulation`); }
  }
  if (pairs.length >= 3) score += 3;
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 85 ? 'APEX' : score >= 70 ? 'SOLID' : score >= 50 ? 'MID' : score >= 30 ? 'RISKY' : 'DUMP';
  const seed = [...address].reduce((s, c) => s + c.charCodeAt(0), 0);
  const pick = arr => arr[seed % arr.length];
  const sym = symbol || 'this token';
  const oneLiners = {
    APEX: [`${sym} is as clean as on-chain gets: deep liquidity, real volume, seasoned pool.`, `Textbook ${sym}: the rare token where the boring metrics are all good.`],
    SOLID: [`${sym} checks out: liquid, traded, and old enough to have survived something.`, `A grown-up token profile for ${sym} - no fireworks, no trapdoors showing.`],
    MID: [`${sym} is a mixed bag: tradable, but nothing here forces a yes.`, `Middle of the road for ${sym} - the metrics argue with each other.`],
    RISKY: [`${sym} has real markets and real problems in roughly equal measure.`, `Handle ${sym} like it is hot: some signal, several warnings.`],
    DUMP: [`${sym} screens like a trap: thin, young, or one-sided - sometimes all three.`, `The numbers on ${sym} are the kind that precede a very quiet chart.`],
  };
  const one_liner = pick(oneLiners[grade]);
  let roast;
  if (risks.length) roast = risks[0].charAt(0).toUpperCase() + risks[0].slice(1) + '.';
  else if (grade === 'APEX' || grade === 'SOLID') roast = `Hard to roast ${sym}: ${verdictFmtUsd(liquidityUsd)} of liquidity and ${txns24} trades in the last day is what healthy actually looks like.`;
  else roast = `Nothing fatal on ${sym}, but nothing here would survive a serious question either.`;
  const metric = (k, label, value, unit, avail = 'live') => ({ key: k, label, value, unit, availability: avail });
  const metrics = [
    metric('price_usd', 'Price', priceUsd, 'USD', priceUsd == null ? 'unavailable' : 'live'),
    metric('liquidity_usd', 'Liquidity (all pools)', Math.round(liquidityUsd), 'USD'),
    metric('volume_24h_usd', 'Volume 24h', Math.round(volume24), 'USD'),
    metric('market_cap_usd', 'Market cap', mcap != null ? Math.round(mcap) : null, 'USD', mcap == null ? 'unavailable' : 'live'),
    metric('pair_age_days', 'Main pool age', ageDays != null ? +ageDays.toFixed(1) : null, 'days', ageDays == null ? 'unavailable' : 'live'),
    metric('txns_24h', 'Transactions 24h', txns24, 'count'),
    metric('buy_sell_ratio', 'Buy/sell ratio 24h', sells24 > 0 ? +(buys24 / sells24).toFixed(2) : null, 'ratio', sells24 > 0 ? 'live' : 'unavailable'),
    metric('price_change_24h_pct', 'Price change 24h', change24, '%', change24 == null ? 'unavailable' : 'live'),
    metric('dex_pairs', 'DEX pairs', pairs.length, 'count'),
    metric('holders', 'Holder count', null, 'count', 'unavailable'),
  ];
  const value = {
    token: { address, chain, name, symbol },
    grade, score, one_liner, roast, metrics, risks,
    disclaimer: 'Entertainment, not financial advice.',
    generated_at: new Date().toISOString(),
    from_cache: false,
  };
  verdictCache.set(key, { at: Date.now(), value });
  if (verdictCache.size > 500) { const first = verdictCache.keys().next().value; verdictCache.delete(first); }
  return value;
}
function verdictXmlEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function verdictCardSvg(v) {
  const colors = { APEX: '#16a34a', SOLID: '#65a30d', MID: '#d97706', RISKY: '#ea580c', DUMP: '#dc2626' };
  const c = colors[v.grade] || '#666666';
  const sym = verdictXmlEsc(v.token.symbol || 'TOKEN');
  const name = verdictXmlEsc(v.token.name || '');
  const one = verdictXmlEsc(v.one_liner);
  const one1 = one.length > 58 ? one.slice(0, 58) : one;
  const one2 = one.length > 58 ? one.slice(58, 116) : '';
  const m = Object.fromEntries(v.metrics.map(x => [x.key, x.value]));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="340" viewBox="0 0 600 340">
<rect width="600" height="340" rx="16" fill="#0b0f14"/>
<rect x="0" y="0" width="600" height="10" fill="${c}"/>
<text x="36" y="72" font-family="Verdana, sans-serif" font-size="30" font-weight="bold" fill="#ffffff">${sym}</text>
<text x="36" y="100" font-family="Verdana, sans-serif" font-size="15" fill="#9aa4ad">${name} - ${verdictXmlEsc(v.token.chain)}</text>
<text x="36" y="180" font-family="Verdana, sans-serif" font-size="64" font-weight="bold" fill="${c}">${v.grade}</text>
<text x="36" y="216" font-family="Verdana, sans-serif" font-size="17" fill="#e5e7eb">score ${v.score}/100</text>
<text x="36" y="256" font-family="Verdana, sans-serif" font-size="14" fill="#cbd5e1">${one1}</text>
<text x="36" y="278" font-family="Verdana, sans-serif" font-size="14" fill="#cbd5e1">${one2}</text>
<text x="36" y="316" font-family="Verdana, sans-serif" font-size="13" fill="#9aa4ad">price ${m.price_usd != null ? '$' + m.price_usd : 'n/a'} - liquidity ${verdictFmtUsd(m.liquidity_usd)} - volume 24h ${verdictFmtUsd(m.volume_24h_usd)}</text>
</svg>`;
}
// === TOKEN VERDICT END ===

// === AI CHAT BEGIN ===
// OpenAI-shaped chat completions over the same keyless Pollinations GET
// upstream that powers /ai/ask. Pure functions + one fetch; no secrets.
// The upstream anonymous tier currently serves a single model
// (openai-fast, GPT-OSS 20B - verified against /models). Every requested
// model name maps to it and the response reports it honestly.
const CHAT_MODELS = { 'openai-fast': 'openai-fast' };
function chatModel(name) {
  const k = String(name || 'openai-fast').toLowerCase().trim();
  return CHAT_MODELS[k] || 'openai-fast';
}
function chatFlatten(body) {
  let msgs = [];
  if (body && Array.isArray(body.messages)) msgs = body.messages;
  else if (body && typeof body.prompt === 'string') msgs = [{ role: 'user', content: body.prompt }];
  else if (body && typeof body.q === 'string') msgs = [{ role: 'user', content: body.q }];
  const parts = [];
  for (const m of msgs) {
    if (!m || typeof m.content !== 'string') continue;
    const role = String(m.role || 'user').toLowerCase();
    const c = m.content.trim();
    if (!c) continue;
    if (role === 'system') parts.push('Instructions: ' + c);
    else if (role === 'assistant') parts.push('Assistant: ' + c);
    else parts.push('User: ' + c);
  }
  let prompt = parts.join('\n\n');
  if (parts.length > 1) prompt += '\n\nAssistant:';
  // Cap the flattened prompt so the upstream GET URL stays sane:
  // keep the head (instructions) and the tail (latest turns).
  if (prompt.length > 6000) {
    prompt = prompt.slice(0, 1500) + '\n\n[...earlier conversation trimmed...]\n\n' + prompt.slice(-4300);
  }
  return prompt;
}
async function chatComplete(body, fetchFn) {
  const prompt = chatFlatten(body || {});
  if (!prompt) { const e = new Error('messages or prompt required'); e.status = 400; throw e; }
  const model = chatModel(body && body.model);
  const url = 'https://text.pollinations.ai/' + encodeURIComponent(prompt) + '?model=' + encodeURIComponent(model);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 1600 * attempt));
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 30000);
      const r = await fetchFn(url, { signal: ctrl.signal, headers: { 'User-Agent': 'spread-paywall-api/1.0' } });
      clearTimeout(t);
      if (!r.ok) { lastErr = new Error('upstream HTTP ' + r.status); continue; }
      const text = await r.text();
      const answer = String(text || '').trim();
      if (!answer) { lastErr = new Error('upstream returned empty'); continue; }
      const est = s => Math.max(1, Math.round(s.length / 4));
      return {
        id: 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: est(prompt), completion_tokens: est(answer), total_tokens: est(prompt) + est(answer) },
      };
    } catch (e) { lastErr = e; }
  }
  const e = new Error('chat upstream failed: ' + (lastErr ? lastErr.message : 'unknown'));
  e.status = 502; throw e;
}
// === AI CHAT END ===

async function aiChatHandler(body, res) {
  try {
    const out = await chatComplete(body, fetch);
    res.json(out);
  } catch (e) {
    res.status(e.status || 502).json({ error: { message: String((e && e.message) || e), type: e.status === 400 ? 'invalid_request_error' : 'upstream_error' } });
  }
}
app.post('/ai/chat/completions', express.json({ limit: '64kb' }), async (req, res) => {
  await aiChatHandler(req.body || {}, res);
});
app.use('/ai/chat/completions', (err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: { message: 'invalid JSON body', type: 'invalid_request_error' } });
  next(err);
});
app.get('/ai/chat', async (req, res) => {
  await aiChatHandler({ prompt: req.query.prompt || req.query.q || '', model: req.query.model || '' }, res);
});

app.get('/token/verdict', async (req, res) => {
  const address = (req.query.address || req.query.token || '').trim();
  if (!address) return res.status(400).json({ error: 'missing ?address= token contract address' });
  const isEvm = /^0x[0-9a-fA-F]{40}$/.test(address);
  if (!isEvm && !isValidSolanaAddress(address)) return res.status(400).json({ error: 'invalid token address (expected a 0x EVM contract or a Solana mint)' });
  const chain = ((req.query.chain || '').toLowerCase()) || (isEvm ? 'base' : 'solana');
  try {
    const v = await computeTokenVerdict(address, chain);
    if (!v) return res.status(404).json({ error: 'no live DEX market data found for this token on ' + chain });
    res.json({ ...v, card_url: `${req.protocol}://${req.get('host')}/token/verdict/card?address=${encodeURIComponent(address)}&chain=${chain}` });
  } catch (e) {
    res.status(502).json({ error: 'verdict failed: ' + String(e.message || e) });
  }
});

// Free shareable verdict card (SVG image). Buyers share it; the full metrics
// table and risk flags stay behind the paid /token/verdict call.
app.get('/token/verdict/card', async (req, res) => {
  const address = (req.query.address || '').trim();
  if (!address) return res.status(400).type('text').send('missing ?address=');
  const isEvm = /^0x[0-9a-fA-F]{40}$/.test(address);
  const chain = ((req.query.chain || '').toLowerCase()) || (isEvm ? 'base' : 'solana');
  try {
    const v = await computeTokenVerdict(address, chain);
    if (!v) return res.status(404).type('text').send('no live market data for this token');
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.send(verdictCardSvg(v));
  } catch (e) {
    res.status(502).type('text').send('card failed');
  }
});

// ---- General web search (added Nov 18, 2026) ----
// The other half of the #1 Scraping & extraction product (OneShot): agents
// search first, then read pages with /scrape. Source note: Bing's public
// results page is the only keyless general-search source that answers from
// a datacenter - DuckDuckGo (lite + html), Mojeek, Yahoo and Brave were all
// tested Nov 18 and are captcha-walled or JS-only. One retry on failure;
// a parse that finds nothing returns 502, never invented results.
// === WEB SEARCH BEGIN ===
function wsDecodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)));
}
function wsCleanText(html) {
  return wsDecodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function wsDecodeBingUrl(href) {
  const h = wsDecodeEntities(href || '');
  const m = h.match(/[?&]u=([^&]+)/);
  if (m && m[1].startsWith('a1')) {
    let s = m[1].slice(2);
    s += '='.repeat((4 - (s.length % 4)) % 4);
    try {
      const dec = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      if (/^https?:\/\//.test(dec)) return dec;
    } catch { /* fall through to the raw href */ }
  }
  return h;
}
function wsParseBing(html, limit) {
  const blocks = String(html || '').match(/<li class="b_algo"[\s\S]*?<\/li>/g) || [];
  const out = [];
  const seen = new Set();
  for (const b of blocks) {
    const a = b.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const url = wsDecodeBingUrl(a[1]);
    if (!/^https?:\/\//.test(url) || /bing\.com|microsoft\.com/.test(url) || seen.has(url)) continue;
    seen.add(url);
    const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    out.push({ title: wsCleanText(a[2]), url, description: p ? wsCleanText(p[1]) : '' });
    if (out.length >= limit) break;
  }
  return out;
}
async function webSearchFetch(q, limit) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=20&setlang=en-US`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (!r.ok) throw new Error('search upstream HTTP ' + r.status);
      const html = await r.text();
      const results = wsParseBing(html, limit);
      if (results.length) return results;
      lastErr = new Error('search upstream returned no parseable results');
    } catch (e) {
      lastErr = e;
    } finally { clearTimeout(t); }
  }
  throw lastErr || new Error('search failed');
}
// === WEB SEARCH END ===
app.get('/search/web', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'missing ?q= search query' });
  const limit = Math.max(1, Math.min(10, parseInt(req.query.limit, 10) || 5));
  try {
    const results = await webSearchFetch(q, limit);
    res.json({ query: q, source: 'bing', count: results.length, results });
  } catch (e) {
    res.status(502).json({ error: 'web search failed: ' + String(e.message || e) });
  }
});

// ---- 2. Wallet portfolio snapshot via Helius DAS ----
app.get('/wallet/portfolio', async (req, res) => {
  const wallet = (req.query.wallet || '').trim();
  if (!wallet) return res.status(400).json({ error: 'missing ?wallet= Solana address' });
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'invalid Solana wallet address' });
  if (!HELIUS_API_KEY) return res.status(503).json({ error: 'portfolio not configured (missing Helius API key)' });
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    let d;
    try {
      const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'portfolio',
          method: 'searchAssets',
          params: { ownerAddress: wallet, tokenType: 'fungible', displayOptions: { showNativeBalance: true } },
        }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      d = await r.json();
    } finally { clearTimeout(t); }
    if (d.error) throw new Error(d.error.message || 'Helius RPC error');
    const result = d.result || {};
    const items = result.items || [];
    const tokens = items.map(it => ({
      mint: it.id, symbol: it.content?.metadata?.symbol || null,
      name: it.content?.metadata?.name || null,
      balance: it.token_info?.balance ?? null, decimals: it.token_info?.decimals ?? null,
    }));
    const native = result.nativeBalance || {};
    res.json({
      wallet,
      sol_balance: native.sol ?? (native.lamports != null ? native.lamports / 1e9 : null),
      sol_balance_lamports: native.lamports ?? null,
      token_count: tokens.length,
      tokens,
    });
  } catch (e) {
    res.status(502).json({ error: 'Portfolio lookup failed: ' + String(e.message || e) });
  }
});

// ---- 3. PDF to text extractor ----
app.get('/scrape/pdf', async (req, res) => {
  const target = (req.query.url || '').trim();
  if (!target) return res.status(400).json({ error: 'missing ?url=' });
  if (!isPublicUrl(target)) return res.status(400).json({ error: 'URL must be a public http(s) address' });
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    let buf;
    try {
      const r = await fetch(target, { signal: ctrl.signal, headers: SCRAPE_UA, redirect: 'follow' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ct = r.headers.get('content-type') || '';
      if (!ct.includes('pdf') && !target.toLowerCase().endsWith('.pdf')) {
        throw new Error('URL does not appear to be a PDF');
      }
      buf = Buffer.from(await r.arrayBuffer());
    } finally { clearTimeout(t); }
    if (buf.length > 20 * 1024 * 1024) throw new Error('PDF too large (max 20MB)');
    const parser = new PDFParse({ data: buf });
    const info = await parser.getText();
    await parser.destroy();
    const text = (info.text || '').trim().slice(0, 50000);
    if (!text) return res.status(422).json({ error: 'No extractable text in PDF.' });
    res.json({ source_url: target, pages: info.numpages ?? info.total ?? null, chars: text.length, text });
  } catch (e) {
    res.status(502).json({ error: 'PDF extraction failed: ' + String(e.message || e) });
  }
});

// ---- 4. Farcaster social search via Searchcaster ----
// ---- 5. Top traders / FOMO leaderboard via Birdeye ----
// ---- 6. X (Twitter) trending tokens ----
// ---- 7. Headless browser scraper via Browserless ----
// ---- 8. On-demand SMS via Twilio ----
// ---- 10. Drive-time isochrone via OpenRouteService ----
function luhnNpiValid(npi) {
  if (!/^\d{10}$/.test(npi)) return false;
  const s = '80840' + npi;
  let total = 0;
  [...s].reverse().forEach((ch, i) => {
    let d = parseInt(ch, 10);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    total += d;
  });
  return total % 10 === 0;
}

function deaFormatValid(dea) {
  const m = /^([A-Z]{2})(\d{7})$/.exec((dea || '').toUpperCase());
  if (!m) return false;
  const d = [...m[2]].map(Number);
  return ((d[0] + d[2] + d[4]) + 2 * (d[1] + d[3] + d[5])) % 10 === d[6];
}

async function npiLookup(npi) {
  const d = await fetchJson(`https://npiregistry.cms.hhs.gov/api/?number=${npi}&version=2.1`);
  if (!d.result_count || !d.results?.length) return null;
  const r = d.results[0];
  const name = r.basic.organization_name
    || [r.basic.first_name, r.basic.last_name].filter(Boolean).join(' ') || null;
  return {
    npi: r.number,
    name,
    status: r.basic.status,
    enumeration_type: r.enumeration_type,
    taxonomies: (r.taxonomies || []).map(t => ({ code: t.code, desc: t.desc, primary: !!t.primary })),
    address: r.addresses?.[0] ? {
      line1: r.addresses[0].address_1, city: r.addresses[0].city,
      state: r.addresses[0].state, zip: r.addresses[0].postal_code, phone: r.addresses[0].telephone_number,
    } : null,
  };
}

// ---- paid verification endpoints ----
app.get('/verify/npi', async (req, res) => {
  const npi = (req.query.npi || '').trim();
  if (!luhnNpiValid(npi)) {
    return res.json({ npi, valid_format: false, registered: false, reason: 'fails NPI checksum' });
  }
  try {
    const rec = await npiLookup(npi);
    if (!rec) return res.json({ npi, valid_format: true, registered: false });
    res.json({ npi, valid_format: true, registered: true, ...rec, disclaimer: 'NPI registration does not confirm licensure or good standing.' });
  } catch (e) {
    res.status(502).json({ error: 'NPPES lookup failed: ' + String(e.message || e) });
  }
});

app.get('/verify/dea', (req, res) => {
  const dea = (req.query.dea || '').trim().toUpperCase();
  const valid = deaFormatValid(dea);
  res.json({
    dea,
    valid_format: valid,
    ...(valid ? {} : { reason: 'must be 2 letters + 7 digits passing the DEA checksum' }),
    disclaimer: 'Format validity does NOT confirm active DEA registration.',
  });
});

// Discovery: OpenAPI 3.1 document — required by x402scan for listing
// Discovery: OpenAPI 3.1 document — required by x402scan for listing
registerVerifyRoutes(app);
registerUtilsRoutes(app);
registerMasterRoutes(app);

app.get('/openapi.json', (req, res) => res.json({
  openapi: '3.1.0',
  info: {
    title: 'x402 master data API — 191 endpoints',
    version: '2.0.0',
    description: '191 pay-per-call APIs: AI text/image generation ($0.01), Polymarket odds, crypto prices, DeFi yields, FX rates, weather, IP/geo, FBI wanted, SEC tickers, clinical trials, 250M academic papers, Stack Overflow, meme-coin launchpads (pump.fun, Clanker, Four.meme, SunPump), tokenized stocks, Solana top 100, and 40+ more. $0.005/call standard. USDC on Base and Solana via x402.',
    contact: { email: 'ctiernan21@gmail.com' },
  },
  servers: [{ url: API_URL }],
  paths: {
    ...buildMasterOapiPaths(),
    ...buildVerifyOapiPaths(),
    ...buildUtilsOapiPaths(),
    '/utils/base64': {
      get: {
        operationId: 'base64Util',
        summary: 'Encodes text to base64 or decodes base64 back to text and returns the result string - payload encoding/decoding for agents without local shell tooling',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'op', in: 'query', required: false, schema: { type: 'string', enum: ['encode', 'decode'], default: 'encode' } },
          { name: 'text', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'data', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/utils/hash': {
      get: {
        operationId: 'hashUtil',
        summary: 'Computes a cryptographic hash (sha256, sha512, sha1 or md5) of input text and returns the hex digest - checksums and content fingerprinting for agents without local tooling',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'algo', in: 'query', required: false, schema: { type: 'string', enum: ['sha256', 'sha512', 'sha1', 'md5'], default: 'sha256' } },
          { name: 'text', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Hex digest', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/utils/uuid': {
      get: {
        operationId: 'uuidUtil',
        summary: 'Generates random UUID v4 values (1-100 per call) and returns them in a JSON object with the count and the uuids array - unique IDs for records, sessions and idempotency keys',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'count', in: 'query', required: false, schema: { type: 'integer', default: 1, minimum: 1, maximum: 100 } },
        ],
        responses: {
          200: { description: 'UUIDs', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/utils/ip': {
      get: {
        operationId: 'ipEcho',
        summary: 'Returns the public IP address of the caller as seen by the server - egress-IP checks for agents running behind proxies or VPNs',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'format', in: 'query', required: false, description: 'Response format', schema: { type: 'string', enum: ['json', 'text'], default: 'json' } },
        ],
        responses: {
          200: { description: 'IP', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/utils/time': {
      get: {
        operationId: 'timeUtil',
        summary: 'Returns the current server time as a Unix timestamp (seconds and milliseconds) and an ISO 8601 string - a trusted external clock for scheduling, expiry checks and log correlation',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'format', in: 'query', required: false, description: 'Response format', schema: { type: 'string', enum: ['json', 'iso', 'unix'], default: 'json' } },
        ],
        responses: {
          200: { description: 'Time', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/ping': {
      get: {
        operationId: 'ping',
        summary: 'Health check endpoint for x402 payment flow testing: returns a JSON object with service status and the current server timestamp',
        tags: ['Utilities'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        parameters: [],
        responses: {
          200: { description: 'Status', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/spread/base': {
      get: {
        operationId: 'getBaseSpread',
        summary: 'Returns a JSON object with live cross-DEX spreads on Base for a token (default WETH): prices from the top 5 Base DEXs plus the widest spread detected',
        tags: ['Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'token', in: 'query', required: false, description: 'Base token contract address (default WETH)', schema: { type: 'string' } },
          { name: 'notional', in: 'query', required: false, schema: { type: 'number', default: 1000, minimum: 1 } },
        ],
        responses: {
          200: { description: 'Base spread snapshot', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/chain/balance': {
      get: {
        operationId: 'chainBalance',
        summary: 'Returns a JSON object with the native ETH balance of a Base address',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.003000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'address', in: 'query', required: true, description: '0x Base address', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'ETH balance', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.003 USDC via x402' },
        },
      },
    },
    '/chain/erc20-balance': {
      get: {
        operationId: 'chainErc20Balance',
        summary: 'Returns a JSON object with the ERC-20 token balance of a Base address',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.003000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'address', in: 'query', required: true, description: '0x Base wallet address', schema: { type: 'string' } },
          { name: 'token', in: 'query', required: true, description: '0x ERC-20 contract address', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Token balance', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.003 USDC via x402' },
        },
      },
    },
    '/chain/block-number': {
      get: {
        operationId: 'chainBlockNumber',
        summary: 'Returns a JSON object with the current Base block number',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        responses: {
          200: { description: 'Block number', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/chain/sol-balance': {
      get: {
        operationId: 'chainSolBalance',
        summary: 'Returns a JSON object with the native SOL balance of a Solana wallet',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.003000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'wallet', in: 'query', required: true, description: 'Solana wallet address', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'SOL balance', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.003 USDC via x402' },
        },
      },
    },
    '/chain/spl-balance': {
      get: {
        operationId: 'chainSplBalance',
        summary: 'Returns a JSON object with SPL token balances for a Solana wallet and mint',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.003000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'wallet', in: 'query', required: true, description: 'Solana wallet address', schema: { type: 'string' } },
          { name: 'mint', in: 'query', required: true, description: 'SPL token mint address', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Token balances', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.003 USDC via x402' },
        },
      },
    },
    '/chain/slot': {
      get: {
        operationId: 'chainSlot',
        summary: 'Returns a JSON object with the current Solana slot',
        tags: ['Chain Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.001000' }, protocols: [{ x402: {} }] },
        responses: {
          200: { description: 'Slot', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.001 USDC via x402' },
        },
      },
    },
    '/spread': {
      get: {
        operationId: 'getSpread',
        summary: 'Live SOL prices from the top 5 centralized exchanges and top 5 Solana DEXs with the widest bid-ask spread, in gross and estimated net basis points - for arbitrage screening, price discovery and execution checks',
        tags: ['Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'notional', in: 'query', required: false, schema: { type: 'number', default: 1000, minimum: 1 } },
        ],
        responses: {
          200: { description: 'Spread snapshot', content: { 'application/json': { schema: { $ref: '#/components/schemas/Spread' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/verify/npi': {
      get: {
        operationId: 'verifyNpi',
        summary: 'Validates a 10-digit NPI number checksum and returns a JSON object with validation result plus CMS NPPES registry enrichment data',
        tags: ['Verification'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.010000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'npi', in: 'query', required: true, schema: { type: 'string', pattern: '^[0-9]{10}$' } },
        ],
        responses: {
          200: { description: 'NPI result', content: { 'application/json': { schema: { $ref: '#/components/schemas/NpiResult' } } } },
          402: { description: 'Payment Required: $0.01 USDC via x402' },
        },
      },
    },
    '/verify/dea': {
      get: {
        operationId: 'verifyDea',
        summary: 'Validates a DEA number format and checksum, returns a JSON object with validation result',
        tags: ['Verification'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'dea', in: 'query', required: true, schema: { type: 'string', pattern: '^[A-Za-z]{2}[0-9]{7}$' } },
        ],
        responses: {
          200: { description: 'DEA result', content: { 'application/json': { schema: { $ref: '#/components/schemas/DeaResult' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/npm': {
      get: {
        operationId: 'npmSearch',
        summary: 'Searches the npm registry by keyword and returns matching packages with name, version and description - dependency and library research for coding agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/wikipedia': {
      get: {
        operationId: 'wikipediaSearch',
        summary: 'Searches Wikipedia by keyword and returns matching article titles with text snippets - quick encyclopedia context for research and RAG agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/arxiv': {
      get: {
        operationId: 'arxivSearch',
        summary: 'Searches arXiv by keyword and returns matching papers with title, arXiv ID, publication date and abstract - literature lookup for research agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/sec': {
      get: {
        operationId: 'secSearch',
        summary: 'Searches SEC EDGAR full-text by keyword and returns matching filings with form type, filing date and accession number - filing discovery for finance and compliance agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/hn': {
      get: {
        operationId: 'hnSearch',
        summary: 'Searches Hacker News by keyword and returns matching stories with URL, points and comment count - tech-trend and community-signal research',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/geo': {
      get: {
        operationId: 'geoSearch',
        summary: 'Geocodes an address or place name via OpenStreetMap and returns up to 5 matches with formatted address and latitude/longitude - turn free-text locations into coordinates',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/lookup/pypi': {
      get: {
        operationId: 'pypiLookup',
        summary: 'Looks up a PyPI package by exact name and returns its current version and summary - dependency checks for Python coding agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'package', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/fda': {
      get: {
        operationId: 'fdaSearch',
        summary: 'Searches FDA drug labels (openFDA) by drug name or keyword and returns matches with brand name, generic name and manufacturer - drug-label lookup for health research agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/pump/chains': {
      get: {
        operationId: 'pumpChains',
        summary: 'Returns a JSON array of 100+ supported blockchain chain identifiers for meme token endpoints',
        tags: ['Pump.fun'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: false, description: 'Filter chains by name (e.g. solana)', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Chain list', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/pump/new': {
      get: {
        operationId: 'pumpNew',
        summary: 'Returns a JSON array of newly launched meme tokens with price and market cap data',
        tags: ['Pump.fun'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'chain', in: 'query', required: false, description: 'solana, base, bsc, tron (default solana)', schema: { type: 'string', default: 'solana' } },
          { name: 'limit', in: 'query', required: false, description: 'How many (default 10)', schema: { type: 'integer', default: 10, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/pump/trending': {
      get: {
        operationId: 'pumpTrending',
        summary: 'Returns a JSON array of trending meme coin liquidity pools on the specified chain',
        tags: ['Pump.fun'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'chain', in: 'query', required: false, description: 'solana, base, bsc, tron (default solana)', schema: { type: 'string', default: 'solana' } },
          { name: 'limit', in: 'query', required: false, description: 'How many (default 10)', schema: { type: 'integer', default: 10, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/pump/migrating': {
      get: {
        operationId: 'pumpMigrating',
        summary: 'Returns a JSON array of pump.fun tokens approaching Raydium migration threshold, sorted by migration progress percentage',
        tags: ['Pump.fun'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'limit', in: 'query', required: false, description: 'How many (default 10)', schema: { type: 'integer', default: 10, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/solana/top100': {
      get: {
        operationId: 'solanaTop100',
        summary: 'Returns a JSON array of the top 100 Solana tokens by market cap with prices in USD and SOL',
        tags: ['Solana'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'limit', in: 'query', required: false, description: 'How many tokens (1-100, default 100)', schema: { type: 'integer', default: 100, minimum: 1, maximum: 100 } },
        ],
        responses: {
          200: { description: 'Top 100 list', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/stocks/list': {
      get: {
        operationId: 'stocksList',
        summary: 'Returns a JSON array of tokenized stocks with live prices',
        tags: ['Stocks'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'chain', in: 'query', required: false, description: 'Chain (default solana)', schema: { type: 'string', default: 'solana' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/stocks/price': {
      get: {
        operationId: 'stocksPrice',
        summary: 'Live quote for a tokenized stock (xStocks such as AAPLx, NVDAx, TSLAx): USD price, 24h change, 24h volume and liquidity from the most active DEX pair, with the chain and DEX named - tokenized-equity pricing without a brokerage feed',
        tags: ['Stocks'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'symbol', in: 'query', required: true, description: 'e.g. AAPLx, TSLAx', schema: { type: 'string' } },
          { name: 'chain', in: 'query', required: false, schema: { type: 'string', default: 'all' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/meme/trending': {
      get: {
        operationId: 'memeTrending',
        summary: 'Returns a JSON array of trending meme coin liquidity pools on the specified chain',
        tags: ['Meme Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'chain', in: 'query', required: false, description: 'Chain (default solana)', schema: { type: 'string', default: 'solana' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/meme/new': {
      get: {
        operationId: 'memeNew',
        summary: 'Returns a JSON array of newly launched meme tokens on the specified chain or all chains',
        tags: ['Meme Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'chain', in: 'query', required: false, description: 'Filter by chain id or all', schema: { type: 'string', default: 'all' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/meme/token': {
      get: {
        operationId: 'memeToken',
        summary: 'Returns a JSON object with price, volume, and liquidity data for a token contract address',
        tags: ['Meme Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'address', in: 'query', required: true, description: 'Token mint/contract address', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/search/web': {
      get: {
        operationId: 'webSearch',
        summary: 'General web search: returns result titles, URLs and descriptions for any query - the discovery call agents make before reading pages with /scrape',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.002000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Search query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: 'Results to return (1-10, default 5)', schema: { type: 'integer', default: 5, minimum: 1, maximum: 10 } },
        ],
        responses: {
          200: { description: 'Search results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.002 USDC via x402' },
        },
      },
    },
    '/search/github': {
      get: {
        operationId: 'githubSearch',
        summary: 'Searches GitHub repositories, code, users or issues by keyword and returns matches with URL, description, stars and last-updated date, plus the total match count - code discovery for developer agents',
        tags: ['Search'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Search query (GitHub search syntax)', schema: { type: 'string' } },
          { name: 'type', in: 'query', required: false, description: 'What to search', schema: { type: 'string', enum: ['repositories', 'code', 'users', 'issues'], default: 'repositories' } },
          { name: 'per_page', in: 'query', required: false, description: 'Results to return (1-20, default 5)', schema: { type: 'integer', default: 5, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: { description: 'Search results', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/scrape': {
      get: {
        operationId: 'scrapeUrl',
        summary: 'Fetches any public URL and returns the page content as clean Markdown text - for agents that need to read articles, docs and web pages without browser tooling',
        tags: ['AI Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.010000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'url', in: 'query', required: true, description: 'Target URL', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Markdown content', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.01 USDC via x402' },
        },
      },
    },
    '/web/read': {
      get: {
        operationId: 'webRead',
        summary: 'Fetches any public URL and returns the page content as clean Markdown text - the web-read call agents make after /search/web, same reader as /scrape at the market $0.002 price',
        tags: ['AI Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.002000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'url', in: 'query', required: true, description: 'Target URL', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Markdown content', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.002 USDC via x402' },
        },
      },
    },
    '/predict/spread': {
      get: {
        operationId: 'predictSpread',
        summary: 'Returns title-matched Kalshi vs Polymarket prices on the same political questions with the cross-venue price gap in percentage points and basis points - prediction-market arbitrage screening',
        tags: ['Politics'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/market/brief': {
      get: {
        operationId: 'marketBrief',
        summary: 'One-call market brief: BTC/ETH/SOL spot + 24h change, Fear & Greed index, top trending prediction markets, and the widest verified Kalshi-vs-Polymarket cross-venue gap',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.020000' }, protocols: [{ x402: {} }] },
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.02 USDC via x402' },
        },
      },
    },
    '/markets/expiring-soon': {
      get: {
        operationId: 'marketsExpiringSoon',
        summary: 'Prediction markets closing inside a time window (default 48h) on Polymarket and Kalshi, soonest first, with Yes prices and a near_boundary flag',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.015000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'hours', in: 'query', required: false, description: 'Integer 1-168, look-ahead window in hours (default 48)', schema: { type: 'integer', default: 48, minimum: 1, maximum: 168 } },
          { name: 'limit', in: 'query', required: false, description: 'Integer 1-50, max markets to return (default 20)', schema: { type: 'integer', default: 20, minimum: 1, maximum: 50 } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.015 USDC via x402' },
        },
      },
    },
    '/brief/topic': {
      get: {
        operationId: 'briefTopic',
        summary: 'One-call topic brief: prediction-market prices on both venues, SEC EDGAR company record, crypto spot price, and short context for a keyword or ticker',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/brief/full': {
      get: {
        operationId: 'briefFull',
        summary: 'Full market bundle: topic brief + market brief + live SOL spread + markets expiring in 48h, in one call',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/brief/pack': {
      get: {
        operationId: 'briefPack',
        summary: 'Mid-tier market pack: topic brief + markets expiring in 48h + live SOL spread, in one call',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.025000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Topic keyword or ticker (e.g. fed, trump, NVDA, bitcoin)', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.025 USDC via x402' },
        },
      },
    },
    '/portfolio/generate': {
      get: {
        operationId: 'portfolioGenerate',
        summary: 'Efficient portfolio generator: BTC/ETH/SOL + USDC allocation for a risk level by inverse-volatility weighting within a risk template, from 7d of live Coinbase hourly candles',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'risk', in: 'query', required: false, description: 'Risk level: conservative (30% risky sleeve), balanced (70%) or aggressive (95%); the rest is USDC (default balanced)', schema: { type: 'string', enum: ['conservative', 'balanced', 'aggressive'], default: 'balanced' } },
          { name: 'amount', in: 'query', required: false, description: 'Portfolio size in USD used to express the allocations in dollars (default 1000)', schema: { type: 'number', default: 1000 } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/trade/analyze': {
      get: {
        operationId: 'tradeAnalyze',
        summary: 'Mechanical trade analysis for bots: 24h range position, trend %/day, OU mean-reversion half-life, 4h momentum, support/resistance and a rule-based verdict for any Coinbase USD pair',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.025000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'symbol', in: 'query', required: true, description: 'Uppercase ticker with a Coinbase USD pair (e.g. ETH, BTC, SOL, AERO, MORPHO)', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          400: { description: 'Missing/invalid symbol, or the symbol has no Coinbase-listed USD pair' },
          402: { description: 'Payment Required: $0.025 USDC via x402' },
        },
      },
    },
    '/portfolio/analyze': {
      get: {
        operationId: 'portfolioAnalyze',
        summary: 'Portfolio analyzer: grades SYMBOL:AMOUNT holdings with live values and weights (Coinbase crypto, Yahoo/Nasdaq US stocks), stable/crypto/stock split, and concentration + volatility flags',
        tags: ['Markets'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'holdings', in: 'query', required: true, description: 'Comma list of SYMBOL:AMOUNT pairs (e.g. BTC:0.5,ETH:10,SOL:100,AAPL:25); USDC and CASH count as the stable sleeve at $1', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          400: { description: 'Missing or malformed holdings parameter' },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/predict/trending': {
      get: {
        operationId: 'predictTrending',
        summary: 'Returns the trending prediction markets right now: top Polymarket events by 24h volume plus headline Kalshi election and Fed series, labeled by venue',
        tags: ['Politics'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/predict/search': {
      get: {
        operationId: 'predictSearch',
        summary: 'Searches live prediction markets on both Polymarket and Kalshi by keyword and returns matching events with odds from both venues in one call',
        tags: ['Politics'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'q', in: 'query', required: true, description: 'Search keyword string', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/kalshi/elections': {
      get: {
        operationId: 'kalshiElections',
        summary: 'Returns Kalshi US election market events: the 2028 presidential party-winner series and the House-majority series, with prices in dollars (implied probability) and volume',
        tags: ['Politics'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'limit', in: 'query', required: false, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/polymarket/elections': {
      get: {
        operationId: 'polymarketElections',
        summary: 'Returns live Polymarket US election events (elections, 2026 midterms, House races) deduplicated across tags and sorted by volume, with odds per market',
        tags: ['Politics'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'limit', in: 'query', required: false, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/solana/token-holders': {
      get: {
        operationId: 'solanaTokenHolders',
        summary: 'Returns the top 20 holders of a Solana token mint with percent of supply each, plus top-10 and top-20 concentration percentages',
        tags: ['Crypto'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'mint', in: 'query', required: true, description: 'Solana token mint address', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Result', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.005 USDC via x402' },
        },
      },
    },
    '/whale-watch': {
      get: {
        operationId: 'whaleWatch',
        summary: 'Returns the most recent swaps of any Solana wallet - timestamp, transaction signature, a plain-language description of each swap and the network fee - for copy-trading screens, whale tracking and wallet forensics',
        tags: ['Crypto'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'wallet', in: 'query', required: true, description: 'Solana address', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 5, minimum: 1, maximum: 20 } }
        ],
        responses: {
          200: { description: 'Recent swaps', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/solana/audit': {
      get: {
        operationId: 'solanaAudit',
        summary: 'Audits a Solana token for rug-pull risk: RugCheck risk score, risk level and the specific risk findings - for agents screening tokens before trading',
        tags: ['Crypto'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'token', in: 'query', required: true, description: 'Solana token mint address', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Risk score and findings', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/token/verdict': {
      get: {
        operationId: 'tokenVerdict',
        summary: 'Token verdict for any Base or Solana token: grade (APEX/SOLID/MID/RISKY/DUMP) + 0-100 score, one-line verdict, roast, risk flags and live market metrics, plus a shareable verdict card image URL. Entertainment, not financial advice',
        tags: ['Crypto'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.020000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'address', in: 'query', required: true, description: 'Token contract address (0x for Base, base58 mint for Solana)', schema: { type: 'string' } },
          { name: 'chain', in: 'query', required: false, description: 'base or solana (auto-detected when omitted)', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Grade, score, verdict, roast, metrics and card URL', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.02 USDC via x402' },
        },
      },
    },
    '/ai/chat/completions': {
      post: {
        operationId: 'aiChatCompletions',
        summary: 'Chat completions in the standard OpenAI format: POST a messages array (or a single prompt string) and get a chat.completion response - LLM inference for agents without their own model key',
        tags: ['AI'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.002000' }, protocols: [{ x402: {} }] },
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', properties: {
            messages: { type: 'array', items: { type: 'object', properties: { role: { type: 'string' }, content: { type: 'string' } } }, description: 'Chat messages in OpenAI format' },
            prompt: { type: 'string', description: 'Alternative to messages: a single prompt string' },
            model: { type: 'string', description: 'Model name - currently served by openai-fast (GPT-OSS 20B)' }
          } } } }
        },
        responses: {
          200: { description: 'OpenAI-format chat.completion object', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.002 USDC via x402' }
        }
      }
    },
    '/ai/chat': {
      get: {
        operationId: 'aiChat',
        summary: 'Chat completion in the standard OpenAI response format over GET: pass a prompt and get a chat.completion JSON object - LLM inference for agents without their own model key',
        tags: ['AI'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.002000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'prompt', in: 'query', required: true, description: 'The prompt text to send to the model', schema: { type: 'string' } },
          { name: 'model', in: 'query', required: false, description: 'Model name - currently served by openai-fast (GPT-OSS 20B)', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'OpenAI-format chat.completion object', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.002 USDC via x402' }
        }
      }
    },
    '/wallet/portfolio': {
      get: {
        operationId: 'walletPortfolio',
        summary: 'Returns a JSON object with native SOL balance and an array of SPL token balances for a Solana wallet',
        tags: ['Crypto'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.050000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'wallet', in: 'query', required: true, description: 'Solana wallet address', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Portfolio balances', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.05 USDC via x402' },
        },
      },
    },
    '/scrape/pdf': {
      get: {
        operationId: 'scrapePdf',
        summary: 'Fetches a PDF from a URL and returns the extracted text as a string in a JSON object, capped at 50,000 characters',
        tags: ['AI Data'],
        'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: '0.010000' }, protocols: [{ x402: {} }] },
        parameters: [
          { name: 'url', in: 'query', required: true, description: 'Public PDF URL', schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Extracted text', content: { 'application/json': { schema: { type: 'object' } } } },
          402: { description: 'Payment Required: $0.01 USDC via x402' },
        },
      },
    },
  },
  components: {
    schemas: {
      Spread: {
        type: 'object',
        properties: {
          ts_utc: { type: 'string', format: 'date-time' },
          asset: { type: 'string' },
          cex: { type: 'object', additionalProperties: { type: 'number' } },
          dex: { type: 'object', additionalProperties: { type: 'number' } },
          venues_reporting: { type: 'integer' },
          widest_spread: {
            type: 'object',
            properties: {
              buy_at: { type: 'string' },
              buy_price: { type: 'number' },
              sell_at: { type: 'string' },
              sell_price: { type: 'number' },
              gross_pct: { type: 'number' },
              gross_bps: { type: 'number' },
              est_net_pct: { type: 'number' },
              est_net_bps: { type: 'number' },
            },
          },
          notional_usd: { type: 'number' },
        },
      },
      NpiResult: {
        type: 'object',
        properties: {
          npi: { type: 'string' },
          valid_format: { type: 'boolean' },
          registered: { type: 'boolean' },
          name: { type: 'string' },
          status: { type: 'string' },
          disclaimer: { type: 'string' },
        },
      },
      DeaResult: {
        type: 'object',
        properties: {
          dea: { type: 'string' },
          valid_format: { type: 'boolean' },
          reason: { type: 'string' },
          disclaimer: { type: 'string' },
        },
      },
    },
  },
}));

// Discovery: lets x402 directories auto-index this service
app.get('/.well-known/x402.json', (req, res) => {
  const acceptsForDoc = (price) => [
    ...Object.entries(EVM_NETWORKS).map(([name, network]) => ({
      scheme: 'exact', network, asset: 'USDC', payTo: PAY_TO_EVM, chain: name,
    })),
    { scheme: 'exact', network: SOL_NETWORK, asset: 'USDC', payTo: PAY_TO_SOL, chain: 'solana' },
  ];
  const ep = (path, description, price) => ({ path, method: 'GET', description, price, accepts: acceptsForDoc(price) });
  res.json({
    name: 'x402 master data API — 191 endpoints',
    description: '191 pay-per-call APIs: AI text/image generation ($0.01), Polymarket odds, crypto prices, DeFi yields, FX rates, weather, IP/geo, FBI wanted, SEC tickers, clinical trials, 250M academic papers, Stack Overflow, meme-coin launchpads (pump.fun, Clanker, Four.meme, SunPump), tokenized stocks, Solana top 100, and 40+ more. $0.005/call standard. USDC on Base and Solana via x402.',
    url: API_URL,
    x402Version: 2,
    networks: [...Object.values(EVM_NETWORKS), SOL_NETWORK],
    endpoints: [
      ...buildMasterX402eps(ep),
      ...buildVerifyX402eps(ep),
      ...buildUtilsX402eps(ep),
      ep('/utils/base64', 'Encodes text to base64 or decodes base64 back to text and returns the result string - payload encoding/decoding for agents without local shell tooling', UTILS_PRICE),
      ep('/utils/hash', 'Computes a cryptographic hash (sha256, sha512, sha1 or md5) of input text and returns the hex digest - checksums and content fingerprinting for agents without local tooling', UTILS_PRICE),
      ep('/utils/uuid', 'Generates random UUID v4 values (1-100 per call) and returns them in a JSON object with the count and the uuids array - unique IDs for records, sessions and idempotency keys', UTILS_PRICE),
      ep('/utils/ip', 'Returns the public IP address of the caller as seen by the server - egress-IP checks for agents running behind proxies or VPNs', UTILS_PRICE),
      ep('/ping', 'Health check endpoint for x402 payment flow testing: returns a JSON object with service status and the current server timestamp', UTILS_PRICE),
      ep('/utils/time', 'Returns the current server time as a Unix timestamp (seconds and milliseconds) and an ISO 8601 string - a trusted external clock for scheduling, expiry checks and log correlation', UTILS_PRICE),
      ep('/spread/base', 'Returns a JSON object with live cross-DEX spreads on Base for a token (default WETH): prices from the top 5 Base DEXs plus the widest spread detected', PRICE),
      ep('/chain/balance', 'Returns a JSON object with the native ETH balance of a Base address', CHAIN_PRICE),
      ep('/chain/erc20-balance', 'Returns a JSON object with the ERC-20 token balance of a Base address', CHAIN_PRICE),
      ep('/chain/block-number', 'Returns a JSON object with the current Base block number', UTILS_PRICE),
      ep('/chain/sol-balance', 'Returns a JSON object with the native SOL balance of a Solana wallet', CHAIN_PRICE),
      ep('/chain/spl-balance', 'Returns a JSON object with SPL token balances for a Solana wallet and mint', CHAIN_PRICE),
      ep('/chain/slot', 'Returns a JSON object with the current Solana slot', UTILS_PRICE),
      ep('/spread', 'Live SOL prices from the top 5 centralized exchanges and top 5 Solana DEXs with the widest bid-ask spread, in gross and estimated net basis points - for arbitrage screening, price discovery and execution checks', PRICE),
      ep('/search/npm', 'Searches the npm registry by keyword and returns matching packages with name, version and description - dependency and library research for coding agents', PRICE),
      ep('/search/wikipedia', 'Searches Wikipedia by keyword and returns matching article titles with text snippets - quick encyclopedia context for research and RAG agents', PRICE),
      ep('/search/arxiv', 'Searches arXiv by keyword and returns matching papers with title, arXiv ID, publication date and abstract - literature lookup for research agents', PRICE),
      ep('/search/sec', 'Searches SEC EDGAR full-text by keyword and returns matching filings with form type, filing date and accession number - filing discovery for finance and compliance agents', PRICE),
      ep('/search/hn', 'Searches Hacker News by keyword and returns matching stories with URL, points and comment count - tech-trend and community-signal research', PRICE),
      ep('/search/geo', 'Geocodes an address or place name via OpenStreetMap and returns up to 5 matches with formatted address and latitude/longitude - turn free-text locations into coordinates', PRICE),
      ep('/lookup/pypi', 'Looks up a PyPI package by exact name and returns its current version and summary - dependency checks for Python coding agents', PRICE),
      ep('/search/fda', 'Searches FDA drug labels (openFDA) by drug name or keyword and returns matches with brand name, generic name and manufacturer - drug-label lookup for health research agents', PRICE),
      ep('/pump/chains', 'Returns a JSON array of 100+ supported blockchain chain identifiers for meme token endpoints', PRICE),
      ep('/pump/new', 'Returns a JSON array of newly launched meme tokens with price and market cap data', PRICE),
      ep('/pump/trending', 'Returns a JSON array of trending meme coin liquidity pools on the specified chain', PRICE),
      ep('/pump/migrating', 'Returns a JSON array of pump.fun tokens approaching Raydium migration threshold, sorted by migration progress percentage', PRICE),
      ep('/solana/top100', 'Returns a JSON array of the top 100 Solana tokens by market cap with prices in USD and SOL', PRICE),
      ep('/stocks/list', 'Returns a JSON array of tokenized stocks with live prices', PRICE),
      ep('/stocks/price', 'Live quote for a tokenized stock (xStocks such as AAPLx, NVDAx, TSLAx): USD price, 24h change, 24h volume and liquidity from the most active DEX pair, with the chain and DEX named - tokenized-equity pricing without a brokerage feed', PRICE),
      ep('/meme/trending', 'Returns a JSON array of trending meme coin liquidity pools on the specified chain', PRICE),
      ep('/meme/new', 'Returns a JSON array of newly launched meme tokens on the specified chain or all chains', PRICE),
      ep('/meme/token', 'Returns a JSON object with price, volume, and liquidity data for a token contract address', PRICE),
      ep('/search/github', 'Searches GitHub repositories, code, users or issues by keyword and returns matches with URL, description, stars and last-updated date, plus the total match count - code discovery for developer agents', PRICE),
      ep('/search/web', 'General web search: returns result titles, URLs and descriptions for any query - the discovery call agents make before reading pages with /scrape', '$0.002'),
      ep('/verify/npi', 'Validates a 10-digit NPI number checksum and returns a JSON object with validation result plus CMS NPPES registry enrichment data', VERIFY_PRICE),
      ep('/verify/dea', 'Validates a DEA number format and checksum, returns a JSON object with validation result', PRICE),
      ep('/scrape', 'Fetches any public URL and returns the page content as clean Markdown text - for agents that need to read articles, docs and web pages without browser tooling', AI_PRICE),
      ep('/web/read', 'Fetches any public URL and returns the page content as clean Markdown text - the web-read call agents make after /search/web, same reader as /scrape at the market $0.002 price', CHAT_PRICE),
      ep('/whale-watch', 'Returns the most recent swaps of any Solana wallet - timestamp, transaction signature, a plain-language description of each swap and the network fee - for copy-trading screens, whale tracking and wallet forensics', ALPHA_PRICE),
      ep('/solana/audit', 'Audits a Solana token for rug-pull risk: RugCheck risk score, risk level and the specific risk findings - for agents screening tokens before trading', ALPHA_PRICE),
      ep('/token/verdict', 'Token verdict for any Base or Solana token: grade + 0-100 score, one-line verdict, roast, risk flags and live market metrics with a shareable verdict card image - the screening call trading agents make before sizing a position. Entertainment, not financial advice', VERDICT_PRICE),
      ep('/ai/chat', 'Chat completion in the standard OpenAI response format over GET: pass a prompt and get a chat.completion JSON object - LLM inference for agents without their own model key', CHAT_PRICE),
      ep('/wallet/portfolio', 'Returns a JSON object with native SOL balance and an array of SPL token balances for a Solana wallet', ALPHA_PRICE),
      ep('/scrape/pdf', 'Fetches a PDF from a URL and returns the extracted text as a string in a JSON object, capped at 50,000 characters', AI_PRICE),
      ep('/predict/spread', 'Returns title-matched Kalshi vs Polymarket prices on the same political questions with the cross-venue price gap in percentage points and basis points - prediction-market arbitrage screening', PRICE),
      ep('/market/brief', 'One-call market brief: BTC/ETH/SOL spot + 24h change, Fear & Greed index, top trending prediction markets, and the widest verified Kalshi-vs-Polymarket cross-venue gap', '$0.02'),
      ep('/markets/expiring-soon', 'Prediction markets closing inside a time window (default 48h) on Polymarket and Kalshi, soonest first, with Yes prices and a near_boundary flag', '$0.015'),
      ep('/brief/topic', 'One-call topic brief: prediction-market prices on both venues, SEC EDGAR company record, crypto spot price, and short context for a keyword or ticker', '$0.05'),
      ep('/brief/full', 'Full market bundle: topic brief + market brief + live SOL CEX/DEX spread + prediction markets expiring in the next 48 hours, in one call', BUNDLE_PRICE),
      ep('/brief/pack', 'Mid-tier market pack: topic brief + prediction markets expiring in the next 48 hours + live SOL CEX/DEX spread, in one call', PACK_PRICE),
      ep('/portfolio/generate', 'Efficient portfolio generator for agents: BTC/ETH/SOL + USDC allocation for a risk level (conservative/balanced/aggressive) by inverse-volatility weighting from 7 days of live Coinbase hourly candles, with weights, dollar amounts, spot prices and realized vol', PORTFOLIO_PRICE),
      ep('/trade/analyze', 'Mechanical trade analysis for bots: 24h range position, trend, mean-reversion half-life, 4h momentum, support/resistance and a rule-based verdict for any Coinbase USD pair', ANALYZE_PRICE),
      ep('/portfolio/analyze', 'Portfolio analyzer for agents: grades SYMBOL:AMOUNT holdings with live values/weights (Coinbase crypto, Yahoo/Nasdaq stocks), stable/crypto/stock split, largest position, per-asset 30d volatility and concentration flags', PANALYZE_PRICE),
      ep('/predict/trending', 'Returns the trending prediction markets right now: top Polymarket events by 24h volume plus headline Kalshi election and Fed series, labeled by venue', PRICE),
      ep('/predict/search', 'Searches live prediction markets on both Polymarket and Kalshi by keyword and returns matching events with odds from both venues in one call', PRICE),
      ep('/kalshi/elections', 'Returns Kalshi US election market events: the 2028 presidential party-winner series and the House-majority series, with prices in dollars (implied probability) and volume', PRICE),
      ep('/polymarket/elections', 'Returns live Polymarket US election events (elections, 2026 midterms, House races) deduplicated across tags and sorted by volume, with odds per market', PRICE),
      ep('/solana/token-holders', 'Returns the top 20 holders of a Solana token mint with percent of supply each, plus top-10 and top-20 concentration percentages', PRICE),
    ],
  });
});

const PORT = process.env.PORT || 3402;
// ---- Final error handler (added Nov 18, 2026) ----
// Anything a route passes to next(err) lands here. Clients get a generic
// JSON 500 — never a stack trace or internal message.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('unhandled route error:', err && err.message ? err.message : err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal error' });
});

app.listen(PORT, () => console.log(`paywall up on :${PORT}`));
