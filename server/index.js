require('dotenv').config();
// Fix for Node.js SRV record lookup timeouts on some networks/OS
try {
    const dns = require('dns');
    if (dns.setServers) {
        dns.setServers(['8.8.8.8', '1.1.1.1']);
    }
} catch (e) { }

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cors = require('cors');
const mongoose = require('mongoose');
const gameEngine = require('./gameEngine');
const tournamentEngine = require('./tournamentEngine');
const { Connection, Keypair, PublicKey, Transaction, clusterApiUrl } = require('@solana/web3.js');
const { TldParser } = require('@onsol/tldparser');
const {
    getAssociatedTokenAddress,
    createAssociatedTokenAccountInstruction,
    createAssociatedTokenAccountIdempotentInstruction,
    createTransferInstruction,
    getAccount
} = require('@solana/spl-token');
const bs58Pkg = require('bs58');
const bs58 = bs58Pkg.default || bs58Pkg;

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Official Website, Legal Documentation & Solana Mobile Digital Asset Links
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/terms', (req, res) => {
    res.sendFile(path.join(__dirname, 'terms.html'));
});

app.get('/privacy', (req, res) => {
    res.sendFile(path.join(__dirname, 'privacy.html'));
});

app.get('/copyright', (req, res) => {
    res.sendFile(path.join(__dirname, 'copyright.html'));
});

app.get('/admin', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        app: 'Play24 Backgammon',
        package: 'com.backgammon.solana',
        escrowEnabled: !!escrowKeyPair
    });
});

// --- LIVE CRYPTO PRICES CACHE (BTC, ETH, SOL, SKR, BNB) ---
const PRICE_CACHE_TTL = 12000;
let priceCache = {
    prices: {
        BTC: null,
        ETH: null,
        SOL: null,
        SKR: null,
        BNB: null
    },
    updatedAt: 0
};
let priceFetchInFlight = null;

async function fetchJsonWithTimeout(url, timeoutMs = 5500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, {
            signal: controller.signal,
            headers: { 'Accept': 'application/json', 'User-Agent': 'Play24Backgammon/1.0' }
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.json();
    } finally {
        clearTimeout(timer);
    }
}

async function refreshLivePrices() {
    const next = { ...priceCache.prices };

    // 1) Fetch BTC, ETH, SOL, BNB (KuCoin -> CoinGecko -> OKX fallback)
    const majorPromise = (async () => {
        try {
            const kc = await fetchJsonWithTimeout('https://api.kucoin.com/api/v1/market/allTickers');
            const list = kc?.data?.ticker || [];
            const map = { 'BTC-USDT': 'BTC', 'ETH-USDT': 'ETH', 'SOL-USDT': 'SOL', 'BNB-USDT': 'BNB' };
            let found = 0;
            for (const row of list) {
                const sym = map[row.symbol];
                if (sym && row.last) {
                    const price = parseFloat(row.last);
                    const change24h = parseFloat(row.changeRate || '0') * 100;
                    if (Number.isFinite(price) && price > 0) {
                        next[sym] = { price, change24h: Number.isFinite(change24h) ? change24h : 0 };
                        found++;
                    }
                }
            }
            if (found === 4) return;
        } catch (e) { }

        try {
            const cg = await fetchJsonWithTimeout('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,binancecoin&vs_currencies=usd&include_24hr_change=true');
            const cgMap = { bitcoin: 'BTC', ethereum: 'ETH', solana: 'SOL', binancecoin: 'BNB' };
            let found = 0;
            for (const [id, sym] of Object.entries(cgMap)) {
                const entry = cg?.[id];
                if (entry && Number.isFinite(entry.usd) && entry.usd > 0) {
                    next[sym] = {
                        price: entry.usd,
                        change24h: Number.isFinite(entry.usd_24h_change) ? entry.usd_24h_change : 0
                    };
                    found++;
                }
            }
            if (found === 4) return;
        } catch (e) { }

        try {
            await Promise.all([
                ['BTC-USDT', 'BTC'],
                ['ETH-USDT', 'ETH'],
                ['SOL-USDT', 'SOL'],
                ['BNB-USDT', 'BNB']
            ].map(async ([instId, sym]) => {
                if (next[sym]) return;
                const r = await fetchJsonWithTimeout(`https://www.okx.com/api/v5/market/ticker?instId=${instId}`);
                const d = r?.data?.[0];
                if (d && d.last) {
                    const last = parseFloat(d.last);
                    const open = parseFloat(d.open24h || d.last);
                    const change24h = open > 0 ? ((last - open) / open) * 100 : 0;
                    if (Number.isFinite(last) && last > 0) {
                        next[sym] = { price: last, change24h };
                    }
                }
            }));
        } catch (e) { }
    })();

    // 2) Fetch SKR live price from DexScreener (Solana Seeker mint)
    const skrPromise = (async () => {
        try {
            const ds = await fetchJsonWithTimeout(`https://api.dexscreener.com/latest/dex/tokens/${SKR_MINT_STR}`);
            const pairs = Array.isArray(ds?.pairs) ? ds.pairs : [];
            if (pairs.length > 0) {
                pairs.sort((a, b) => (Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0)));
                const best = pairs[0];
                const price = parseFloat(best?.priceUsd);
                const change24h = parseFloat(best?.priceChange?.h24 ?? '0');
                if (Number.isFinite(price) && price > 0) {
                    next.SKR = {
                        price,
                        change24h: Number.isFinite(change24h) ? change24h : 0
                    };
                }
            }
        } catch (e) { }
    })();

    await Promise.allSettled([majorPromise, skrPromise]);
    priceCache = { prices: next, updatedAt: Date.now() };
    return priceCache;
}

app.get('/api/prices', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const now = Date.now();
        if (now - priceCache.updatedAt > PRICE_CACHE_TTL || !priceCache.prices.BTC || !priceCache.prices.SKR) {
            if (!priceFetchInFlight) {
                priceFetchInFlight = refreshLivePrices().finally(() => {
                    priceFetchInFlight = null;
                });
            }
            await priceFetchInFlight;
        }
        res.json(priceCache);
    } catch (e) {
        res.json(priceCache);
    }
});

app.get('/.well-known/assetlinks.json', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.json([
        {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
                namespace: 'android_app',
                package_name: 'com.backgammon.solana',
                sha256_cert_fingerprints: [
                    'EE:38:BF:83:0D:FE:92:C0:DD:A7:BD:4C:2C:70:7F:23:31:78:36:25:C0:89:EF:4B:A8:D8:FA:25:32:4F:5F:B7'
                ]
            }
        }
    ]);
});

// --- SOLANA MAINNET SKR ESCROW SETUP ---
const SKR_MINT_STR = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3';
const SKR_MINT = new PublicKey(SKR_MINT_STR);
const SKR_MULTIPLIER = 1_000_000; // 6 decimals
const PLATFORM_FEE_RATE = 0.05;   // 5% platform fee
const SOLANA_RPC = process.env.SOLANA_RPC || clusterApiUrl('mainnet-beta');
const connection = new Connection(SOLANA_RPC, 'confirmed');
const tldParser = new TldParser(connection);

let escrowKeyPair = null;
if (process.env.ESCROW_PRIVATE_KEY) {
    try {
        const rawKey = process.env.ESCROW_PRIVATE_KEY.trim();
        const secretKey = rawKey.startsWith('[')
            ? Uint8Array.from(JSON.parse(rawKey))
            : bs58.decode(rawKey);
        escrowKeyPair = Keypair.fromSecretKey(secretKey);
        console.log(`[ESCROW] Solana Escrow Wallet Loaded: ${escrowKeyPair.publicKey.toBase58()}`);
    } catch (e) {
        console.error('[ESCROW] Failed to parse ESCROW_PRIVATE_KEY:', e.message);
    }
} else {
    console.warn('[ESCROW] ESCROW_PRIVATE_KEY not set — SKR staked challenges disabled until configured.');
}

const usedDepositSignatures = new Set();
const pendingInvites = new Map(); // `${fromWallet}->${targetWallet}` -> { stakeSkr, createdAt }
const pendingStakeRooms = {};     // roomId -> { roomId, stakeSkr, totalPotSkr, feeSkr, payoutSkr, escrowWallet, players, timeout }

// --- CRYPTOGRAPHIC AUTH (SIWS Ed25519 + HMAC SESSION TOKENS) & ON-CHAIN .SKR VERIFICATION ---
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const AUTH_NONCE_TTL_MS = 10 * 60 * 1000;         // 10 minutes
const SKR_DOMAIN_CACHE_TTL_MS = 10 * 60 * 1000;   // 10 minutes
const SINGLE_PLAYER_MIN_DURATION_MS = 45 * 1000;  // 45s minimum realistic Backgammon match
const SINGLE_PLAYER_DAILY_XP_CAP = 300;           // Max 300 XP / 24h from Single Player

const authNonces = new Map();          // nonce -> createdAt
const skrDomainCache = new Map();      // wallet -> { domain, ts }
const activeSingleSessions = new Map();// wallet -> { sessionId, startedAt, difficulty }
const dailySingleXpTracker = new Map();// wallet -> { windowStart, xp }

const AUTH_SESSION_SECRET = (() => {
    if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.trim().length >= 16) {
        return crypto.createHash('sha256').update(process.env.AUTH_SECRET.trim()).digest();
    }
    if (process.env.ESCROW_PRIVATE_KEY && process.env.ESCROW_PRIVATE_KEY.trim().length > 0) {
        return crypto.createHmac('sha256', 'play24-backgammon-session-v1')
            .update(process.env.ESCROW_PRIVATE_KEY.trim())
            .digest();
    }
    console.warn('[SECURITY] AUTH_SECRET & ESCROW_PRIVATE_KEY not set — using ephemeral session secret.');
    return crypto.randomBytes(32);
})();

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function verifySolanaEd25519(walletBase58, messageBuf, signatureBuf) {
    try {
        const pubkeyBytes = Buffer.from(new PublicKey(walletBase58).toBytes());
        if (pubkeyBytes.length !== 32 || !Buffer.isBuffer(messageBuf) || !Buffer.isBuffer(signatureBuf) || signatureBuf.length !== 64) {
            return false;
        }
        const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, pubkeyBytes]);
        const pubKeyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
        return crypto.verify(null, messageBuf, pubKeyObj, signatureBuf);
    } catch (e) {
        return false;
    }
}

function issueSessionToken(wallet) {
    const now = Date.now();
    const payloadB64 = Buffer.from(JSON.stringify({
        w: wallet,
        iat: now,
        exp: now + SESSION_TTL_MS
    }), 'utf8').toString('base64url');
    const sigB64 = crypto.createHmac('sha256', AUTH_SESSION_SECRET).update(payloadB64).digest('base64url');
    return `${payloadB64}.${sigB64}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.trim().split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    const expectedSig = crypto.createHmac('sha256', AUTH_SESSION_SECRET).update(payloadB64).digest('base64url');
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        if (!parsed || typeof parsed.w !== 'string' || !parsed.exp || Date.now() > parsed.exp) {
            return null;
        }
        return parsed.w;
    } catch (e) {
        return null;
    }
}

function extractBearerToken(req) {
    const authHeader = String(req.headers?.authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
        return authHeader.slice(7).trim();
    }
    if (req.body && typeof req.body.token === 'string') {
        return req.body.token.trim();
    }
    return '';
}

async function resolveVerifiedSkrDomainOnServer(wallet, forceRefresh = false) {
    if (!wallet || wallet.startsWith('Guest')) return { ok: true, domain: null };
    const cached = skrDomainCache.get(wallet);
    if (!forceRefresh && cached && (Date.now() - cached.ts) < SKR_DOMAIN_CACHE_TTL_MS) {
        return { ok: true, domain: cached.domain };
    }
    try {
        const ownerPk = new PublicKey(wallet);
        let domain = null;

        // 1. Check user's configured AllDomains MainDomain first (if it's a .skr domain)
        try {
            const mainDom = await tldParser.getMainDomain(ownerPk);
            if (mainDom && typeof mainDom.domain === 'string') {
                const full = mainDom.domain.toLowerCase().endsWith('.skr')
                    ? mainDom.domain.trim()
                    : (mainDom.tld === '.skr' ? `${mainDom.domain.trim()}.skr` : null);
                if (full && full.toLowerCase().endsWith('.skr')) {
                    domain = full;
                }
            }
        } catch (e) {
            // Many Seeker wallets never set a MainDomain account — fall through to getParsedAllUserDomainsFromTld!
        }

        // 2. Direct on-chain Solana Mainnet lookup for all .skr domains owned by this wallet (e.g. lorena.skr)
        if (!domain) {
            const skrDomains = await tldParser.getParsedAllUserDomainsFromTld(ownerPk, 'skr');
            if (Array.isArray(skrDomains) && skrDomains.length > 0) {
                const found = skrDomains.find(d => d && typeof d.domain === 'string' && d.domain.trim().toLowerCase().endsWith('.skr'));
                if (found) {
                    domain = found.domain.trim();
                }
            }
        }

        skrDomainCache.set(wallet, { domain, ts: Date.now() });
        if (domain) {
            console.log(`[ANS-SKR] Resolved on-chain .skr domain for ${wallet}: ${domain}`);
        }
        return { ok: true, domain };
    } catch (e) {
        console.warn(`[ANS-SKR] On-chain lookup failed for ${wallet}:`, e.message);
        return { ok: false, domain: null };
    }
}

app.get('/api/skr-domain/:wallet', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const wallet = String(req.params.wallet || '').trim();
    if (!wallet || wallet.startsWith('Guest')) {
        return res.json({ wallet, domain: null });
    }
    const force = req.query.refresh === '1';
    const r = await resolveVerifiedSkrDomainOnServer(wallet, force);
    if (r.ok && r.domain) {
        try {
            const u = await getUser(wallet);
            if (u && u.name !== r.domain) {
                await updateUserProfile(wallet, r.domain, null);
            }
        } catch (e) { }
    }
    res.json({ wallet, domain: r.domain || null, ok: r.ok });
});

// Cleanup expired auth nonces periodically
setInterval(() => {
    const cutoff = Date.now() - AUTH_NONCE_TTL_MS;
    for (const [n, ts] of authNonces.entries()) {
        if (ts < cutoff) authNonces.delete(n);
    }
}, 5 * 60 * 1000);

app.get('/api/auth/nonce', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const nonce = crypto.randomBytes(16).toString('hex');
    authNonces.set(nonce, Date.now());
    res.json({ nonce, issuedAt: new Date().toISOString() });
});

app.post('/api/auth/verify', async (req, res) => {
    try {
        const wallet = typeof req.body?.wallet === 'string' ? req.body.wallet.trim() : '';
        const signedMessageB64 = typeof req.body?.signedMessage === 'string' ? req.body.signedMessage.trim() : '';
        const signatureRaw = typeof req.body?.signature === 'string' ? req.body.signature.trim() : '';

        if (!wallet || wallet.startsWith('Guest') || !signedMessageB64 || !signatureRaw) {
            return res.status(400).json({ error: 'Missing wallet signature credentials.' });
        }

        try {
            new PublicKey(wallet);
        } catch (e) {
            return res.status(400).json({ error: 'Invalid Solana wallet address.' });
        }

        const messageBuf = Buffer.from(signedMessageB64, 'base64');
        let signatureBuf = Buffer.from(signatureRaw, 'base64');
        if (signatureBuf.length !== 64) {
            try {
                signatureBuf = Buffer.from(bs58.decode(signatureRaw));
            } catch (e) { }
        }

        if (!verifySolanaEd25519(wallet, messageBuf, signatureBuf)) {
            console.warn(`[SECURITY] Failed Ed25519 SIWS signature check for ${wallet}`);
            return res.status(401).json({ error: 'Invalid wallet signature.' });
        }

        // Verify signed message belongs to Play24 Backgammon & check nonce / freshness
        const msgText = messageBuf.toString('utf8');
        const mentionsApp = msgText.includes('backgammon.play24.ro') || msgText.includes('BackgammonSolana');
        if (!mentionsApp) {
            return res.status(401).json({ error: 'Signed message does not match BackgammonSolana domain.' });
        }

        const nonceMatch = msgText.match(/Nonce:\s*([a-f0-9]{16,64})/i);
        if (nonceMatch) {
            const nonceVal = nonceMatch[1].toLowerCase();
            const createdAt = authNonces.get(nonceVal);
            if (!createdAt || (Date.now() - createdAt) > AUTH_NONCE_TTL_MS) {
                return res.status(401).json({ error: 'Sign-in challenge expired. Please try connecting again.' });
            }
            authNonces.delete(nonceVal); // Single-use anti-replay
        } else {
            const issuedMatch = msgText.match(/Issued At:\s*([^\r\n]+)/i);
            if (issuedMatch) {
                const issuedMs = Date.parse(issuedMatch[1].trim());
                if (!Number.isFinite(issuedMs) || Math.abs(Date.now() - issuedMs) > 15 * 60 * 1000) {
                    return res.status(401).json({ error: 'Sign-in timestamp expired.' });
                }
            }
        }

        // Verify .skr domain directly on-chain from server
        const user = await getUser(wallet);
        const skrLookup = await resolveVerifiedSkrDomainOnServer(wallet, true);
        let verifiedName = user.name || '';
        if (skrLookup.ok && skrLookup.domain) {
            verifiedName = skrLookup.domain;
            if (user.name !== skrLookup.domain) {
                await updateUserProfile(wallet, skrLookup.domain, null);
                user.name = skrLookup.domain;
            }
        }

        const token = issueSessionToken(wallet);
        console.log(`[AUTH] Cryptographically verified ${wallet}${verifiedName ? ` (${verifiedName})` : ''}`);

        return res.json({
            ok: true,
            wallet,
            token,
            name: verifiedName,
            skrDomain: skrLookup.domain || (hasVerifiedSkrDomain(verifiedName) ? verifiedName : null),
            stats: formatUserStats(user)
        });
    } catch (err) {
        console.error('[AUTH] Verification error:', err);
        return res.status(500).json({ error: 'Authentication verification failed.' });
    }
});

const roundSkr = (val) => Math.round(Number(val) * 10000) / 10000;

const verifySkrDeposit = async (signature, expectedSenderWallet, expectedSkrAmount) => {
    if (!escrowKeyPair) return { verified: false, reason: 'Escrow wallet not configured.' };
    if (!signature || typeof signature !== 'string') return { verified: false, reason: 'Missing transaction signature.' };
    if (usedDepositSignatures.has(signature)) return { verified: false, reason: 'Transaction signature already used.' };

    const escrowAddr = escrowKeyPair.publicKey.toBase58();

    for (let attempt = 1; attempt <= 15; attempt++) {
        try {
            const tx = await connection.getParsedTransaction(signature, {
                commitment: 'confirmed',
                maxSupportedTransactionVersion: 0
            });
            if (tx && tx.meta) {
                if (tx.meta.err) {
                    return { verified: false, reason: 'Transaction failed on-chain.' };
                }

                const pre = tx.meta.preTokenBalances || [];
                const post = tx.meta.postTokenBalances || [];

                const sumForOwner = (list, owner) => list
                    .filter(b => b.mint === SKR_MINT_STR && b.owner === owner)
                    .reduce((acc, b) => acc + Number(b.uiTokenAmount?.uiAmount || 0), 0);

                const escrowDelta = sumForOwner(post, escrowAddr) - sumForOwner(pre, escrowAddr);
                const senderDelta = sumForOwner(pre, expectedSenderWallet) - sumForOwner(post, expectedSenderWallet);

                console.log(`[ESCROW-VERIFY] sig=${signature.slice(0, 12)}... escrowDelta=${escrowDelta} senderDelta=${senderDelta} expected=${expectedSkrAmount}`);

                if (escrowDelta >= expectedSkrAmount - 0.0001 && senderDelta >= expectedSkrAmount - 0.0001) {
                    usedDepositSignatures.add(signature);
                    return { verified: true, actualAmount: escrowDelta };
                }
                return {
                    verified: false,
                    reason: `Deposit mismatch: received ${escrowDelta.toFixed(4)} SKR, expected ${expectedSkrAmount} SKR.`
                };
            }
        } catch (e) {
            console.warn(`[ESCROW-VERIFY] Attempt ${attempt} error:`, e.message);
        }
        await new Promise(r => setTimeout(r, 1800));
    }
    return { verified: false, reason: 'Transaction not confirmed on Solana Mainnet in time.' };
};

const sendEscrowSkr = async (destWallet, amountSkr, reasonLabel = 'payout') => {
    if (!escrowKeyPair) return { success: false, error: 'Escrow wallet not configured.' };
    const cleanAmount = roundSkr(amountSkr);
    const amountUnits = BigInt(Math.round(cleanAmount * SKR_MULTIPLIER));
    if (amountUnits <= 0n) return { success: false, error: 'Invalid payout amount.' };

    const escrowPubkey = escrowKeyPair.publicKey;
    const destPubkey = new PublicKey(destWallet);
    const fromAta = await getAssociatedTokenAddress(SKR_MINT, escrowPubkey);
    const toAta = await getAssociatedTokenAddress(SKR_MINT, destPubkey);

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const tx = new Transaction();
            try {
                await getAccount(connection, toAta);
            } catch (e) {
                tx.add(createAssociatedTokenAccountInstruction(escrowPubkey, toAta, destPubkey, SKR_MINT));
            }
            tx.add(createTransferInstruction(fromAta, toAta, escrowPubkey, amountUnits));

            const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
            tx.recentBlockhash = blockhash;
            tx.feePayer = escrowPubkey;
            tx.sign(escrowKeyPair);

            const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
            console.log(`[ESCROW-${reasonLabel.toUpperCase()}] Sent ${cleanAmount} SKR to ${destWallet} | sig=${sig}`);

            try {
                await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
            } catch (confErr) {
                console.warn(`[ESCROW-${reasonLabel.toUpperCase()}] Confirm wait warning (tx sent):`, confErr.message);
            }
            return { success: true, signature: sig };
        } catch (err) {
            lastErr = err;
            console.error(`[ESCROW-${reasonLabel.toUpperCase()}] Attempt ${attempt} failed:`, err.message);
            await new Promise(r => setTimeout(r, 1200));
        }
    }
    return { success: false, error: lastErr ? lastErr.message : 'Transfer failed.' };
};

// --- DATABASE SETUP ---
let dbType = 'lowdb';
let User; // Mongoose Model
let StakeMatch; // Mongoose Model for SKR Staked Matches
let MatchHistory; // Mongoose Model for ALL Multiplayer Matches (Free & Stake)
let ClaimRecord; // Mongoose Model for SKR Points Claims
let TournamentRecord; // Mongoose Model for Completed Tournaments
let TournamentState;  // Mongoose Model for Persistent Active/Completed Round-Robin Tournaments
let db;   // LowDB Instance

// Social Tracker
const onlineWallets = new Map(); // wallet -> socketId
const onlineUsersMap = new Map(); // socketId -> { socketId, wallet, name, avatar, level, wins, losses, status }

// Check for MongoDB
if (process.env.MONGO_URI) {
    dbType = 'mongo';
    // Mask password for safety in logs
    const uriMasked = process.env.MONGO_URI.replace(/:([^:@]+)@/, ':****@');
    console.log(`[SERVER] MONGO_URI found: ${uriMasked}`);
    console.log('[SERVER] Connecting to MongoDB...');

    mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 5000 // Fail fast if network is blocked
    })
        .then(() => {
            console.log('[SERVER] Connected to MongoDB');
            migrateRetroactiveSkrPoints().catch(err => console.error('[MIGRATION] Retro SKR Points error:', err.message));
        })
        .catch(err => {
            console.error('[SERVER] MongoDB Connection Error:', err.message);
            console.error('[SERVER] CHECK: 1. Network Access in Atlas (0.0.0.0/0)');
            console.error('[SERVER] CHECK: 2. Database User Password');
        });

    const userSchema = new mongoose.Schema({
        wallet: { type: String, required: true, unique: true },
        name: { type: String, default: '' },
        avatar: { type: String, default: null },
        wins: { type: Number, default: 0 },
        losses: { type: Number, default: 0 },
        singleWins: { type: Number, default: 0 },
        singleLosses: { type: Number, default: 0 },
        multiWins: { type: Number, default: 0 },
        multiLosses: { type: Number, default: 0 },
        xp: { type: Number, default: 0 },
        level: { type: Number, default: 1 },
        skrPoints: { type: Number, default: 0 },
        totalClaimedSkrPoints: { type: Number, default: 0 },
        retroSkrPointsGranted: { type: Boolean, default: false }
    });
    User = mongoose.model('User', userSchema);

    const claimRecordSchema = new mongoose.Schema({
        wallet: { type: String, required: true, index: true },
        name: { type: String, default: '' },
        amountSkr: { type: Number, required: true },
        signature: { type: String, required: true },
        createdAt: { type: Date, default: Date.now }
    });
    ClaimRecord = mongoose.model('ClaimRecord', claimRecordSchema);

    const tournamentRecordSchema = new mongoose.Schema({
        tournamentId: { type: String, required: true, unique: true },
        name: { type: String, required: true },
        maxPlayers: { type: Number, default: 0 },
        entryFeeSkr: { type: Number, default: 0 },
        totalPotSkr: { type: Number, default: 0 },
        firstPrizeSkr: { type: Number, default: 0 },
        secondPrizeSkr: { type: Number, default: 0 },
        organizerFeeSkr: { type: Number, default: 0 },
        feeSkr: { type: Number, default: 0 },
        creatorWallet: { type: String, default: '' },
        creatorName: { type: String, default: '' },
        firstPlace: { type: Object, default: null },
        secondPlace: { type: Object, default: null },
        organizerPayout: { type: Object, default: null },
        completedAt: { type: Date, default: Date.now }
    });
    TournamentRecord = mongoose.model('TournamentRecord', tournamentRecordSchema);

    const tournamentStateSchema = new mongoose.Schema({
        tournamentId: { type: String, required: true, unique: true, index: true },
        status: { type: String, index: true },
        data: { type: mongoose.Schema.Types.Mixed, required: true },
        updatedAt: { type: Date, default: Date.now }
    });
    TournamentState = mongoose.model('TournamentState', tournamentStateSchema);

    const matchHistorySchema = new mongoose.Schema({
        roomId: { type: String, required: true, unique: true },
        mode: { type: String, enum: ['free', 'stake'], default: 'free' },
        stakeSkr: { type: Number, default: 0 },
        totalPotSkr: { type: Number, default: 0 },
        feeSkr: { type: Number, default: 0 },
        payoutSkr: { type: Number, default: 0 },
        winnerWallet: { type: String, required: true, index: true },
        winnerName: { type: String, default: '' },
        loserWallet: { type: String, required: true, index: true },
        loserName: { type: String, default: '' },
        reason: { type: String, default: 'win' },
        payoutSig: { type: String, default: null },
        createdAt: { type: Date, default: Date.now }
    });
    MatchHistory = mongoose.model('MatchHistory', matchHistorySchema);

    const stakeMatchSchema = new mongoose.Schema({
        roomId: { type: String, required: true, unique: true },
        stakeSkr: { type: Number, required: true },
        totalPotSkr: { type: Number, required: true },
        feeSkr: { type: Number, required: true },
        payoutSkr: { type: Number, required: true },
        whiteWallet: { type: String, required: true },
        whiteName: { type: String, default: '' },
        whiteDepositSig: { type: String, default: null },
        redWallet: { type: String, required: true },
        redName: { type: String, default: '' },
        redDepositSig: { type: String, default: null },
        status: { type: String, default: 'playing' }, // playing, paid, payout_failed, refunded
        winnerWallet: { type: String, default: null },
        winnerName: { type: String, default: null },
        payoutSig: { type: String, default: null },
        payoutError: { type: String, default: null },
        settleReason: { type: String, default: null },
        createdAt: { type: Date, default: Date.now },
        updatedAt: { type: Date, default: Date.now }
    });
    StakeMatch = mongoose.model('StakeMatch', stakeMatchSchema);
} else {
    console.log('[SERVER] No MONGO_URI. Using local LowDB (db.json). NOT PERSISTENT ON RENDER!');
    const low = require('lowdb');
    const FileSync = require('lowdb/adapters/FileSync');
    const adapter = new FileSync('db.json');
    db = low(adapter);
    db.defaults({ users: [] }).write();
}

// --- DB HELPERS (ASYNC) ---

const hasVerifiedSkrDomain = (name) => typeof name === 'string' && name.trim().toLowerCase().endsWith('.skr');

const migrateRetroactiveSkrPoints = async () => {
    if (dbType !== 'mongo' || !User) return;
    const pendingUsers = await User.find({ retroSkrPointsGranted: { $ne: true } });
    let migratedCount = 0;
    let totalPointsGranted = 0;
    for (const u of pendingUsers) {
        const effectiveLevel = Math.max(u.level || 1, Math.floor((u.xp || 0) / 100) + 1);
        const expectedRetro = Math.max(0, (effectiveLevel - 1) * LEVEL_UP_SKR_REWARD);
        const alreadyAccounted = (u.skrPoints || 0) + (u.totalClaimedSkrPoints || 0);
        const delta = Math.max(0, expectedRetro - alreadyAccounted);
        u.level = effectiveLevel;
        if (delta > 0) {
            u.skrPoints = (u.skrPoints || 0) + delta;
            totalPointsGranted += delta;
        }
        u.retroSkrPointsGranted = true;
        await u.save();
        migratedCount++;
    }
    if (migratedCount > 0) {
        console.log(`[MIGRATION] Retroactively allocated ${totalPointsGranted} SKR Points across ${migratedCount} existing users.`);
    }
};

const getUser = async (wallet) => {
    if (dbType === 'mongo') {
        let user = await User.findOne({ wallet });
        if (!user) {
            console.log(`[SERVER-MONGO] Creating new user for ${wallet}`);
            user = new User({
                wallet,
                wins: 0,
                losses: 0,
                xp: 0,
                level: 1,
                skrPoints: 0,
                totalClaimedSkrPoints: 0,
                retroSkrPointsGranted: true,
                name: '',
                avatar: null
            });
            await user.save();
        } else if (user.retroSkrPointsGranted !== true) {
            const effectiveLevel = Math.max(user.level || 1, Math.floor((user.xp || 0) / 100) + 1);
            const expectedRetro = Math.max(0, (effectiveLevel - 1) * LEVEL_UP_SKR_REWARD);
            const alreadyAccounted = (user.skrPoints || 0) + (user.totalClaimedSkrPoints || 0);
            const delta = Math.max(0, expectedRetro - alreadyAccounted);
            user.level = effectiveLevel;
            if (delta > 0) user.skrPoints = (user.skrPoints || 0) + delta;
            user.retroSkrPointsGranted = true;
            await user.save();
        }
        return user.toObject(); // Return plain object
    } else {
        const rec = db.get('users').find({ wallet });
        const user = rec.value();
        if (!user) {
            console.log(`[SERVER-LOWDB] Creating new user for ${wallet}`);
            const newUser = {
                wallet,
                wins: 0,
                losses: 0,
                xp: 0,
                level: 1,
                skrPoints: 0,
                totalClaimedSkrPoints: 0,
                retroSkrPointsGranted: true,
                name: '',
                avatar: null
            };
            db.get('users').push(newUser).write();
            return newUser;
        }
        if (user.retroSkrPointsGranted !== true) {
            const effectiveLevel = Math.max(user.level || 1, Math.floor((user.xp || 0) / 100) + 1);
            const expectedRetro = Math.max(0, (effectiveLevel - 1) * LEVEL_UP_SKR_REWARD);
            const alreadyAccounted = (user.skrPoints || 0) + (user.totalClaimedSkrPoints || 0);
            const delta = Math.max(0, expectedRetro - alreadyAccounted);
            const updates = {
                level: effectiveLevel,
                skrPoints: (user.skrPoints || 0) + delta,
                retroSkrPointsGranted: true
            };
            rec.assign(updates).write();
            return { ...user, ...updates };
        }
        return user;
    }
};

const formatUserStats = (user) => ({
    wins: user?.wins || 0,
    losses: user?.losses || 0,
    singleWins: user?.singleWins || 0,
    singleLosses: user?.singleLosses || 0,
    multiWins: user?.multiWins || 0,
    multiLosses: user?.multiLosses || 0,
    xp: user?.xp || 0,
    level: user?.level || 1,
    skrPoints: user?.skrPoints || 0,
    totalClaimedSkrPoints: user?.totalClaimedSkrPoints || 0
});

const recordMultiplayerMatch = async ({ game, winnerData, loserData, reason = 'win', payoutSig = null }) => {
    if (!game || !winnerData || !loserData) return;
    if (!winnerData.wallet || !loserData.wallet) return;
    if (winnerData.wallet.startsWith('Guest') || loserData.wallet.startsWith('Guest')) return;
    const stakeSkr = Number(game.stakeSkr || 0);
    const isStake = stakeSkr > 0;
    const totalPotSkr = isStake ? roundSkr(stakeSkr * 2) : 0;
    const feeSkr = isStake ? roundSkr(totalPotSkr * PLATFORM_FEE_RATE) : 0;
    const payoutSkr = isStake ? roundSkr(totalPotSkr - feeSkr) : 0;

    if (dbType === 'mongo' && MatchHistory) {
        try {
            await MatchHistory.updateOne(
                { roomId: game.id },
                {
                    $setOnInsert: {
                        roomId: game.id,
                        mode: isStake ? 'stake' : 'free',
                        stakeSkr,
                        totalPotSkr,
                        feeSkr,
                        payoutSkr,
                        winnerWallet: winnerData.wallet,
                        winnerName: winnerData.name || formatShortWallet(winnerData.wallet),
                        loserWallet: loserData.wallet,
                        loserName: loserData.name || formatShortWallet(loserData.wallet),
                        reason,
                        createdAt: new Date()
                    },
                    ...(payoutSig ? { $set: { payoutSig } } : {})
                },
                { upsert: true }
            );
        } catch (err) {
            console.error('[HISTORY] MatchHistory save error:', err.message);
        }
    }
};

const LEVEL_UP_SKR_REWARD = 30; // +30 SKR Points per level up (1 SKR Point = 1 SKR)
const XP_RULES = {
    single: { win: 10, loss: 5 },
    multi_free: { win: 20, loss: 5 },
    multi_stake: { win: 30, loss: 5 }
};

const resolveXpGain = (result, mode = 'multi_free') => {
    const normalized = mode === 'multi' ? 'multi_free' : mode;
    const rule = XP_RULES[normalized] || XP_RULES.multi_free;
    return result === 'win' ? rule.win : rule.loss;
};

const updateStats = async (wallet, result, mode = 'multi_free') => {
    // result = 'win' or 'loss', mode = 'single' | 'multi_free' | 'multi_stake'
    const xpGain = resolveXpGain(result, mode);
    const isSingle = mode === 'single';

    if (dbType === 'mongo') {
        const user = await User.findOne({ wallet });
        if (user) {
            const oldLevel = user.level || (Math.floor((user.xp || 0) / 100) + 1);
            if (result === 'win') {
                user.wins = (user.wins || 0) + 1;
                user.xp = (user.xp || 0) + xpGain;
                if (isSingle) user.singleWins = (user.singleWins || 0) + 1;
                else user.multiWins = (user.multiWins || 0) + 1;
            } else {
                user.losses = (user.losses || 0) + 1;
                user.xp = (user.xp || 0) + xpGain;
                if (isSingle) user.singleLosses = (user.singleLosses || 0) + 1;
                else user.multiLosses = (user.multiLosses || 0) + 1;
            }
            const newLevel = Math.floor(user.xp / 100) + 1;
            let rewardSkrPoints = 0;
            if (newLevel > oldLevel) {
                const levelsGained = newLevel - oldLevel;
                rewardSkrPoints = levelsGained * LEVEL_UP_SKR_REWARD;
                user.level = newLevel;
                user.skrPoints = (user.skrPoints || 0) + rewardSkrPoints;
            }
            await user.save();
            console.log(`[SERVER-MONGO] Updated stats (${mode} ${result} +${xpGain}XP) for ${wallet}${rewardSkrPoints > 0 ? ` | LEVEL UP ${oldLevel}->${newLevel} (+${rewardSkrPoints} SKR pts)` : ''}`);
            return { xpGain, oldLevel, newLevel: user.level, leveledUp: rewardSkrPoints > 0, rewardSkrPoints };
        }
    } else {
        const user = db.get('users').find({ wallet });
        if (user.value()) {
            const current = user.value();
            const oldLevel = current.level || (Math.floor((current.xp || 0) / 100) + 1);
            let updates = {};
            if (result === 'win') {
                updates.wins = (current.wins || 0) + 1;
                updates.xp = (current.xp || 0) + xpGain;
                if (isSingle) updates.singleWins = (current.singleWins || 0) + 1;
                else updates.multiWins = (current.multiWins || 0) + 1;
            } else {
                updates.losses = (current.losses || 0) + 1;
                updates.xp = (current.xp || 0) + xpGain;
                if (isSingle) updates.singleLosses = (current.singleLosses || 0) + 1;
                else updates.multiLosses = (current.multiLosses || 0) + 1;
            }
            const newLevel = Math.floor(updates.xp / 100) + 1;
            let rewardSkrPoints = 0;
            if (newLevel > oldLevel) {
                const levelsGained = newLevel - oldLevel;
                rewardSkrPoints = levelsGained * LEVEL_UP_SKR_REWARD;
                updates.level = newLevel;
                updates.skrPoints = (current.skrPoints || 0) + rewardSkrPoints;
            }
            user.assign(updates).write();
            console.log(`[SERVER-LOWDB] Updated stats (${mode} ${result} +${xpGain}XP) for ${wallet}`);
            return { xpGain, oldLevel, newLevel: updates.level || oldLevel, leveledUp: rewardSkrPoints > 0, rewardSkrPoints };
        }
    }
    return { xpGain: 0, oldLevel: 1, newLevel: 1, leveledUp: false, rewardSkrPoints: 0 };
};

const emitProfileUpdate = (targetSocketId, user, statRes = null) => {
    if (!targetSocketId || !user) return;
    const payload = {
        name: user.name,
        avatar: user.avatar,
        stats: formatUserStats(user)
    };
    if (statRes && statRes.leveledUp && statRes.rewardSkrPoints > 0) {
        payload.levelUp = {
            oldLevel: statRes.oldLevel,
            newLevel: statRes.newLevel,
            rewardSkrPoints: statRes.rewardSkrPoints,
            totalSkrPoints: user.skrPoints || 0
        };
    }
    io.to(targetSocketId).emit('user_profile_update', payload);
};

const updateUserProfile = async (wallet, name, avatar) => {
    if (dbType === 'mongo') {
        const updates = {};
        if (name !== undefined && name !== null) updates.name = name;
        if (avatar !== undefined && avatar !== null) updates.avatar = avatar;

        if (Object.keys(updates).length > 0) {
            await User.updateOne({ wallet }, updates);
            console.log(`[SERVER-MONGO] Profile updated for ${wallet}`);
        }
    } else {
        const updates = {};
        if (name !== undefined && name !== null) updates.name = name;
        if (avatar !== undefined && avatar !== null) updates.avatar = avatar;

        if (Object.keys(updates).length > 0) {
            db.get('users').find({ wallet }).assign(updates).write();
            console.log(`[SERVER-LOWDB] Profile updated for ${wallet}`);
        }
    }
};

const applyVerifiedSkrDomainToDb = async (wallet, skrDomain) => {
    if (!wallet || !hasVerifiedSkrDomain(skrDomain)) return;
    await updateUserProfile(wallet, skrDomain);
    if (dbType === 'mongo') {
        try {
            if (MatchHistory) {
                await Promise.all([
                    MatchHistory.updateMany({ winnerWallet: wallet }, { $set: { winnerName: skrDomain } }),
                    MatchHistory.updateMany({ loserWallet: wallet }, { $set: { loserName: skrDomain } })
                ]);
            }
            if (ClaimRecord) {
                await ClaimRecord.updateMany({ wallet }, { $set: { name: skrDomain } });
            }
        } catch (err) {
            console.warn(`[ANS-SKR] History/Claim name backfill warning for ${wallet}:`, err.message);
        }
    }
    const activeSid = onlineWallets.get(wallet);
    if (activeSid) {
        const presence = onlineUsersMap.get(activeSid);
        if (presence) {
            presence.name = skrDomain;
            onlineUsersMap.set(activeSid, presence);
        }
        try {
            const refreshedUser = await getUser(wallet);
            emitProfileUpdate(activeSid, refreshedUser, null);
        } catch (e) { }
    }
};

let skrBulkSyncRunning = false;
let lastSkrBulkSyncResult = null;

const syncAllUsersSkrDomains = async ({ forceRefresh = false } = {}) => {
    if (skrBulkSyncRunning) {
        return { ok: true, alreadyRunning: true, lastResult: lastSkrBulkSyncResult };
    }
    skrBulkSyncRunning = true;
    const startedAt = Date.now();
    let totalUsers = 0;
    let alreadySkr = 0;
    let scanned = 0;
    let updated = 0;
    let unchanged = 0;
    let errors = 0;
    const updatedList = [];

    try {
        let allUsers = [];
        if (dbType === 'mongo' && User) {
            allUsers = await User.find({
                wallet: { $exists: true, $ne: null, $not: /^Guest/ }
            }).select('wallet name').lean();
        } else if (db) {
            allUsers = (db.get('users').value() || []).filter(u => u.wallet && !u.wallet.startsWith('Guest'));
        }

        totalUsers = allUsers.length;
        const candidates = [];
        for (const u of allUsers) {
            if (hasVerifiedSkrDomain(u.name)) {
                alreadySkr++;
            } else {
                candidates.push(u);
            }
        }

        console.log(`[SKR-SYNC] Starting bulk .skr sync: ${candidates.length} non-.skr users out of ${totalUsers} total (${alreadySkr} already .skr).`);

        for (let i = 0; i < candidates.length; i++) {
            const u = candidates[i];
            scanned++;
            const res = await resolveVerifiedSkrDomainOnServer(u.wallet, forceRefresh);
            if (res.ok && res.domain) {
                await applyVerifiedSkrDomainToDb(u.wallet, res.domain);
                updated++;
                updatedList.push({
                    wallet: u.wallet,
                    oldName: u.name || formatShortWallet(u.wallet),
                    newName: res.domain
                });
                console.log(`[SKR-SYNC] Updated ${u.wallet}: "${u.name || ''}" -> "${res.domain}"`);
            } else if (!res.ok) {
                errors++;
            } else {
                unchanged++;
            }

            // Gentle throttle between RPC calls to avoid Solana public RPC 429 limits
            if (i < candidates.length - 1) {
                await new Promise(r => setTimeout(r, 350));
            }
        }

        if (updated > 0) {
            broadcastOnlinePlayers();
        }

        lastSkrBulkSyncResult = {
            ok: true,
            totalUsers,
            alreadySkr,
            scanned,
            updated,
            unchanged,
            errors,
            updatedList,
            durationMs: Date.now() - startedAt,
            completedAt: Date.now()
        };
        console.log(`[SKR-SYNC] Completed in ${lastSkrBulkSyncResult.durationMs}ms: updated=${updated}, unchanged=${unchanged}, errors=${errors}.`);
        return lastSkrBulkSyncResult;
    } catch (err) {
        console.error('[SKR-SYNC] Bulk sync error:', err.message);
        return { ok: false, error: err.message, scanned, updated, unchanged, errors, updatedList };
    } finally {
        skrBulkSyncRunning = false;
    }
};

const getLeaderboard = async () => {
    let users;
    if (dbType === 'mongo') {
        users = await User.find({
            wallet: { $not: /^Guest/ } // Filter out wallets starting with "Guest"
        })
            .sort({ xp: -1 }) // Descending XP
            .limit(100)
            .lean();
    } else {
        const rawUsers = db.get('users').value();
        users = rawUsers
            .filter(u => u.wallet && !u.wallet.startsWith('Guest'))
            .sort((a, b) => b.xp - a.xp)
            .slice(0, 100);
    }

    // Add online status
    const result = users.map(u => ({
        ...u,
        isOnline: onlineWallets.has(u.wallet)
    }));

    console.log(`[LEADERBOARD] Serving ${result.length} players. Online wallets: ${Array.from(onlineWallets.keys()).join(', ')}`);
    return result;
};


// --- API ROUTES ---

app.get('/leaderboard', async (req, res) => {
    try {
        const users = await getLeaderboard();
        console.log(`[SERVER] Leaderboard request. Users found: ${users.length}`);
        res.json(users);
    } catch (e) {
        console.error("Leaderboard Error:", e);
        res.status(500).json([]);
    }
});

app.get('/online-players', (req, res) => {
    const players = buildOnlinePlayersList();
    res.json({
        count: players.length,
        sockets: io.sockets.sockets.size,
        players
    });
});

app.get('/escrow-info', (req, res) => {
    res.json({
        enabled: !!escrowKeyPair,
        escrowWallet: escrowKeyPair ? escrowKeyPair.publicKey.toBase58() : null,
        skrMint: SKR_MINT_STR,
        feePercent: Math.round(PLATFORM_FEE_RATE * 100)
    });
});

// --- CLAIM SKR POINTS (1 SKR POINT = 1 SKR FROM ESCROW/REWARD WALLET) ---
const claimingWallets = new Set();

app.post('/api/claim-skr-points', async (req, res) => {
    const wallet = typeof req.body?.wallet === 'string' ? req.body.wallet.trim() : '';
    if (!wallet || wallet.startsWith('Guest')) {
        return res.status(400).json({ error: 'Connect your Solana wallet to claim SKR Points.' });
    }
    try {
        new PublicKey(wallet);
    } catch (e) {
        return res.status(400).json({ error: 'Invalid Solana wallet address.' });
    }

    // Require cryptographically verified wallet session token matching the claiming wallet
    const authToken = extractBearerToken(req);
    const verifiedWallet = verifySessionToken(authToken);
    if (!verifiedWallet || verifiedWallet !== wallet) {
        return res.status(401).json({
            error: 'Sesiune expirată sau neautentificată. Te rugăm să te reconectezi cu portofelul pentru a face CLAIM!',
            requiresReconnect: true
        });
    }

    if (!escrowKeyPair) {
        return res.status(503).json({ error: 'Reward payout wallet is not configured yet.' });
    }
    if (claimingWallets.has(wallet)) {
        return res.status(429).json({ error: 'Claim already in progress. Please wait...' });
    }

    claimingWallets.add(wallet);
    let pointsToClaim = 0;
    let userName = '';

    try {
        // Verify .skr domain ownership directly on-chain from server (DB fallback only if TLD API is unreachable)
        const dbUser = await getUser(wallet);
        const skrCheck = await resolveVerifiedSkrDomainOnServer(wallet, true);
        let verifiedSkrName = null;
        if (skrCheck.ok) {
            verifiedSkrName = skrCheck.domain;
            if (verifiedSkrName && dbUser?.name !== verifiedSkrName) {
                await updateUserProfile(wallet, verifiedSkrName, null);
            }
        } else if (hasVerifiedSkrDomain(dbUser?.name)) {
            verifiedSkrName = dbUser.name;
        }

        if (!hasVerifiedSkrDomain(verifiedSkrName)) {
            return res.status(403).json({
                error: 'Pentru a face CLAIM trebuie să ai domeniul tău nume.skr pe acest portofel!',
                requiresSkrDomain: true
            });
        }

        if (dbType === 'mongo') {
            const before = await User.findOneAndUpdate(
                { wallet, skrPoints: { $gt: 0 } },
                { $set: { skrPoints: 0 } },
                { new: false }
            );
            if (!before || !before.skrPoints || before.skrPoints <= 0) {
                return res.status(400).json({ error: 'No SKR Points available to claim yet. Level up to earn +30 SKR Points!' });
            }
            pointsToClaim = before.skrPoints;
            userName = before.name || formatShortWallet(wallet);
        } else {
            const rec = db.get('users').find({ wallet });
            const cur = rec.value();
            if (!cur || !cur.skrPoints || cur.skrPoints <= 0) {
                return res.status(400).json({ error: 'No SKR Points available to claim yet. Level up to earn +30 SKR Points!' });
            }
            pointsToClaim = cur.skrPoints;
            userName = cur.name || formatShortWallet(wallet);
            rec.assign({ skrPoints: 0 }).write();
        }

        // Send 1 SKR per SKR Point on Solana Mainnet
        const payout = await sendEscrowSkr(wallet, pointsToClaim, 'level_reward_claim');
        if (!payout.success) {
            // Rollback atomically if on-chain transfer failed
            if (dbType === 'mongo') {
                await User.updateOne({ wallet }, { $inc: { skrPoints: pointsToClaim } });
            } else {
                const rec = db.get('users').find({ wallet });
                const cur = rec.value();
                if (cur) rec.assign({ skrPoints: (cur.skrPoints || 0) + pointsToClaim }).write();
            }
            return res.status(500).json({ error: payout.error || 'On-chain SKR transfer failed. Your SKR Points were safely restored.' });
        }

        // Persist claim record & increment totalClaimedSkrPoints
        if (dbType === 'mongo') {
            await User.updateOne({ wallet }, { $inc: { totalClaimedSkrPoints: pointsToClaim } });
            if (ClaimRecord) {
                await ClaimRecord.create({
                    wallet,
                    name: userName,
                    amountSkr: pointsToClaim,
                    signature: payout.signature,
                    createdAt: new Date()
                });
            }
        } else {
            const rec = db.get('users').find({ wallet });
            const cur = rec.value();
            if (cur) rec.assign({ totalClaimedSkrPoints: (cur.totalClaimedSkrPoints || 0) + pointsToClaim }).write();
        }

        const updatedUser = await getUser(wallet);
        const activeSid = onlineWallets.get(wallet);
        if (activeSid) {
            emitProfileUpdate(activeSid, updatedUser, null);
        }

        return res.json({
            ok: true,
            amountSkr: pointsToClaim,
            signature: payout.signature,
            stats: formatUserStats(updatedUser)
        });
    } catch (err) {
        console.error('[CLAIM] Error:', err);
        return res.status(500).json({ error: err.message || 'Claim failed.' });
    } finally {
        claimingWallets.delete(wallet);
    }
});

// --- ADMIN DASHBOARD API (USERS, XP, LEVEL, SKR POINTS, CLAIMS, LIVE ESCROW BALANCE) ---
const DEFAULT_ESCROW_ADDRESS = '5sfuZoUmC9wB6mHqfwznR1XzdWGmJTKRjoBbZ5Aa2VUm';

app.get('/api/admin/overview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const requiredKey = (process.env.ADMIN_KEY || '').trim();
    if (requiredKey) {
        const provided = String(req.headers['x-admin-key'] || req.query.key || '').trim();
        if (provided !== requiredKey) {
            return res.status(401).json({ error: 'Unauthorized', requiresKey: true });
        }
    }

    try {
        // Ensure retroactive migration ran for any existing users
        if (dbType === 'mongo' && User) {
            await migrateRetroactiveSkrPoints().catch(() => { });
        }

        // 1) Fetch live on-chain Escrow SKR & SOL balance
        const escrowWalletStr = escrowKeyPair ? escrowKeyPair.publicKey.toBase58() : DEFAULT_ESCROW_ADDRESS;
        let escrowSkrBalance = null;
        let escrowSolBalance = null;
        let escrowBalanceError = null;
        try {
            const escrowPubkey = new PublicKey(escrowWalletStr);
            const escrowAta = await getAssociatedTokenAddress(SKR_MINT, escrowPubkey);
            const [solLamports, skrAccRes] = await Promise.allSettled([
                connection.getBalance(escrowPubkey, 'confirmed'),
                connection.getTokenAccountBalance(escrowAta, 'confirmed')
            ]);
            if (solLamports.status === 'fulfilled') {
                escrowSolBalance = Number((solLamports.value / 1e9).toFixed(4));
            }
            if (skrAccRes.status === 'fulfilled' && skrAccRes.value?.value) {
                const uiAmt = skrAccRes.value.value.uiAmount;
                const uiStr = skrAccRes.value.value.uiAmountString;
                escrowSkrBalance = Number.isFinite(uiAmt) ? uiAmt : parseFloat(uiStr || '0');
            } else {
                escrowSkrBalance = 0;
            }
        } catch (chainErr) {
            escrowBalanceError = chainErr.message;
        }

        // 2) Load all non-Guest users + claim records
        let rawUsers = [];
        let recentClaims = [];
        const claimsByWallet = new Map();

        if (dbType === 'mongo' && User) {
            rawUsers = await User.find({
                wallet: { $exists: true, $ne: null, $not: /^Guest/ }
            }).select('-avatar').sort({ xp: -1, wins: -1 }).lean();

            if (ClaimRecord) {
                const allClaims = await ClaimRecord.find({}).sort({ createdAt: -1 }).lean();
                recentClaims = allClaims.slice(0, 50).map(c => ({
                    wallet: c.wallet,
                    name: c.name || formatShortWallet(c.wallet),
                    amountSkr: c.amountSkr || 0,
                    signature: c.signature || '',
                    createdAt: c.createdAt
                }));
                for (const c of allClaims) {
                    const prev = claimsByWallet.get(c.wallet) || { count: 0, total: 0, lastAt: null, lastSig: null };
                    prev.count += 1;
                    prev.total += Number(c.amountSkr || 0);
                    if (!prev.lastAt) {
                        prev.lastAt = c.createdAt;
                        prev.lastSig = c.signature || null;
                    }
                    claimsByWallet.set(c.wallet, prev);
                }
            }
        } else {
            rawUsers = (db.get('users').value() || []).filter(u => u.wallet && !u.wallet.startsWith('Guest'));
            rawUsers.sort((a, b) => (b.xp || 0) - (a.xp || 0));
        }

        // 3) Build enriched user rows & totals
        let skrDomainUsers = 0;
        let walletOnlyUsers = 0;
        let totalUnclaimedSkrPoints = 0;
        let claimableNowSkrPoints = 0;
        let lockedNoSkrPoints = 0;
        let totalClaimedSkr = 0;
        let usersWhoClaimed = 0;
        let totalClaimsCount = 0;

        const users = rawUsers.map(u => {
            const name = u.name || '';
            const hasSkr = hasVerifiedSkrDomain(name);
            const xp = Number(u.xp || 0);
            const level = Math.max(Number(u.level || 1), Math.floor(xp / 100) + 1);
            const skrPoints = Number(u.skrPoints || 0);
            const claimMeta = claimsByWallet.get(u.wallet) || { count: 0, total: 0, lastAt: null, lastSig: null };
            const claimed = Math.max(Number(u.totalClaimedSkrPoints || 0), claimMeta.total);
            const hasClaimed = claimed > 0 || claimMeta.count > 0;
            const isOnline = onlineWallets.has(u.wallet);

            if (hasSkr) skrDomainUsers++;
            else walletOnlyUsers++;

            totalUnclaimedSkrPoints += skrPoints;
            if (hasSkr) claimableNowSkrPoints += skrPoints;
            else lockedNoSkrPoints += skrPoints;

            totalClaimedSkr += claimed;
            if (hasClaimed) usersWhoClaimed++;
            totalClaimsCount += claimMeta.count;

            return {
                wallet: u.wallet,
                name: name || formatShortWallet(u.wallet),
                hasSkrDomain: hasSkr,
                level,
                xp,
                wins: Number(u.wins || 0),
                losses: Number(u.losses || 0),
                singleWins: Number(u.singleWins || 0),
                singleLosses: Number(u.singleLosses || 0),
                multiWins: Number(u.multiWins || 0),
                multiLosses: Number(u.multiLosses || 0),
                skrPoints,
                totalClaimedSkrPoints: claimed,
                hasClaimed,
                claimsCount: claimMeta.count,
                lastClaimAt: claimMeta.lastAt,
                lastClaimSig: claimMeta.lastSig,
                isOnline
            };
        });

        const surplusVsClaimable = (escrowSkrBalance !== null) ? roundSkr(escrowSkrBalance - claimableNowSkrPoints) : null;
        const surplusVsTotal = (escrowSkrBalance !== null) ? roundSkr(escrowSkrBalance - totalUnclaimedSkrPoints) : null;

        res.json({
            escrow: {
                enabled: !!escrowKeyPair,
                wallet: escrowWalletStr,
                skrMint: SKR_MINT_STR,
                skrBalance: escrowSkrBalance,
                solBalance: escrowSolBalance,
                surplusVsClaimable,
                surplusVsTotal,
                error: escrowBalanceError
            },
            summary: {
                totalUsers: users.length,
                skrDomainUsers,
                walletOnlyUsers,
                onlineNow: buildOnlinePlayersList().length,
                totalUnclaimedSkrPoints,
                claimableNowSkrPoints,
                lockedNoSkrPoints,
                totalClaimedSkr,
                usersWhoClaimed,
                totalClaimsCount
            },
            users,
            recentClaims,
            updatedAt: Date.now()
        });
    } catch (err) {
        console.error('[ADMIN] Overview error:', err);
        res.status(500).json({ error: err.message || 'Failed to load admin overview.' });
    }
});

app.post('/api/admin/sync-skr-domains', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const requiredKey = (process.env.ADMIN_KEY || '').trim();
    if (requiredKey) {
        const provided = String(req.headers['x-admin-key'] || req.query.key || '').trim();
        if (provided !== requiredKey) {
            return res.status(401).json({ error: 'Unauthorized', requiresKey: true });
        }
    }
    try {
        const result = await syncAllUsersSkrDomains({ forceRefresh: true });
        res.json(result);
    } catch (err) {
        console.error('[ADMIN] Sync .skr error:', err);
        res.status(500).json({ ok: false, error: err.message || 'Failed to sync .skr domains.' });
    }
});

app.get('/api/escrow/matches', async (req, res) => {
    try {
        if (dbType === 'mongo' && StakeMatch) {
            const list = await StakeMatch.find({}).sort({ createdAt: -1 }).limit(20).lean();
            return res.json(list);
        }
        return res.json([]);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/profile/:wallet', async (req, res) => {
    try {
        const w = req.params.wallet;
        if (!w || w.startsWith('Guest')) {
            return res.status(400).json({ error: 'Invalid wallet' });
        }
        const user = await getUser(w);
        if (!hasVerifiedSkrDomain(user.name)) {
            const skrRes = await resolveVerifiedSkrDomainOnServer(w, false);
            if (skrRes.ok && skrRes.domain) {
                await updateUserProfile(w, skrRes.domain, null);
                user.name = skrRes.domain;
            }
        }
        let history = [];
        if (dbType === 'mongo' && MatchHistory) {
            const rows = await MatchHistory.find({
                $or: [{ winnerWallet: w }, { loserWallet: w }]
            }).sort({ createdAt: -1 }).limit(30).lean();

            history = rows.map((m) => {
                const won = m.winnerWallet === w;
                return {
                    roomId: m.roomId,
                    mode: m.mode || (m.stakeSkr > 0 ? 'stake' : 'free'),
                    result: won ? 'win' : 'loss',
                    opponentWallet: won ? m.loserWallet : m.winnerWallet,
                    opponentName: won ? (m.loserName || formatShortWallet(m.loserWallet)) : (m.winnerName || formatShortWallet(m.winnerWallet)),
                    stakeSkr: m.stakeSkr || 0,
                    payoutSkr: m.payoutSkr || 0,
                    feeSkr: m.feeSkr || 0,
                    reason: m.reason || 'win',
                    payoutSig: m.payoutSig || null,
                    createdAt: m.createdAt
                };
            });
        }
        let claims = [];
        let claimsTotalFromRecords = 0;
        if (dbType === 'mongo' && ClaimRecord) {
            const claimRows = await ClaimRecord.find({ wallet: w })
                .sort({ createdAt: -1 })
                .limit(50)
                .lean();
            claims = claimRows.map((c) => {
                const amt = Number(c.amountSkr || 0);
                claimsTotalFromRecords += amt;
                return {
                    amountSkr: amt,
                    signature: c.signature || null,
                    createdAt: c.createdAt
                };
            });
        }
        const statsObj = formatUserStats(user);
        statsObj.totalClaimedSkrPoints = Math.max(Number(statsObj.totalClaimedSkrPoints || 0), claimsTotalFromRecords);

        return res.json({
            wallet: user.wallet,
            name: user.name || '',
            avatar: (user.avatar && user.avatar.length <= 60000) ? user.avatar : null,
            stats: statsObj,
            history,
            claims
        });
    } catch (e) {
        console.error('[PROFILE-API] Error:', e.message);
        return res.status(500).json({ error: e.message });
    }
});

app.get('/api/users/directory', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const q = String(req.query.q || '').trim().toLowerCase();
        let rawUsers = [];
        if (dbType === 'mongo' && User) {
            rawUsers = await User.find({
                wallet: { $exists: true, $ne: null, $not: /^Guest/ }
            }).select('-avatar').sort({ xp: -1, wins: -1 }).lean();
        } else {
            rawUsers = (db.get('users').value() || []).filter(u => u.wallet && !u.wallet.startsWith('Guest'));
        }
        const list = rawUsers
            .map(u => {
                const name = u.name || formatShortWallet(u.wallet);
                const hasSkr = hasVerifiedSkrDomain(u.name);
                return {
                    wallet: u.wallet,
                    name,
                    hasSkr,
                    level: u.level || 1,
                    wins: u.wins || 0,
                    losses: u.losses || 0,
                    isOnline: onlineWallets.has(u.wallet)
                };
            })
            .filter(u => !q || u.name.toLowerCase().includes(q) || u.wallet.toLowerCase().includes(q))
            .sort((a, b) => {
                if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
                if (a.hasSkr !== b.hasSkr) return a.hasSkr ? -1 : 1;
                return b.level - a.level;
            });
        res.json({ users: list });
    } catch (e) {
        console.error('[DIRECTORY-API] Error:', e.message);
        res.json({ users: [] });
    }
});

app.get('/api/tournaments', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json({ tournaments: getSerializedTournamentsList() });
    } catch (e) {
        console.error('[TOURNAMENT-API] Error:', e.message);
        res.json({ tournaments: [] });
    }
});

app.get('/api/multiplayer/overview', async (req, res) => {
    try {
        let recentMatches = [];
        let top1v1 = [];

        if (dbType === 'mongo') {
            if (MatchHistory) {
                const rows = await MatchHistory.find({})
                    .sort({ createdAt: -1 })
                    .limit(30)
                    .lean();
                recentMatches = rows.map((m) => ({
                    roomId: m.roomId,
                    mode: m.mode || (m.stakeSkr > 0 ? 'stake' : 'free'),
                    stakeSkr: m.stakeSkr || 0,
                    payoutSkr: m.payoutSkr || 0,
                    feeSkr: m.feeSkr || 0,
                    winnerWallet: m.winnerWallet,
                    winnerName: m.winnerName || formatShortWallet(m.winnerWallet),
                    loserWallet: m.loserWallet,
                    loserName: m.loserName || formatShortWallet(m.loserWallet),
                    reason: m.reason || 'win',
                    payoutSig: m.payoutSig || null,
                    createdAt: m.createdAt
                }));
            }
            if (User) {
                const topUsers = await User.find({
                    wallet: { $not: /^Guest/ },
                    $or: [{ multiWins: { $gt: 0 } }, { multiLosses: { $gt: 0 } }]
                })
                    .sort({ multiWins: -1, multiLosses: 1, xp: -1 })
                    .limit(30)
                    .lean();

                top1v1 = topUsers.map((u) => ({
                    wallet: u.wallet,
                    name: u.name || formatShortWallet(u.wallet),
                    avatar: (u.avatar && typeof u.avatar === 'string' && u.avatar.length <= 60000) ? u.avatar : null,
                    level: u.level || 1,
                    wins: u.wins || 0,
                    losses: u.losses || 0,
                    singleWins: u.singleWins || 0,
                    singleLosses: u.singleLosses || 0,
                    multiWins: u.multiWins || 0,
                    multiLosses: u.multiLosses || 0,
                    xp: u.xp || 0
                }));
            }
        }
        return res.json({ recentMatches, top1v1 });
    } catch (e) {
        console.error('[MULTI-OVERVIEW] Error:', e.message);
        return res.status(500).json({ recentMatches: [], top1v1: [] });
    }
});

app.post('/api/escrow/build-stake-tx', async (req, res) => {
    try {
        if (!escrowKeyPair) {
            return res.status(503).json({ error: 'Escrow wallet is not configured on the server yet.' });
        }
        const { wallet, stakeSkr } = req.body || {};
        const numericStake = Number(stakeSkr);
        if (!wallet || typeof wallet !== 'string') {
            return res.status(400).json({ error: 'Missing wallet address.' });
        }
        if (!Number.isFinite(numericStake) || numericStake <= 0 || numericStake > 100000) {
            return res.status(400).json({ error: 'Invalid SKR stake amount.' });
        }

        const playerPubkey = new PublicKey(wallet);
        const escrowPubkey = escrowKeyPair.publicKey;
        const fromAta = await getAssociatedTokenAddress(SKR_MINT, playerPubkey);
        const toAta = await getAssociatedTokenAddress(SKR_MINT, escrowPubkey);
        const amountUnits = BigInt(Math.round(numericStake * SKR_MULTIPLIER));

        // Check player's SKR balance before building transaction
        try {
            const playerAcc = await getAccount(connection, fromAta);
            if (playerAcc.amount < amountUnits) {
                const haveSkr = Number(playerAcc.amount) / SKR_MULTIPLIER;
                return res.status(400).json({
                    error: `Insufficient SKR balance (have ${haveSkr.toFixed(2)} SKR, need ${numericStake} SKR).`
                });
            }
        } catch (e) {
            return res.status(400).json({ error: `No SKR token account found for your wallet (need ${numericStake} SKR).` });
        }

        const tx = new Transaction();
        // Only add ATA creation if escrow ATA doesn't exist yet — keeps tx compact (1 instruction) for Blowfish/Lighthouse
        try {
            await getAccount(connection, toAta);
        } catch (e) {
            tx.add(createAssociatedTokenAccountIdempotentInstruction(playerPubkey, toAta, escrowPubkey, SKR_MINT));
        }

        tx.add(createTransferInstruction(fromAta, toAta, playerPubkey, amountUnits));

        const { blockhash } = await connection.getLatestBlockhash('confirmed');
        tx.recentBlockhash = blockhash;
        tx.feePayer = playerPubkey;

        const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
        return res.json({
            transactionBase64: serialized.toString('base64'),
            escrowWallet: escrowPubkey.toBase58(),
            stakeSkr: numericStake
        });
    } catch (e) {
        console.error('[ESCROW-BUILD-TX] Error:', e);
        return res.status(500).json({ error: e.message || 'Failed to build SKR stake transaction.' });
    }
});

const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 5e6,
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// --- STATE MANAGEMENT ---
let waitingPlayer = null;
const activeLobbies = {};
const games = {};
const disconnectTimers = {};

const formatShortWallet = (w) => {
    if (!w) return 'Player';
    if (w.startsWith('Guest')) return w;
    return w.length > 10 ? `${w.slice(0, 4)}...${w.slice(-4)}` : w;
};

const getActiveMultiMatchInfo = (socketId, wallet) => {
    for (const game of Object.values(games)) {
        if (!game || !game.playerData) continue;
        const entries = Object.entries(game.playerData);
        const meEntry = entries.find(([pid, pdata]) => pid === socketId || (wallet && pdata && pdata.wallet === wallet));
        if (meEntry) {
            const oppEntry = entries.find(([pid]) => pid !== meEntry[0]);
            const oppData = oppEntry ? oppEntry[1] : null;
            const oppName = (oppData && oppData.name) ? oppData.name : formatShortWallet(oppData?.wallet);
            return { inMulti: true, opponentName: oppName };
        }
    }
    return { inMulti: false, opponentName: null };
};

const buildOnlinePlayersList = () => {
    const byWallet = new Map();
    for (const [sid, info] of onlineUsersMap.entries()) {
        if (!io.sockets.sockets.has(sid)) {
            onlineUsersMap.delete(sid);
            continue;
        }
        if (!info || !info.wallet || info.wallet.startsWith('Guest')) continue;

        const multiInfo = getActiveMultiMatchInfo(sid, info.wallet);
        const effectiveStatus = multiInfo.inMulti ? 'multi' : (info.status === 'single' ? 'single' : 'available');
        byWallet.set(info.wallet, {
            wallet: info.wallet,
            name: info.name || formatShortWallet(info.wallet),
            avatar: (info.avatar && typeof info.avatar === 'string' && info.avatar.length <= 60000) ? info.avatar : null,
            level: info.level || 1,
            wins: info.wins || 0,
            losses: info.losses || 0,
            status: effectiveStatus,
            opponentName: multiInfo.inMulti ? multiInfo.opponentName : null
        });
    }

    const order = { available: 0, single: 1, multi: 2 };
    return Array.from(byWallet.values()).sort((a, b) => {
        const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
        if (diff !== 0) return diff;
        return (b.level || 1) - (a.level || 1);
    });
};

const broadcastOnlinePlayers = () => {
    const players = buildOnlinePlayersList();
    io.emit('online_players_update', players);
    io.emit('online_count_update', { count: players.length, sockets: io.sockets.sockets.size });
};

// Cancel a pending stake room & automatically refund any player who already deposited on-chain
const cancelPendingStakeRoom = async (roomId, reasonText) => {
    const room = pendingStakeRooms[roomId];
    if (!room) return;
    if (room.timeout) clearTimeout(room.timeout);
    delete pendingStakeRooms[roomId];

    const playerEntries = Object.entries(room.players);
    for (const [sid, p] of playerEntries) {
        if (p.paid && p.wallet) {
            io.to(sid).emit('stake_cancelled', {
                roomId,
                reason: `${reasonText} Refunding your ${room.stakeSkr} SKR...`,
                refunding: true
            });
            const refund = await sendEscrowSkr(p.wallet, room.stakeSkr, 'refund');
            io.to(sid).emit('stake_refund_result', {
                roomId,
                amountSkr: room.stakeSkr,
                success: refund.success,
                signature: refund.signature || null,
                error: refund.error || null
            });
        } else {
            io.to(sid).emit('stake_cancelled', {
                roomId,
                reason: reasonText,
                refunding: false
            });
        }
    }
};

// Settle a completed staked 1v1 match: pay winner 95% of total pot (5% platform fee retained in escrow)
const settleStakedMatch = async (game, winnerSocketId, reason = 'win') => {
    if (!game || game.tournamentId) return; // Tournament pots settle 70%/25% at the Final
    if (!game.stakeSkr || game.stakeSkr <= 0) return;
    if (game.payoutProcessed) return;
    game.payoutProcessed = true;

    const winnerData = game.playerData[winnerSocketId];
    if (!winnerData || !winnerData.wallet || winnerData.wallet.startsWith('Guest')) return;

    const totalPotSkr = roundSkr(game.stakeSkr * 2);
    const feeSkr = roundSkr(totalPotSkr * PLATFORM_FEE_RATE);
    const payoutSkr = roundSkr(totalPotSkr - feeSkr);
    const winnerWallet = winnerData.wallet;
    const winnerName = winnerData.name || formatShortWallet(winnerWallet);

    console.log(`[ESCROW-SETTLE] room=${game.id} reason=${reason} winner=${winnerName} (${winnerWallet}) pot=${totalPotSkr} fee5%=${feeSkr} payout=${payoutSkr} SKR`);

    // Notify both players immediately that payout is in progress
    io.to(game.id).emit('stake_payout_processing', {
        roomId: game.id,
        winnerWallet,
        winnerName,
        stakeSkr: game.stakeSkr,
        totalPotSkr,
        feeSkr,
        payoutSkr
    });

    const result = await sendEscrowSkr(winnerWallet, payoutSkr, 'winner_payout');

    if (dbType === 'mongo' && StakeMatch) {
        try {
            await StakeMatch.updateOne(
                { roomId: game.id },
                {
                    $set: {
                        status: result.success ? 'paid' : 'payout_failed',
                        winnerWallet,
                        winnerName,
                        payoutSig: result.signature || null,
                        payoutError: result.error || null,
                        settleReason: reason,
                        updatedAt: new Date()
                    }
                }
            );
        } catch (dbErr) {
            console.error('[ESCROW-SETTLE] DB update error:', dbErr.message);
        }
    }
    if (dbType === 'mongo' && MatchHistory && result.signature) {
        try {
            await MatchHistory.updateOne({ roomId: game.id }, { $set: { payoutSig: result.signature } });
        } catch (e) {}
    }

    const payload = {
        roomId: game.id,
        winnerWallet,
        winnerName,
        stakeSkr: game.stakeSkr,
        totalPotSkr,
        feeSkr,
        payoutSkr,
        success: result.success,
        signature: result.signature || null,
        error: result.error || null
    };
    io.to(game.id).emit('stake_payout_result', payload);
    // Also emit directly to winner's current active socket in case of reconnect
    const liveWinnerSid = onlineWallets.get(winnerWallet);
    if (liveWinnerSid) {
        io.to(liveWinnerSid).emit('stake_payout_result', payload);
    }
};

// Helper to clear lobby for a specific socket OR wallet
const clearLobby = (socketId, wallet = null) => {
    let cleared = false;

    // 1. Precise check by Room ID
    const lobbyRoomId = `lobby_${socketId}`;
    if (activeLobbies[lobbyRoomId]) {
        delete activeLobbies[lobbyRoomId];
        cleared = true;
    }

    // 2. Thorough search by Wallet (Handle stalls/reconnects)
    if (wallet) {
        for (const rid in activeLobbies) {
            if (activeLobbies[rid].hostData?.wallet === wallet) {
                delete activeLobbies[rid];
                cleared = true;
            }
        }
    }

    if (cleared) {
        io.emit('lobby_list_update', Object.values(activeLobbies));
        console.log(`[SERVER] Lobbies cleared for wallet: ${wallet} / socket: ${socketId}`);
    }
    return cleared;
};

// --- ROUND-ROBIN INVITE TOURNAMENTS (60% 1ST · 25% 2ND · 10% ORGANIZER · 5% PLATFORM) ---
const tournaments = {};                    // tournamentId -> tournament object
const pendingTournamentChallenges = new Map(); // `${tournamentId}:${fromWallet}->${targetWallet}` -> { createdAt }

const saveTournamentToDb = async (t) => {
    if (!t || dbType !== 'mongo' || !TournamentState) return;
    try {
        await TournamentState.updateOne(
            { tournamentId: t.id },
            { $set: { tournamentId: t.id, status: t.status, data: t, updatedAt: new Date() } },
            { upsert: true }
        );
    } catch (e) {
        console.error('[TOURNAMENT] DB save error:', e.message);
    }
};

const loadTournamentsFromDb = async () => {
    if (dbType !== 'mongo' || !TournamentState) return;
    try {
        const docs = await TournamentState.find({
            status: { $in: ['open', 'in_progress', 'completed'] }
        }).sort({ updatedAt: -1 }).limit(40).lean();
        let loaded = 0;
        for (const d of docs) {
            if (d.data && d.data.id) {
                tournaments[d.data.id] = d.data;
                loaded++;
            }
        }
        if (loaded > 0) console.log(`[TOURNAMENT] Loaded ${loaded} persisted tournament(s) from MongoDB.`);
    } catch (e) {
        console.error('[TOURNAMENT] DB load error:', e.message);
    }
};

const getSerializedTournamentsList = () => {
    const all = Object.values(tournaments)
        .filter(t => t && t.status !== 'cancelled')
        .sort((a, b) => {
            const rank = (s) => (s === 'in_progress' ? 0 : (s === 'open' ? 1 : 2));
            const rDiff = rank(a.status) - rank(b.status);
            if (rDiff !== 0) return rDiff;
            return (b.createdAt || 0) - (a.createdAt || 0);
        });
    const active = all.filter(t => t.status === 'open' || t.status === 'in_progress');
    const done = all.filter(t => t.status === 'completed').slice(0, 12);
    return [...active, ...done].map(tournamentEngine.serializeTournament);
};

const broadcastTournaments = () => {
    io.emit('tournaments_update', getSerializedTournamentsList());
};

const emitTournamentUpdateToMembers = (tournament, eventName = 'tournament_update', extra = {}) => {
    const serialized = tournamentEngine.serializeTournament(tournament);
    const notified = new Set();
    for (const p of (tournament.players || [])) {
        notified.add(p.wallet);
        const sid = onlineWallets.get(p.wallet);
        if (sid) io.to(sid).emit(eventName, { tournament: serialized, ...extra });
    }
    for (const inv of (tournament.invitedPlayers || [])) {
        if (notified.has(inv.wallet)) continue;
        const sid = onlineWallets.get(inv.wallet);
        if (sid) io.to(sid).emit(eventName, { tournament: serialized, ...extra });
    }
    broadcastTournaments();
};

const emitPendingTournamentInvitesForWallet = (targetSocket, wallet) => {
    if (!targetSocket || !wallet || wallet.startsWith('Guest')) return;
    const pending = [];
    for (const t of Object.values(tournaments)) {
        if (!t || t.status !== 'open') continue;
        const inv = (t.invitedPlayers || []).find(i => i.wallet === wallet && i.status === 'pending');
        if (inv) {
            pending.push(tournamentEngine.serializeTournament(t));
        }
    }
    if (pending.length > 0) {
        targetSocket.emit('tournament_pending_invites', { invites: pending });
    }
};

const cancelAndRefundTournament = async (tournamentId, reason = 'Tournament cancelled.') => {
    const t = tournaments[tournamentId];
    if (!t || t.status !== 'open') return;
    if ((t.matches || []).length > 0) return; // Never cancel after matches have been played
    t.status = 'cancelled';
    await saveTournamentToDb(t);

    const paidPlayers = t.players.filter(p => t.entryFeeSkr > 0 && p.paid);
    for (const p of paidPlayers) {
        const ref = await sendEscrowSkr(p.wallet, t.entryFeeSkr, 'tournament_cancel_refund');
        const sid = onlineWallets.get(p.wallet);
        if (sid) {
            io.to(sid).emit('tournament_cancelled', {
                tournamentId,
                name: t.name,
                reason,
                refundSkr: t.entryFeeSkr,
                refundSuccess: ref.success,
                refundSig: ref.signature || null
            });
        }
    }
    for (const p of t.players.filter(p => !(t.entryFeeSkr > 0 && p.paid))) {
        const sid = onlineWallets.get(p.wallet);
        if (sid) {
            io.to(sid).emit('tournament_cancelled', { tournamentId, name: t.name, reason, refundSkr: 0 });
        }
    }
    delete tournaments[tournamentId];
    broadcastTournaments();
};

const settleCompletedTournament = async (t) => {
    if (!t || t.status !== 'completed') return;

    // AUTOMATIC ON-CHAIN PAYOUTS: 60% 1ST · 25% 2ND · 10% ORGANIZER · 5% PLATFORM FEE
    if (t.entryFeeSkr > 0 && !t.payoutProcessed) {
        t.payoutProcessed = true;
        if (t.firstPlace && t.firstPlace.payoutSkr > 0) {
            const pay1 = await sendEscrowSkr(t.firstPlace.wallet, t.firstPlace.payoutSkr, 'tournament_1st_60pct');
            t.firstPlace.payoutSig = pay1.signature || null;
            t.firstPlace.payoutError = pay1.success ? null : (pay1.error || 'Payout failed');
        }
        if (t.secondPlace && t.secondPlace.payoutSkr > 0) {
            const pay2 = await sendEscrowSkr(t.secondPlace.wallet, t.secondPlace.payoutSkr, 'tournament_2nd_25pct');
            t.secondPlace.payoutSig = pay2.signature || null;
            t.secondPlace.payoutError = pay2.success ? null : (pay2.error || 'Payout failed');
        }
        if (t.organizerPayout && t.organizerPayout.payoutSkr > 0 && t.creatorWallet && !t.creatorWallet.startsWith('Guest')) {
            const payOrg = await sendEscrowSkr(t.creatorWallet, t.organizerPayout.payoutSkr, 'tournament_organizer_10pct');
            t.organizerPayout.payoutSig = payOrg.signature || null;
            t.organizerPayout.payoutError = payOrg.success ? null : (payOrg.error || 'Payout failed');
        }
    }

    await saveTournamentToDb(t);

    if (dbType === 'mongo' && TournamentRecord) {
        try {
            await TournamentRecord.updateOne(
                { tournamentId: t.id },
                {
                    $set: {
                        tournamentId: t.id,
                        name: t.name,
                        maxPlayers: t.players.length,
                        entryFeeSkr: t.entryFeeSkr,
                        totalPotSkr: t.totalPotSkr,
                        firstPrizeSkr: t.firstPrizeSkr,
                        secondPrizeSkr: t.secondPrizeSkr,
                        organizerFeeSkr: t.organizerFeeSkr,
                        feeSkr: t.platformFeeSkr,
                        creatorWallet: t.creatorWallet,
                        creatorName: t.creatorName,
                        firstPlace: t.firstPlace,
                        secondPlace: t.secondPlace,
                        organizerPayout: t.organizerPayout,
                        completedAt: new Date()
                    }
                },
                { upsert: true }
            );
        } catch (dbErr) {
            console.error('[TOURNAMENT] DB record save error:', dbErr.message);
        }
    }

    emitTournamentUpdateToMembers(t, 'tournament_completed');
};

const launchTournamentChallengeMatch = async (t, whiteSid, whiteWallet, redSid, redWallet) => {
    const whiteSock = io.sockets.sockets.get(whiteSid);
    const redSock = io.sockets.sockets.get(redSid);
    if (!whiteSock || !redSock) return false;

    const pW = t.players.find(p => p.wallet === whiteWallet);
    const pR = t.players.find(p => p.wallet === redWallet);
    if (!pW || !pR) return false;

    const pairKey = tournamentEngine.makePairKey(whiteWallet, redWallet);
    const roomId = `tmatch_${t.id}_${Date.now()}`;

    whiteSock.join(roomId);
    redSock.join(roomId);

    const profW = await getUser(whiteWallet).catch(() => ({}));
    const profR = await getUser(redWallet).catch(() => ({}));

    games[roomId] = {
        id: roomId,
        startedAt: Date.now(),
        stakeSkr: t.entryFeeSkr || 0,
        tournamentId: t.id,
        tournamentName: t.name,
        pairKey,
        players: [whiteSid, redSid],
        playerData: {
            [whiteSid]: {
                wallet: whiteWallet,
                name: pW.name || profW.name || formatShortWallet(whiteWallet),
                avatar: (profW.avatar && profW.avatar.length <= 60000) ? profW.avatar : null,
                level: profW.level || pW.level || 1,
                stats: { wins: profW.wins || 0, losses: profW.losses || 0, xp: profW.xp || 0 },
                color: 'white'
            },
            [redSid]: {
                wallet: redWallet,
                name: pR.name || profR.name || formatShortWallet(redWallet),
                avatar: (profR.avatar && profR.avatar.length <= 60000) ? profR.avatar : null,
                level: profR.level || pR.level || 1,
                stats: { wins: profR.wins || 0, losses: profR.losses || 0, xp: profR.xp || 0 },
                color: 'red'
            }
        },
        engine: gameEngine.createInitialGameState()
    };

    const meta = {
        roomId,
        players: games[roomId].playerData,
        stakeSkr: 0,
        tournament: {
            id: t.id,
            name: t.name,
            roundLabel: 'LEAGUE MATCH',
            entryFeeSkr: t.entryFeeSkr,
            totalPotSkr: t.totalPotSkr,
            firstPrizeSkr: t.firstPrizeSkr,
            secondPrizeSkr: t.secondPrizeSkr,
            organizerFeeSkr: t.organizerFeeSkr
        }
    };

    io.to(whiteSid).emit('match_found', { ...meta, yourColor: 'white' });
    io.to(redSid).emit('match_found', { ...meta, yourColor: 'red' });

    clearLobby(whiteSid, whiteWallet);
    clearLobby(redSid, redWallet);
    broadcastOnlinePlayers();

    setTimeout(() => {
        io.to(whiteSid).emit('assign_color', 'white');
        io.to(redSid).emit('assign_color', 'red');
    }, 500);
    return true;
};

const onTournamentMatchFinished = async (game, winnerWallet, loserWallet, reason = 'win') => {
    if (!game || !game.tournamentId) return;
    const t = tournaments[game.tournamentId];
    if (!t || (t.status !== 'open' && t.status !== 'in_progress')) return;

    const res = tournamentEngine.recordRoundRobinMatch(t, winnerWallet, loserWallet, reason);
    if (!res.ok) return;

    console.log(`[TOURNAMENT-RR] ${t.id} match recorded: ${winnerWallet} beat ${loserWallet} (${res.completedMatches}/${res.totalMatches}, completed=${res.completed})`);
    await saveTournamentToDb(t);

    if (res.completed) {
        await settleCompletedTournament(t);
    } else {
        emitTournamentUpdateToMembers(t, 'tournament_update', {
            lastMatchWinner: winnerWallet,
            lastMatchLoser: loserWallet
        });
    }
};

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    // Initial broadcast for this connection
    const initialPlayers = buildOnlinePlayersList();
    socket.emit('online_players_update', initialPlayers);
    socket.emit('tournaments_update', getSerializedTournamentsList());
    socket.emit('online_count_update', { count: initialPlayers.length, sockets: io.sockets.sockets.size });

    socket.on('get_online_players', () => {
        const players = buildOnlinePlayersList();
        socket.emit('online_players_update', players);
        socket.emit('online_count_update', { count: players.length, sockets: io.sockets.sockets.size });
    });

    socket.on('update_presence', async (data) => {
        const status = data?.status === 'single' ? 'single' : 'available';
        if (data?.wallet && data.wallet.startsWith('Guest')) return;
        let existing = onlineUsersMap.get(socket.id);
        if (!existing && data?.wallet && !data.wallet.startsWith('Guest')) {
            const w = data.wallet;
            socket.wallet = w;
            onlineWallets.set(w, socket.id);
            existing = {
                socketId: socket.id,
                wallet: w,
                name: data.name || formatShortWallet(w),
                avatar: data.avatar || null,
                level: 1,
                wins: 0,
                losses: 0,
                status
            };
            onlineUsersMap.set(socket.id, existing);
            broadcastOnlinePlayers();
            if (!w.startsWith('Guest')) {
                try {
                    const user = await getUser(w);
        if (!hasVerifiedSkrDomain(user.name)) {
            const skrRes = await resolveVerifiedSkrDomainOnServer(w, false);
            if (skrRes.ok && skrRes.domain) {
                await updateUserProfile(w, skrRes.domain, null);
                user.name = skrRes.domain;
            }
        }
                    const latest = onlineUsersMap.get(socket.id);
                    if (latest && latest.wallet === w) {
                        latest.name = user.name || latest.name;
                        latest.avatar = user.avatar || latest.avatar;
                        latest.level = user.level || 1;
                        latest.wins = user.wins || 0;
                        latest.losses = user.losses || 0;
                        onlineUsersMap.set(socket.id, latest);
                        broadcastOnlinePlayers();
                    }
                } catch (e) {}
            }
            return;
        }
        if (existing) {
            existing.status = status;
            if (data?.name) existing.name = data.name;
            onlineUsersMap.set(socket.id, existing);
            broadcastOnlinePlayers();
        }
    });

    socket.on('logout_user', () => {
        if (socket.wallet && onlineWallets.get(socket.wallet) === socket.id) {
            onlineWallets.delete(socket.wallet);
        }
        onlineUsersMap.delete(socket.id);
        socket.wallet = null;
        socket.authenticated = false;
        clearLobby(socket.id, null);
        broadcastOnlinePlayers();
    });

    // 0. CHECK ACTIVE GAME (Reconnection)
    socket.on('check_active_game', async (wallet) => {
        console.log(`[SERVER] Checking active game for wallet: ${wallet}`);
        let found = false;

        for (const [rid, game] of Object.entries(games)) {
            const pIds = Object.keys(game.playerData);
            for (const pid of pIds) {
                if (game.playerData[pid].wallet === wallet) {
                    found = true;

                    // CANCEL DISCONNECT TIMER
                    if (disconnectTimers[wallet]) {
                        clearTimeout(disconnectTimers[wallet].timeout);
                        delete disconnectTimers[wallet];
                        console.log(`[SERVER] Cancelled disconnect timer for ${wallet}`);
                    }

                    // SWAP SOCKETS
                    const oldSocketId = pid;
                    const newSocketId = socket.id;

                    console.log(`[SERVER] Swapping socket ${oldSocketId} -> ${newSocketId} for wallet ${wallet}`);

                    // Update Game Data
                    const myData = game.playerData[oldSocketId];
                    delete game.playerData[oldSocketId];
                    game.playerData[newSocketId] = myData;

                    game.players = game.players.filter(id => id !== oldSocketId);
                    game.players.push(newSocketId);

                    socket.join(rid);

                    // Notify Opponent that player reconnected (server sends authoritative state directly!)
                    const otherPlayerSocketId = game.players.find(id => id !== newSocketId);
                    if (otherPlayerSocketId) {
                        io.to(otherPlayerSocketId).emit('game_update', { type: 'opponent_reconnected', payload: {} });
                    }

                    // Emit Rejoin Success with authoritative server game state
                    socket.emit('rejoin_success', {
                        roomId: rid,
                        color: myData.color,
                        players: game.playerData,
                        stakeSkr: game.stakeSkr || 0,
                        totalPotSkr: game.totalPotSkr || 0,
                        feeSkr: game.feeSkr || 0,
                        winnerPayoutSkr: game.payoutSkr || 0,
                        gameState: game.engine ? gameEngine.serializeGameState(game.engine) : null
                    });

                    break;
                }
            }
            if (found) break;
        }

        if (!found) {
            socket.emit('active_game_not_found');
        }
    });

    // 1. MATCHMAKING
    socket.on('find_match', async (clientUserData) => {
        console.log(`[SERVER] find_match received from ${clientUserData.wallet}`);

        let user;
        if (clientUserData.wallet && !clientUserData.wallet.startsWith('Guest')) {
            user = await getUser(clientUserData.wallet); // Async Get/Create

            // Resolve authoritative .skr domain on-chain — never overwrite DB name with arbitrary client names
            if (!hasVerifiedSkrDomain(user.name)) {
                const skrRes = await resolveVerifiedSkrDomainOnServer(clientUserData.wallet, false);
                if (skrRes.ok && skrRes.domain) {
                    await applyVerifiedSkrDomainToDb(clientUserData.wallet, skrRes.domain);
                    user.name = skrRes.domain;
                }
            }
        } else {
            // Guest
            user = { ...clientUserData, wins: 0, losses: 0, level: 1 };
        }

        const userData = {
            ...clientUserData,
            name: (clientUserData.wallet && !clientUserData.wallet.startsWith('Guest'))
                ? (user.name || formatShortWallet(clientUserData.wallet))
                : clientUserData.name,
            level: user.level,
            stats: { wins: user.wins || 0, losses: user.losses || 0, xp: user.xp || 0 }
        };

        // RECONNECTION CHECK (Redundant but safe)
        // ... (Similar loop to check_active_game, but let's assume check_active_game handled it if called first)
        // But if user skips check_active_game, we should check here too?
        // For simplicity, we trust check_active_game logic or standard flow. 
        // But let's check briefly for duplicate lobby join.

        if (waitingPlayer) {
            // Avoid self-match
            if (waitingPlayer.socketId === socket.id || (waitingPlayer.userData.wallet && waitingPlayer.userData.wallet === userData.wallet)) {
                return;
            }

            // MATCH FOUND
            console.log(`[SERVER] Match found: ${waitingPlayer.userData.name} vs ${userData.name}`);
            const opponent = waitingPlayer;
            waitingPlayer = null;

            const roomId = `game_${opponent.socketId}_${socket.id}`;
            socket.join(roomId);
            const opponentSocket = io.sockets.sockets.get(opponent.socketId);
            if (opponentSocket) opponentSocket.join(roomId);

            games[roomId] = {
                id: roomId,
                startedAt: Date.now(),
                players: [opponent.socketId, socket.id],
                playerData: {
                    [opponent.socketId]: { ...opponent.userData, color: 'white' },
                    [socket.id]: { ...userData, color: 'red' }
                },
                engine: gameEngine.createInitialGameState()
            };

            io.to(opponent.socketId).emit('match_found', {
                roomId,
                players: games[roomId].playerData,
                yourColor: 'white'
            });
            io.to(socket.id).emit('match_found', {
                roomId,
                players: games[roomId].playerData,
                yourColor: 'red'
            });

            // Cleanup any active lobbies for both players (using wallet for reliability)
            clearLobby(opponent.socketId, opponent.userData?.wallet);
            clearLobby(socket.id, userData.wallet);
            broadcastOnlinePlayers();

            setTimeout(() => {
                io.to(opponent.socketId).emit('assign_color', 'white');
                io.to(socket.id).emit('assign_color', 'red');
            }, 500);

        } else {
            // QUEUE
            console.log(`[SERVER] Queued player: ${userData.name}`);
            waitingPlayer = { socketId: socket.id, userData };
            socket.emit('waiting_for_match');
        }
    });

    // 1.1 LOBBY SYSTEM (Free Play)
    socket.on('create_lobby', async (hostData) => {
        const roomId = `lobby_${socket.id}`;
        activeLobbies[roomId] = {
            roomId,
            hostData: {
                ...hostData,
                socketId: socket.id
            }
        };
        console.log(`[SERVER] Lobby created: ${roomId} by ${hostData.name}`);
        socket.join(roomId);
        io.emit('lobby_list_update', Object.values(activeLobbies));
    });

    socket.on('get_lobbies', () => {
        const count = Object.values(activeLobbies).length;
        console.log(`[SERVER] ${socket.id} requested lobbies. Sending ${count} items.`);
        socket.emit('lobby_list_update', Object.values(activeLobbies));
    });

    socket.on('leave_lobby', () => {
        const roomId = `lobby_${socket.id}`;
        if (activeLobbies[roomId]) {
            delete activeLobbies[roomId];
            io.emit('lobby_list_update', Object.values(activeLobbies));
        }
    });

    socket.on('join_lobby', async ({ roomId, userData }) => {
        const lobby = activeLobbies[roomId];
        if (lobby) {
            const hostSocketId = lobby.hostData.socketId;
            const hostData = lobby.hostData;

            delete activeLobbies[roomId];
            // Also clear joining player's own lobby (using wallet for reliability)
            clearLobby(socket.id, userData?.wallet);
            io.emit('lobby_list_update', Object.values(activeLobbies));

            const gameRoomId = `game_${hostSocketId}_${socket.id}`;
            socket.join(gameRoomId);
            const hostSocket = io.sockets.sockets.get(hostSocketId);
            if (hostSocket) hostSocket.join(gameRoomId);

            games[gameRoomId] = {
                id: gameRoomId,
                startedAt: Date.now(),
                players: [hostSocketId, socket.id],
                playerData: {
                    [hostSocketId]: { ...hostData, color: 'white' },
                    [socket.id]: { ...userData, color: 'red' }
                },
                engine: gameEngine.createInitialGameState()
            };

            io.to(hostSocketId).emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'white'
            });
            io.to(socket.id).emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'red'
            });
            broadcastOnlinePlayers();

            setTimeout(() => {
                io.to(hostSocketId).emit('assign_color', 'white');
                io.to(socket.id).emit('assign_color', 'red');
            }, 500);
        }
    });

    // 2. SERVER-AUTHORITATIVE 1v1 GAME ENGINE (CRYPTOGRAPHIC DICE + VALIDATED MOVES + AUTO WIN SETTLEMENT)
    const RESIGN_MIN_DURATION_MS = 3 * 60 * 1000; // 3 minutes threshold for winner XP on resign

    const getSocketGameAndColor = (roomId) => {
        const game = games[roomId];
        if (!game || !game.engine) return null;
        if (!game.players.includes(socket.id) || !game.playerData[socket.id]) return null;
        const playerColor = gameEngine.colorNameToNum(game.playerData[socket.id].color);
        return { game, playerColor };
    };

    const completeServerValidatedWin = async (roomId, game, winnerColor) => {
        const winnerColorName = gameEngine.colorNumToName(winnerColor);
        const winnerSocketId = game.players.find(pid => game.playerData[pid]?.color === winnerColorName);
        const loserSocketId = game.players.find(pid => pid !== winnerSocketId);
        if (!winnerSocketId || !loserSocketId) return;

        const wData = game.playerData[winnerSocketId];
        const lData = game.playerData[loserSocketId];

        io.to(roomId).emit('server_game_over', {
            roomId,
            winnerColor,
            winnerWallet: wData?.wallet || null,
            reason: 'win'
        });

        if (wData && lData) {
            const multiMode = Number(game.stakeSkr || 0) > 0 ? 'multi_stake' : 'multi_free';
            if (wData.wallet && !wData.wallet.startsWith('Guest')) {
                const wRes = await updateStats(wData.wallet, 'win', multiMode);
                const updatedW = await getUser(wData.wallet);
                emitProfileUpdate(winnerSocketId, updatedW, wRes);
            }
            if (lData.wallet && !lData.wallet.startsWith('Guest')) {
                const lRes = await updateStats(lData.wallet, 'loss', multiMode);
                const updatedL = await getUser(lData.wallet);
                emitProfileUpdate(loserSocketId, updatedL, lRes);
            }
            await recordMultiplayerMatch({
                game,
                winnerData: wData,
                loserData: lData,
                reason: 'win'
            });
        }
        await settleStakedMatch(game, winnerSocketId, 'win');
        delete games[roomId];
        broadcastOnlinePlayers();
        if (game.tournamentId && wData && lData) {
            await onTournamentMatchFinished(game, wData.wallet, lData.wallet, 'win');
        }
    };

    socket.on('opening_roll_request', ({ roomId } = {}) => {
        const ctx = getSocketGameAndColor(roomId);
        if (!ctx) return;
        const { game, playerColor } = ctx;
        const res = gameEngine.handleOpeningRoll(game.engine, playerColor);
        if (!res.ok) {
            socket.emit('move_rejected', { roomId, reason: res.error, state: gameEngine.serializeGameState(game.engine) });
            return;
        }
        io.to(roomId).emit('server_opening_roll', {
            roomId,
            rollerColor: res.rollerColor,
            die: res.die,
            openingRolls: res.openingRolls,
            resolved: res.resolved,
            tie: res.tie,
            winnerColor: res.winnerColor
        });
    });

    socket.on('roll_dice_request', ({ roomId } = {}) => {
        const ctx = getSocketGameAndColor(roomId);
        if (!ctx) return;
        const { game, playerColor } = ctx;
        const res = gameEngine.handleDiceRoll(game.engine, playerColor);
        if (!res.ok) {
            socket.emit('move_rejected', { roomId, reason: res.error, state: gameEngine.serializeGameState(game.engine) });
            return;
        }
        io.to(roomId).emit('server_dice_rolled', {
            roomId,
            rollerColor: res.rollerColor,
            dice: res.dice,
            visualDice: res.visualDice,
            canMove: res.canMove
        });
    });

    socket.on('make_move_request', async ({ roomId, from, to } = {}) => {
        const ctx = getSocketGameAndColor(roomId);
        if (!ctx) return;
        const { game, playerColor } = ctx;
        const res = gameEngine.handleMove(game.engine, playerColor, from, to);
        if (!res.ok) {
            console.warn(`[SECURITY] Rejected illegal move in ${roomId} from ${socket.wallet || socket.id}: ${from} -> ${to} (${res.error})`);
            socket.emit('move_rejected', { roomId, reason: res.error, state: gameEngine.serializeGameState(game.engine) });
            return;
        }
        io.to(roomId).emit('server_state_update', {
            roomId,
            movedBy: playerColor,
            dieUsed: res.dieUsed,
            hit: res.hit,
            borneOff: res.borneOff,
            canMoveNext: res.canMoveNext,
            state: gameEngine.serializeGameState(game.engine)
        });
        if (res.winnerColor) {
            await completeServerValidatedWin(roomId, game, res.winnerColor);
        }
    });

    socket.on('undo_move_request', ({ roomId } = {}) => {
        const ctx = getSocketGameAndColor(roomId);
        if (!ctx) return;
        const { game, playerColor } = ctx;
        const res = gameEngine.handleUndo(game.engine, playerColor);
        if (!res.ok) {
            socket.emit('move_rejected', { roomId, reason: res.error, state: gameEngine.serializeGameState(game.engine) });
            return;
        }
        io.to(roomId).emit('server_state_update', {
            roomId,
            movedBy: playerColor,
            undone: true,
            canMoveNext: res.canMoveNext,
            state: gameEngine.serializeGameState(game.engine)
        });
    });

    socket.on('end_turn_request', ({ roomId } = {}) => {
        const ctx = getSocketGameAndColor(roomId);
        if (!ctx) return;
        const { game, playerColor } = ctx;
        const res = gameEngine.handleEndTurn(game.engine, playerColor);
        if (!res.ok) {
            socket.emit('move_rejected', { roomId, reason: res.error, state: gameEngine.serializeGameState(game.engine) });
            return;
        }
        io.to(roomId).emit('server_turn_changed', {
            roomId,
            nextTurnColor: res.nextTurnColor,
            state: gameEngine.serializeGameState(game.engine)
        });
    });

    // Only resign is accepted via game_event; all forged client roll/move/state_update events are dropped!
    socket.on('game_event', async ({ roomId, type, payload } = {}) => {
        if (type !== 'resign') {
            console.warn(`[SECURITY] Dropped forged client game_event '${type}' from ${socket.wallet || socket.id}`);
            return;
        }

        const game = games[roomId];
        if (!game || !game.players.includes(socket.id)) {
            return;
        }

        const elapsedMs = game.startedAt ? (Date.now() - game.startedAt) : 0;
        const winnerGetsXp = elapsedMs >= RESIGN_MIN_DURATION_MS;
        const resignReason = winnerGetsXp ? 'resign_after_3m' : 'resign_early';

        socket.to(roomId).emit('game_update', {
            type: 'resign',
            payload: {
                ...(payload || {}),
                elapsedSec: Math.floor(elapsedMs / 1000),
                winnerXpAwarded: winnerGetsXp
            }
        });

        const loserSocketId = socket.id;
        const winnerSocketId = game.players.find(pid => pid !== loserSocketId);

        if (game.playerData[loserSocketId] && game.playerData[winnerSocketId]) {
            const lWallet = game.playerData[loserSocketId].wallet;
            const wWallet = game.playerData[winnerSocketId].wallet;
            const multiMode = Number(game.stakeSkr || 0) > 0 ? 'multi_stake' : 'multi_free';

            // Resigning player NEVER gets XP or a loss
            if (lWallet && !lWallet.startsWith('Guest')) {
                const unchangedL = await getUser(lWallet);
                emitProfileUpdate(loserSocketId, unchangedL, null);
            }

            // Winner gets Win + XP ONLY if match lasted >= 3 minutes
            if (wWallet && !wWallet.startsWith('Guest')) {
                if (winnerGetsXp) {
                    const wRes = await updateStats(wWallet, 'win', multiMode);
                    const updatedW = await getUser(wWallet);
                    emitProfileUpdate(winnerSocketId, updatedW, wRes);
                } else {
                    const unchangedW = await getUser(wWallet);
                    emitProfileUpdate(winnerSocketId, unchangedW, null);
                }
            }

            await recordMultiplayerMatch({
                game,
                winnerData: game.playerData[winnerSocketId],
                loserData: game.playerData[loserSocketId],
                reason: resignReason
            });
            await settleStakedMatch(game, winnerSocketId, resignReason);
        }
        delete games[roomId];
        broadcastOnlinePlayers();
        if (game.tournamentId && game.playerData[winnerSocketId] && game.playerData[loserSocketId]) {
            await onTournamentMatchFinished(game, game.playerData[winnerSocketId].wallet, game.playerData[loserSocketId].wallet, resignReason);
        }
    });

    // 3. SYNC (Disabled — server is single authoritative source of truth)
    socket.on('sync_state', () => {
        console.warn(`[SECURITY] Ignored client sync_state from ${socket.wallet || socket.id}`);
    });

    // 4. CHAT
    socket.on('chat_message', ({ roomId, message, sender }) => {
        const game = games[roomId];
        if (!game || !game.players.includes(socket.id)) return;
        const safeMsg = typeof message === 'string' ? message.slice(0, 240) : '';
        if (!safeMsg) return;
        const verifiedSender = game.playerData[socket.id]?.name || sender || 'Player';
        socket.to(roomId).emit('chat_message', { sender: verifiedSender, text: safeMsg });
    });

    // 6. FINISH GAME (Disabled — server auto-settles ONLY when 15 checkers are legally borne off!)
    socket.on('finish_game', () => {
        console.warn(`[SECURITY] Blocked client finish_game attempt from ${socket.wallet || socket.id}`);
    });

    // 7. REGISTER / SYNC PROFILE (Cryptographically authenticated via SIWS session token)
    socket.on('register_user', async (data) => {
        try {
            const rawWallet = (typeof data === 'string') ? data : data?.wallet;
            const token = (typeof data === 'object' && data) ? data.token : null;
            const avatar = (typeof data === 'object' && data && 'avatar' in data) ? data.avatar : undefined;

            const verifiedWallet = verifySessionToken(token);
            const isAuthenticated = !!(verifiedWallet && (!rawWallet || verifiedWallet === rawWallet));
            const wallet = isAuthenticated ? verifiedWallet : rawWallet;

            if (wallet && !wallet.startsWith('Guest')) {
                socket.wallet = wallet;
                socket.authenticated = isAuthenticated;
                onlineWallets.set(wallet, socket.id);
                const prevPresence = onlineUsersMap.get(socket.id);
                onlineUsersMap.set(socket.id, {
                    socketId: socket.id,
                    wallet,
                    name: prevPresence?.name || formatShortWallet(wallet),
                    avatar: prevPresence?.avatar || null,
                    level: prevPresence?.level || 1,
                    wins: prevPresence?.wins || 0,
                    losses: prevPresence?.losses || 0,
                    status: prevPresence?.status || 'available'
                });
                broadcastOnlinePlayers();

                const user = await getUser(wallet);

                // NEVER trust arbitrary .skr names from clients — verify 100% on-chain from Solana Mainnet!
                let allowedName = undefined;
                if (!hasVerifiedSkrDomain(user.name)) {
                    const skrLookup = await resolveVerifiedSkrDomainOnServer(wallet, false);
                    if (skrLookup.ok && skrLookup.domain) {
                        allowedName = skrLookup.domain;
                    }
                }
                const allowedAvatar = (isAuthenticated && typeof avatar === 'string' && avatar.length <= 65000) ? avatar : undefined;

                if (allowedName !== undefined || allowedAvatar !== undefined) {
                    if (allowedName && hasVerifiedSkrDomain(allowedName)) {
                        await applyVerifiedSkrDomainToDb(wallet, allowedName);
                        user.name = allowedName;
                        if (allowedAvatar !== undefined) {
                            await updateUserProfile(wallet, undefined, allowedAvatar);
                            user.avatar = allowedAvatar;
                        }
                    } else {
                        await updateUserProfile(wallet, allowedName, allowedAvatar);
                        if (allowedName) user.name = allowedName;
                        if (allowedAvatar) user.avatar = allowedAvatar;
                    }
                }

                // AGGRESSIVE: Clear any existing lobbies for this wallet (e.g. from a past stale connection)
                clearLobby(socket.id, wallet);

                const latestPresence = onlineUsersMap.get(socket.id);
                onlineUsersMap.set(socket.id, {
                    socketId: socket.id,
                    wallet,
                    name: user.name || formatShortWallet(wallet),
                    avatar: user.avatar || null,
                    level: user.level || 1,
                    wins: user.wins || 0,
                    losses: user.losses || 0,
                    status: latestPresence?.status || 'available'
                });

                // Emit back authoritative stats from DB
                socket.emit('user_profile_update', {
                    name: user.name,
                    avatar: user.avatar,
                    stats: formatUserStats(user)
                });
                broadcastOnlinePlayers();
                socket.emit('tournaments_update', getSerializedTournamentsList());
                // Push any pending tournament invitations immediately when user logs in!
                emitPendingTournamentInvitesForWallet(socket, wallet);
                console.log(`[SERVER] Registered: ${wallet} (${socket.id}) auth=${isAuthenticated}. OnlineWallets: ${onlineWallets.size}`);
            }
        } catch (err) {
            console.error(`[SERVER] Registration error for socket ${socket.id}:`, err);
        }
    });

    // 7.5 INVITE LOGIC (FREE or SKR STAKE WITH ESCROW)
    socket.on('invite_player', async ({ targetWallet, stake }) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) {
            console.error(`[INVITE] Blocked: Socket ${socket.id} tried to invite without a registered wallet.`);
            socket.emit('invite_result', { response: 'error', message: 'Connect your Solana wallet to challenge.' });
            return;
        }
        if (targetWallet === socket.wallet) {
            socket.emit('invite_result', { response: 'error', message: 'Cannot challenge yourself.' });
            return;
        }

        const numericStake = Number(stake) > 0 ? roundSkr(Number(stake)) : 0;
        if (numericStake > 0) {
            if (!socket.authenticated) {
                socket.emit('invite_result', { response: 'error', message: 'Reconnect your wallet to play staked SKR matches.' });
                return;
            }
            if (!escrowKeyPair) {
                socket.emit('invite_result', { response: 'error', message: 'SKR Escrow is not configured on the server yet.' });
                return;
            }
            if (numericStake > 100000) {
                socket.emit('invite_result', { response: 'error', message: 'Stake amount exceeds maximum limit.' });
                return;
            }
        }

        const targetSocketId = onlineWallets.get(targetWallet);
        if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
            const targetPresence = onlineUsersMap.get(targetSocketId);
            const targetMulti = getActiveMultiMatchInfo(targetSocketId, targetWallet);
            if (targetMulti.inMulti || targetPresence?.status === 'single') {
                socket.emit('invite_result', { response: 'busy', message: 'Player is currently busy in a match.' });
                return;
            }

            const requesterProfile = await getUser(socket.wallet).catch(() => ({}));
            const inviteKey = `${socket.wallet}->${targetWallet}`;
            pendingInvites.set(inviteKey, { stakeSkr: numericStake, createdAt: Date.now() });
            console.log(`[INVITE] ${socket.wallet} -> ${targetWallet} (${targetSocketId}) | stake=${numericStake} SKR`);

            socket.to(targetSocketId).emit('receive_invite', {
                fromWallet: socket.wallet,
                fromName: requesterProfile.name || formatShortWallet(socket.wallet),
                avatar: (requesterProfile.avatar && requesterProfile.avatar.length <= 60000) ? requesterProfile.avatar : null,
                level: requesterProfile.level || 1,
                stats: {
                    wins: requesterProfile.wins || 0,
                    losses: requesterProfile.losses || 0,
                    xp: requesterProfile.xp || 0
                },
                stake: numericStake,
                feePercent: Math.round(PLATFORM_FEE_RATE * 100),
                winnerPayoutSkr: numericStake > 0 ? roundSkr(numericStake * 2 * (1 - PLATFORM_FEE_RATE)) : 0
            });
        } else {
            console.log(`[INVITE] Failed: Target ${targetWallet} not found in onlineWallets.`);
            socket.emit('invite_result', { response: 'error', message: 'Player is currently offline.' });
        }
        clearLobby(socket.id, socket.wallet);
    });

    socket.on('cancel_invite', ({ targetWallet }) => {
        if (!socket.wallet || !targetWallet) return;
        pendingInvites.delete(`${socket.wallet}->${targetWallet}`);
        const targetSocketId = onlineWallets.get(targetWallet);
        if (targetSocketId) {
            socket.to(targetSocketId).emit('invite_cancelled', { fromWallet: socket.wallet });
        }
    });

    socket.on('invite_response', async ({ fromWallet, response }) => {
        if (!socket.wallet) return;
        const inviteKey = `${fromWallet}->${socket.wallet}`;
        const savedInvite = pendingInvites.get(inviteKey);
        pendingInvites.delete(inviteKey);
        const stakeSkr = savedInvite ? Number(savedInvite.stakeSkr || 0) : 0;

        const requesterSocketId = onlineWallets.get(fromWallet);
        const requesterSocket = io.sockets.sockets.get(requesterSocketId);

        if (requesterSocket && response === 'accept') {
            console.log(`[INVITE-ACCEPTED] ${socket.wallet} accepted invite from ${fromWallet} | stake=${stakeSkr} SKR`);

            const profileA = await getUser(fromWallet); // Requester (White)
            const profileB = await getUser(socket.wallet); // Accepter (Red)
            const nameA = profileA.name || formatShortWallet(fromWallet);
            const nameB = profileB.name || formatShortWallet(socket.wallet);

            const gameRoomId = `invite_${fromWallet.slice(0, 6)}_${socket.id}_${Date.now()}`;
            clearLobby(requesterSocketId, fromWallet);
            clearLobby(socket.id, socket.wallet);

            // CASE A: STAKED SKR MATCH — REQUIRE ON-CHAIN ESCROW DEPOSIT FROM BOTH PLAYERS
            if (stakeSkr > 0) {
                if (!escrowKeyPair) {
                    const errPayload = { response: 'error', message: 'Escrow wallet not configured.' };
                    io.to(requesterSocketId).emit('invite_result', errPayload);
                    socket.emit('invite_result', errPayload);
                    return;
                }

                const totalPotSkr = roundSkr(stakeSkr * 2);
                const feeSkr = roundSkr(totalPotSkr * PLATFORM_FEE_RATE);
                const payoutSkr = roundSkr(totalPotSkr - feeSkr);
                const escrowWallet = escrowKeyPair.publicKey.toBase58();

                const timeout = setTimeout(() => {
                    cancelPendingStakeRoom(gameRoomId, 'Stake deposit timed out (90s).');
                }, 90000);

                pendingStakeRooms[gameRoomId] = {
                    roomId: gameRoomId,
                    stakeSkr,
                    totalPotSkr,
                    feeSkr,
                    payoutSkr,
                    escrowWallet,
                    createdAt: Date.now(),
                    timeout,
                    players: {
                        [requesterSocketId]: {
                            wallet: fromWallet,
                            name: nameA,
                            avatar: (profileA.avatar && profileA.avatar.length <= 60000) ? profileA.avatar : null,
                            level: profileA.level || 1,
                            stats: { wins: profileA.wins || 0, losses: profileA.losses || 0, xp: profileA.xp || 0 },
                            color: 'white',
                            paid: false,
                            txSig: null
                        },
                        [socket.id]: {
                            wallet: socket.wallet,
                            name: nameB,
                            avatar: (profileB.avatar && profileB.avatar.length <= 60000) ? profileB.avatar : null,
                            level: profileB.level || 1,
                            stats: { wins: profileB.wins || 0, losses: profileB.losses || 0, xp: profileB.xp || 0 },
                            color: 'red',
                            paid: false,
                            txSig: null
                        }
                    }
                };

                io.to(requesterSocketId).emit('stake_deposit_required', {
                    roomId: gameRoomId,
                    stakeSkr,
                    totalPotSkr,
                    feePercent: Math.round(PLATFORM_FEE_RATE * 100),
                    feeSkr,
                    winnerPayoutSkr: payoutSkr,
                    escrowWallet,
                    opponentWallet: socket.wallet,
                    opponentName: nameB,
                    paidWallets: [],
                    timeoutSec: 90
                });

                socket.emit('stake_deposit_required', {
                    roomId: gameRoomId,
                    stakeSkr,
                    totalPotSkr,
                    feePercent: Math.round(PLATFORM_FEE_RATE * 100),
                    feeSkr,
                    winnerPayoutSkr: payoutSkr,
                    escrowWallet,
                    opponentWallet: fromWallet,
                    opponentName: nameA,
                    paidWallets: [],
                    timeoutSec: 90
                });
                return;
            }

            // CASE B: FREE 1v1 MATCH — START IMMEDIATELY
            socket.join(gameRoomId);
            requesterSocket.join(gameRoomId);

            games[gameRoomId] = {
                id: gameRoomId,
                startedAt: Date.now(),
                stakeSkr: 0,
                players: [requesterSocketId, socket.id],
                playerData: {
                    [requesterSocketId]: {
                        wallet: fromWallet,
                        name: nameA,
                        avatar: profileA.avatar || null,
                        level: profileA.level || 1,
                        stats: { wins: profileA.wins || 0, losses: profileA.losses || 0, xp: profileA.xp || 0 },
                        color: 'white'
                    },
                    [socket.id]: {
                        wallet: socket.wallet,
                        name: nameB,
                        avatar: profileB.avatar || null,
                        level: profileB.level || 1,
                        stats: { wins: profileB.wins || 0, losses: profileB.losses || 0, xp: profileB.xp || 0 },
                        color: 'red'
                    }
                },
                engine: gameEngine.createInitialGameState()
            };

            io.to(requesterSocketId).emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'white',
                stakeSkr: 0,
                winnerPayoutSkr: 0
            });
            socket.emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'red',
                stakeSkr: 0,
                winnerPayoutSkr: 0
            });
            broadcastOnlinePlayers();

            setTimeout(() => {
                io.to(requesterSocketId).emit('assign_color', 'white');
                socket.emit('assign_color', 'red');
            }, 500);

        } else if (requesterSocket) {
            const responderName = onlineUsersMap.get(socket.id)?.name || formatShortWallet(socket.wallet);
            console.log(`[INVITE-RESPONSE] ${socket.wallet} -> ${fromWallet}: ${response}`);
            socket.to(requesterSocketId).emit('invite_result', {
                fromWallet: socket.wallet,
                fromName: responderName,
                response
            });
        }
    });

    // 7.6 ESCROW STAKE DEPOSIT SUBMISSION & ON-CHAIN VERIFICATION
    socket.on('submit_stake_tx', async ({ roomId, signature }) => {
        const room = pendingStakeRooms[roomId];
        if (!room) {
            socket.emit('stake_error', { roomId, message: 'Match deposit session expired or cancelled.' });
            return;
        }
        const player = room.players[socket.id];
        if (!player) {
            socket.emit('stake_error', { roomId, message: 'You are not a participant in this match.' });
            return;
        }
        if (player.paid) return;

        socket.emit('stake_verifying', { roomId, signature });
        const check = await verifySkrDeposit(signature, player.wallet, room.stakeSkr);

        // Re-check room still active (could have timed out/cancelled while verifying!)
        if (!pendingStakeRooms[roomId]) {
            if (check.verified) {
                console.log(`[ESCROW] Deposit verified AFTER room ${roomId} cancelled — refunding ${room.stakeSkr} SKR to ${player.wallet}`);
                const ref = await sendEscrowSkr(player.wallet, room.stakeSkr, 'late_refund');
                socket.emit('stake_refund_result', {
                    roomId,
                    amountSkr: room.stakeSkr,
                    success: ref.success,
                    signature: ref.signature || null,
                    error: ref.error || null
                });
            }
            return;
        }

        if (!check.verified) {
            socket.emit('stake_error', { roomId, message: check.reason || 'On-chain deposit verification failed.' });
            return;
        }

        player.paid = true;
        player.txSig = signature;

        const entries = Object.entries(room.players);
        const paidWallets = entries.filter(([, p]) => p.paid).map(([, p]) => p.wallet);
        const bothPaid = entries.every(([, p]) => p.paid);

        for (const [sid] of entries) {
            io.to(sid).emit('stake_status_update', { roomId, paidWallets, bothPaid });
        }

        if (bothPaid) {
            if (room.timeout) clearTimeout(room.timeout);
            delete pendingStakeRooms[roomId];

            const [whiteEntry, redEntry] = entries[0][1].color === 'white'
                ? [entries[0], entries[1]]
                : [entries[1], entries[0]];
            const [whiteSid, whiteData] = whiteEntry;
            const [redSid, redData] = redEntry;

            const whiteSock = io.sockets.sockets.get(whiteSid);
            const redSock = io.sockets.sockets.get(redSid);
            if (whiteSock) whiteSock.join(roomId);
            if (redSock) redSock.join(roomId);

            games[roomId] = {
                id: roomId,
                startedAt: Date.now(),
                stakeSkr: room.stakeSkr,
                totalPotSkr: room.totalPotSkr,
                feeSkr: room.feeSkr,
                payoutSkr: room.payoutSkr,
                payoutProcessed: false,
                players: [whiteSid, redSid],
                playerData: {
                    [whiteSid]: whiteData,
                    [redSid]: redData
                },
                engine: gameEngine.createInitialGameState()
            };

            if (dbType === 'mongo' && StakeMatch) {
                try {
                    await StakeMatch.create({
                        roomId,
                        stakeSkr: room.stakeSkr,
                        totalPotSkr: room.totalPotSkr,
                        feeSkr: room.feeSkr,
                        payoutSkr: room.payoutSkr,
                        whiteWallet: whiteData.wallet,
                        whiteName: whiteData.name,
                        whiteDepositSig: whiteData.txSig,
                        redWallet: redData.wallet,
                        redName: redData.name,
                        redDepositSig: redData.txSig,
                        status: 'playing'
                    });
                } catch (dbErr) {
                    console.error('[ESCROW] StakeMatch save error:', dbErr.message);
                }
            }

            io.to(whiteSid).emit('match_found', {
                roomId,
                players: games[roomId].playerData,
                yourColor: 'white',
                stakeSkr: room.stakeSkr,
                totalPotSkr: room.totalPotSkr,
                feeSkr: room.feeSkr,
                winnerPayoutSkr: room.payoutSkr
            });
            io.to(redSid).emit('match_found', {
                roomId,
                players: games[roomId].playerData,
                yourColor: 'red',
                stakeSkr: room.stakeSkr,
                totalPotSkr: room.totalPotSkr,
                feeSkr: room.feeSkr,
                winnerPayoutSkr: room.payoutSkr
            });
            broadcastOnlinePlayers();

            setTimeout(() => {
                io.to(whiteSid).emit('assign_color', 'white');
                io.to(redSid).emit('assign_color', 'red');
            }, 500);
        }
    });

    socket.on('cancel_stake_deposit', ({ roomId }) => {
        const room = pendingStakeRooms[roomId];
        if (!room || !room.players[socket.id]) return;
        const cancellerName = room.players[socket.id].name || 'Opponent';
        cancelPendingStakeRoom(roomId, `${cancellerName} cancelled the stake deposit.`);
    });

    // 8. SINGLE PLAYER STATS (Anti-Farming: Requires Authenticated Session + Active Match >= 45s + Daily XP Cap)
    socket.on('start_single_player', ({ difficulty } = {}) => {
        if (!socket.authenticated || !socket.wallet || socket.wallet.startsWith('Guest')) {
            return;
        }
        const sessionId = crypto.randomBytes(12).toString('hex');
        activeSingleSessions.set(socket.wallet, {
            sessionId,
            startedAt: Date.now(),
            difficulty: typeof difficulty === 'string' ? difficulty : 'beginner'
        });
        socket.emit('single_player_session', { sessionId });
    });

    socket.on('update_single_player_stats', async ({ sessionId, result } = {}) => {
        if (!socket.authenticated || !socket.wallet || socket.wallet.startsWith('Guest')) {
            console.warn(`[SECURITY] Rejected unauthenticated single player stats from ${socket.id}`);
            return;
        }
        if (result !== 'win' && result !== 'loss') return;

        const wallet = socket.wallet;
        const session = activeSingleSessions.get(wallet);
        if (!session || !sessionId || session.sessionId !== sessionId) {
            console.warn(`[SECURITY] Rejected single player stats without valid active session for ${wallet}`);
            const unchanged = await getUser(wallet);
            emitProfileUpdate(socket.id, unchanged, null);
            return;
        }
        activeSingleSessions.delete(wallet); // One-time use!

        const elapsedMs = Date.now() - session.startedAt;
        if (elapsedMs < SINGLE_PLAYER_MIN_DURATION_MS) {
            console.warn(`[SECURITY] Rejected too-fast single player match (${Math.round(elapsedMs / 1000)}s) for ${wallet}`);
            const unchanged = await getUser(wallet);
            emitProfileUpdate(socket.id, unchanged, null);
            return;
        }

        // Daily XP cap (300 XP / 24h) to stop automated farming bots
        const now = Date.now();
        const tracker = dailySingleXpTracker.get(wallet);
        let dailyXp = 0;
        if (tracker && (now - tracker.windowStart) < 24 * 60 * 60 * 1000) {
            dailyXp = tracker.xp;
        } else {
            dailySingleXpTracker.set(wallet, { windowStart: now, xp: 0 });
        }
        const xpForMatch = result === 'win' ? 10 : 5;
        if (dailyXp + xpForMatch > SINGLE_PLAYER_DAILY_XP_CAP) {
            console.warn(`[SECURITY] Daily Single Player XP cap (${SINGLE_PLAYER_DAILY_XP_CAP}) reached for ${wallet}`);
            const unchanged = await getUser(wallet);
            emitProfileUpdate(socket.id, unchanged, null);
            return;
        }
        dailySingleXpTracker.get(wallet).xp += xpForMatch;

        const spRes = await updateStats(wallet, result, 'single');
        const user = await getUser(wallet);
        emitProfileUpdate(socket.id, user, spRes);
    });

    // 9. ROUND-ROBIN TOURNAMENTS (CREATE + INVITE + JOIN/REJECT + CLOSE ROOM + IN-ROOM CHALLENGES)
    socket.on('get_tournaments', () => {
        socket.emit('tournaments_update', getSerializedTournamentsList());
        if (socket.wallet) emitPendingTournamentInvitesForWallet(socket, socket.wallet);
    });

    socket.on('create_tournament', async ({ name, entryFeeSkr, durationHours, depositSig, invitedWallets } = {}) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) {
            socket.emit('tournament_error', { message: 'Connect your Solana wallet to create a tournament.' });
            return;
        }
        const entry = Number(entryFeeSkr) > 0 ? roundSkr(Number(entryFeeSkr)) : 0;

        if (entry > 0) {
            if (!socket.authenticated) {
                socket.emit('tournament_error', { message: 'Reconnect your wallet to create a staked SKR tournament.' });
                return;
            }
            if (!escrowKeyPair) {
                socket.emit('tournament_error', { message: 'SKR Escrow is not configured on the server yet.' });
                return;
            }
            if (entry > 100000) {
                socket.emit('tournament_error', { message: 'Entry fee exceeds maximum limit.' });
                return;
            }
            const check = await verifySkrDeposit(depositSig, socket.wallet, entry);
            if (!check.verified) {
                socket.emit('tournament_error', { message: check.reason || 'On-chain SKR deposit verification failed.' });
                return;
            }
        }

        const user = await getUser(socket.wallet).catch(() => ({}));
        const creatorName = user.name || formatShortWallet(socket.wallet);

        const resolvedInvites = [];
        const rawWallets = Array.isArray(invitedWallets) ? invitedWallets.slice(0, 15) : [];
        for (const w of rawWallets) {
            if (typeof w !== 'string' || !w || w.startsWith('Guest') || w === socket.wallet) continue;
            const targetUser = await getUser(w).catch(() => null);
            resolvedInvites.push({
                wallet: w,
                name: targetUser?.name || formatShortWallet(w),
                avatar: (targetUser?.avatar && targetUser.avatar.length <= 60000) ? targetUser.avatar : null,
                level: targetUser?.level || 1
            });
        }

        const t = tournamentEngine.createTournament({
            name,
            entryFeeSkr: entry,
            durationHours: Number(durationHours) || 24,
            creator: {
                wallet: socket.wallet,
                name: creatorName,
                avatar: (user.avatar && user.avatar.length <= 60000) ? user.avatar : null,
                level: user.level || 1,
                paid: entry > 0,
                depositSig: entry > 0 ? depositSig : null
            },
            invitedList: resolvedInvites
        });

        tournaments[t.id] = t;
        await saveTournamentToDb(t);

        console.log(`[TOURNAMENT-RR] Created ${t.id} "${t.name}" (entry=${entry} SKR, invited=${resolvedInvites.length}) by ${creatorName}`);
        const serialized = tournamentEngine.serializeTournament(t);
        socket.emit('tournament_joined', { tournament: serialized });
        broadcastTournaments();

        // Notify online invited players immediately with Join/Reject popup
        for (const inv of t.invitedPlayers) {
            const sid = onlineWallets.get(inv.wallet);
            if (sid) {
                io.to(sid).emit('tournament_invite_received', { tournament: serialized });
            }
        }
    });

    socket.on('tournament_invite_player', async ({ tournamentId, targetWallet } = {}) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) return;
        const t = tournaments[tournamentId];
        if (!t || t.status !== 'open') {
            socket.emit('tournament_error', { message: 'Tournament room is already closed.' });
            return;
        }
        if (t.creatorWallet !== socket.wallet) {
            socket.emit('tournament_error', { message: 'Only the tournament organizer can invite players.' });
            return;
        }
        if (!targetWallet || targetWallet.startsWith('Guest') || targetWallet === socket.wallet) {
            socket.emit('tournament_error', { message: 'Invalid player selected.' });
            return;
        }

        const targetUser = await getUser(targetWallet).catch(() => null);
        const addRes = tournamentEngine.addInvitedPlayer(t, {
            wallet: targetWallet,
            name: targetUser?.name || formatShortWallet(targetWallet),
            avatar: (targetUser?.avatar && targetUser.avatar.length <= 60000) ? targetUser.avatar : null,
            level: targetUser?.level || 1
        });
        if (!addRes.ok) {
            socket.emit('tournament_error', { message: addRes.error });
            return;
        }

        await saveTournamentToDb(t);
        const serialized = tournamentEngine.serializeTournament(t);
        emitTournamentUpdateToMembers(t, 'tournament_update');
        const targetSid = onlineWallets.get(targetWallet);
        if (targetSid) {
            io.to(targetSid).emit('tournament_invite_received', { tournament: serialized });
        }
    });

    socket.on('tournament_respond_invite', async ({ tournamentId, response, depositSig } = {}) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) {
            socket.emit('tournament_error', { message: 'Connect your Solana wallet first.' });
            return;
        }
        const t = tournaments[tournamentId];
        if (!t || t.status !== 'open') {
            socket.emit('tournament_error', { message: 'Tournament room is no longer open.' });
            return;
        }
        const inv = (t.invitedPlayers || []).find(i => i.wallet === socket.wallet);
        if (!inv) {
            socket.emit('tournament_error', { message: 'You were not invited to this tournament.' });
            return;
        }

        if (response === 'reject') {
            inv.status = 'rejected';
            inv.respondedAt = Date.now();
            tournamentEngine.syncTournamentPrizes(t);
            const autoClose = tournamentEngine.checkShouldAutoClose(t);
            if (autoClose) {
                tournamentEngine.closeTournamentRoom(t);
            }
            await saveTournamentToDb(t);
            socket.emit('tournament_invite_dismissed', { tournamentId });
            emitTournamentUpdateToMembers(t, autoClose ? 'tournament_room_closed' : 'tournament_update');
            return;
        }

        // JOIN (verify on-chain deposit if staked!)
        if (t.players.some(p => p.wallet === socket.wallet)) {
            socket.emit('tournament_joined', { tournament: tournamentEngine.serializeTournament(t) });
            return;
        }

        const entry = Number(t.entryFeeSkr || 0);
        if (entry > 0) {
            if (!socket.authenticated) {
                socket.emit('tournament_error', { message: 'Reconnect your wallet to join a staked SKR tournament.' });
                return;
            }
            const check = await verifySkrDeposit(depositSig, socket.wallet, entry);
            if (!tournaments[tournamentId] || tournaments[tournamentId].status !== 'open') {
                if (check.verified) {
                    const ref = await sendEscrowSkr(socket.wallet, entry, 'tournament_late_join_refund');
                    socket.emit('tournament_error', {
                        message: ref.success
                            ? `Room closed while confirming. Refunded ${entry} SKR automatically!`
                            : 'Room closed while confirming. Contact support for refund.'
                    });
                } else {
                    socket.emit('tournament_error', { message: 'Tournament room is already closed.' });
                }
                return;
            }
            if (!check.verified) {
                socket.emit('tournament_error', { message: check.reason || 'On-chain SKR deposit verification failed.' });
                return;
            }
        }

        const user = await getUser(socket.wallet).catch(() => ({}));
        const playerName = user.name || formatShortWallet(socket.wallet);
        inv.status = 'joined';
        inv.respondedAt = Date.now();
        t.players.push({
            wallet: socket.wallet,
            name: playerName,
            avatar: (user.avatar && user.avatar.length <= 60000) ? user.avatar : null,
            level: user.level || 1,
            paid: entry > 0,
            depositSig: entry > 0 ? depositSig : null,
            joinedAt: Date.now()
        });
        tournamentEngine.syncTournamentPrizes(t);

        const autoClose = tournamentEngine.checkShouldAutoClose(t);
        if (autoClose) {
            tournamentEngine.closeTournamentRoom(t);
            console.log(`[TOURNAMENT-RR] All invited players joined! Room CLOSED for ${t.id} (${t.players.length} players, pot=${t.totalPotSkr} SKR)`);
        }

        await saveTournamentToDb(t);
        socket.emit('tournament_invite_dismissed', { tournamentId });
        socket.emit('tournament_joined', { tournament: tournamentEngine.serializeTournament(t) });
        emitTournamentUpdateToMembers(t, autoClose ? 'tournament_room_closed' : 'tournament_update');
    });

    socket.on('tournament_close_room', async ({ tournamentId } = {}) => {
        if (!socket.wallet) return;
        const t = tournaments[tournamentId];
        if (!t || t.creatorWallet !== socket.wallet) {
            socket.emit('tournament_error', { message: 'Only the organizer can close the room.' });
            return;
        }
        const closeRes = tournamentEngine.closeTournamentRoom(t);
        if (!closeRes.ok) {
            socket.emit('tournament_error', { message: closeRes.error });
            return;
        }
        await saveTournamentToDb(t);

        // If all pairs already finished playing before closing, finalize immediately!
        const { totalMatches, completedMatches } = tournamentEngine.computeStandings(t);
        if (totalMatches > 0 && completedMatches >= totalMatches) {
            tournamentEngine.finalizeTournament(t);
            await settleCompletedTournament(t);
        } else {
            emitTournamentUpdateToMembers(t, 'tournament_room_closed');
        }
    });

    socket.on('leave_tournament', async ({ tournamentId } = {}) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) return;
        const t = tournaments[tournamentId];
        if (!t || t.status !== 'open') {
            socket.emit('tournament_error', { message: 'Cannot leave after tournament room is closed.' });
            return;
        }
        if ((t.matches || []).length > 0) {
            socket.emit('tournament_error', { message: 'Cannot leave after matches have started.' });
            return;
        }
        const idx = t.players.findIndex(p => p.wallet === socket.wallet);
        if (idx === -1) return;

        if (t.creatorWallet === socket.wallet || t.players.length <= 1) {
            await cancelAndRefundTournament(tournamentId, `Cancelled by ${t.creatorName}.`);
            return;
        }

        const [removed] = t.players.splice(idx, 1);
        const inv = (t.invitedPlayers || []).find(i => i.wallet === socket.wallet);
        if (inv) { inv.status = 'rejected'; inv.respondedAt = Date.now(); }
        tournamentEngine.syncTournamentPrizes(t);
        await saveTournamentToDb(t);

        let refundSig = null;
        if (t.entryFeeSkr > 0 && removed.paid) {
            const ref = await sendEscrowSkr(removed.wallet, t.entryFeeSkr, 'tournament_leave_refund');
            refundSig = ref.signature || null;
        }
        socket.emit('tournament_left', {
            tournamentId,
            refundSkr: (t.entryFeeSkr > 0 && removed.paid) ? t.entryFeeSkr : 0,
            refundSig
        });
        emitTournamentUpdateToMembers(t, 'tournament_update');
    });

    // IN-ROOM TOURNAMENT MATCH CHALLENGE (between any 2 joined & paid players who haven't played each other yet!)
    socket.on('tournament_challenge_player', async ({ tournamentId, targetWallet } = {}) => {
        if (!socket.wallet || socket.wallet.startsWith('Guest')) return;
        const t = tournaments[tournamentId];
        if (!t || (t.status !== 'open' && t.status !== 'in_progress')) {
            socket.emit('tournament_error', { message: 'Tournament is not active.' });
            return;
        }
        if (!targetWallet || targetWallet === socket.wallet) return;

        const me = t.players.find(p => p.wallet === socket.wallet);
        const opp = t.players.find(p => p.wallet === targetWallet);
        if (!me || !opp) {
            socket.emit('tournament_error', { message: 'Both players must have joined this tournament.' });
            return;
        }
        if (t.entryFeeSkr > 0 && (!me.paid || !opp.paid)) {
            socket.emit('tournament_error', { message: 'Both players must have paid the SKR entry fee.' });
            return;
        }
        if (tournamentEngine.hasPairPlayed(t, socket.wallet, targetWallet)) {
            socket.emit('tournament_error', { message: `You already played against ${opp.name} in this tournament.` });
            return;
        }

        const targetSid = onlineWallets.get(targetWallet);
        if (!targetSid || !io.sockets.sockets.has(targetSid)) {
            socket.emit('tournament_error', { message: `${opp.name} is currently offline.` });
            return;
        }
        const targetPresence = onlineUsersMap.get(targetSid);
        const targetMulti = getActiveMultiMatchInfo(targetSid, targetWallet);
        if (targetMulti.inMulti || targetPresence?.status === 'single') {
            socket.emit('tournament_error', { message: `${opp.name} is currently busy in a match.` });
            return;
        }

        const key = `${tournamentId}:${socket.wallet}->${targetWallet}`;
        pendingTournamentChallenges.set(key, { createdAt: Date.now() });
        tournamentEngine.recordChallengeAttempt(t, socket.wallet, targetWallet);
        await saveTournamentToDb(t);
        io.to(targetSid).emit('tournament_match_challenge', {
            tournamentId,
            tournamentName: t.name,
            entryFeeSkr: t.entryFeeSkr,
            fromWallet: socket.wallet,
            fromName: me.name,
            fromLevel: me.level || 1
        });
        socket.emit('tournament_challenge_sent', { tournamentId, targetWallet, targetName: opp.name });
    });

    socket.on('tournament_challenge_response', async ({ tournamentId, fromWallet, response } = {}) => {
        if (!socket.wallet || !tournamentId || !fromWallet) return;
        const key = `${tournamentId}:${fromWallet}->${socket.wallet}`;
        const saved = pendingTournamentChallenges.get(key);
        pendingTournamentChallenges.delete(key);

        const t = tournaments[tournamentId];
        const reqSid = onlineWallets.get(fromWallet);
        if (!saved || !t) return;

        if (response !== 'accept') {
            const me = t.players.find(p => p.wallet === socket.wallet);
            const challenger = t.players.find(p => p.wallet === fromWallet);
            const decRes = tournamentEngine.recordChallengeDecline(t, fromWallet, socket.wallet);
            await saveTournamentToDb(t);

            if (decRes.forfeited) {
                console.log(`[TOURNAMENT-RR] ${me?.name || socket.wallet} reached 3 declines vs ${challenger?.name || fromWallet} -> FORFEIT WIN!`);
                if (reqSid) {
                    io.to(reqSid).emit('tournament_error', {
                        message: `${me?.name || 'Opponent'} declined 3 times — you win by Forfeit (+3 PTS)!`
                    });
                }
                socket.emit('tournament_error', {
                    message: `3 declines reached vs ${challenger?.name || 'Opponent'} — match awarded by Forfeit.`
                });
                if (decRes.matchRes && decRes.matchRes.completed) {
                    await settleCompletedTournament(t);
                } else {
                    emitTournamentUpdateToMembers(t, 'tournament_update');
                }
            } else {
                if (reqSid) {
                    io.to(reqSid).emit('tournament_error', {
                        message: `${me?.name || 'Opponent'} declined (${decRes.declines}/3 declines — 3 = automatic Forfeit).`
                    });
                }
                emitTournamentUpdateToMembers(t, 'tournament_update');
            }
            return;
        }

        if (!reqSid) return;
        if (tournamentEngine.hasPairPlayed(t, fromWallet, socket.wallet)) {
            socket.emit('tournament_error', { message: 'This tournament matchup was already played.' });
            return;
        }

        await launchTournamentChallengeMatch(t, reqSid, fromWallet, socket.id, socket.wallet);
    });

    socket.on('disconnect', () => {
        onlineUsersMap.delete(socket.id);
        if (socket.wallet) {
            // ONLY delete from maps if THIS socket is the one currently registered for this wallet
            if (onlineWallets.get(socket.wallet) === socket.id) {
                onlineWallets.delete(socket.wallet);
                console.log(`[SERVER] Wallet unregistered on disconnect: ${socket.wallet}`);
            } else {
                console.log(`[SERVER] Stale socket disconnected for ${socket.wallet}, keeping active mapping.`);
            }
        }

        // Broadcast online count & players after disconnect
        broadcastOnlinePlayers();
        console.log(`[SERVER] Broadcasted online count after disconnect: ${io.sockets.sockets.size}`);

        if (waitingPlayer && waitingPlayer.socketId === socket.id) {
            waitingPlayer = null;
        }

        clearLobby(socket.id, socket.wallet);

        // Cancel & refund any pending stake deposit room if a player disconnects before match starts
        for (const [pRoomId, pRoom] of Object.entries(pendingStakeRooms)) {
            if (pRoom.players && pRoom.players[socket.id]) {
                const name = pRoom.players[socket.id].name || 'Opponent';
                cancelPendingStakeRoom(pRoomId, `${name} disconnected before paying stake.`);
            }
        }

        for (const [roomId, game] of Object.entries(games)) {
            if (game.players.includes(socket.id)) {
                // ... (handling disconnect within game)
                const myData = game.playerData[socket.id];
                const wallet = myData ? myData.wallet : null;

                if (wallet) {
                    io.to(roomId).emit('game_update', { type: 'opponent_disconnectING', payload: { timeLeft: 60 } });

                    disconnectTimers[wallet] = {
                        roomId,
                        timeout: setTimeout(async () => {
                            if (games[roomId]) {
                                const game = games[roomId];
                                // Identify Winner (The one who stayed)
                                const winnerSocketId = game.players.find(pid => {
                                    return game.playerData[pid] && game.playerData[pid].wallet !== wallet;
                                });

                                if (winnerSocketId) {
                                    const wData = game.playerData[winnerSocketId];
                                    const lData = game.playerData[socket.id] || { wallet, name: formatShortWallet(wallet) };
                                    const multiMode = Number(game.stakeSkr || 0) > 0 ? 'multi_stake' : 'multi_free';
                                    if (wData && wData.wallet && !wData.wallet.startsWith('Guest')) {
                                        const wRes = await updateStats(wData.wallet, 'win', multiMode);
                                        const updatedW = await getUser(wData.wallet);
                                        emitProfileUpdate(winnerSocketId, updatedW, wRes);
                                    }
                                    await recordMultiplayerMatch({
                                        game,
                                        winnerData: wData,
                                        loserData: lData,
                                        reason: 'disconnect_forfeit'
                                    });
                                    await settleStakedMatch(game, winnerSocketId, 'disconnect_forfeit');
                                }
                                // Update Loser (The one who disconnected)
                                if (wallet && !wallet.startsWith('Guest')) {
                                    const multiMode = Number(game.stakeSkr || 0) > 0 ? 'multi_stake' : 'multi_free';
                                    await updateStats(wallet, 'loss', multiMode);
                                    // (Emit not possible here usually as socket is gone, but syncs on next join)
                                }

                                io.to(roomId).emit('game_update', { type: 'opponent_disconnected', payload: {} });
                                delete games[roomId];
                                broadcastOnlinePlayers();
                                if (game.tournamentId && winnerSocketId && game.playerData[winnerSocketId]) {
                                    await onTournamentMatchFinished(game, game.playerData[winnerSocketId].wallet, wallet, 'disconnect_forfeit');
                                }
                            }
                            delete disconnectTimers[wallet];
                        }, 60000)
                    };
                } else {
                    socket.to(roomId).emit('game_update', { type: 'opponent_disconnected', payload: {} });
                    delete games[roomId];
                    broadcastOnlinePlayers();
                }
                break;
            }
        }
    });
});

const PORT = 3001;
server.listen(PORT, () => {
    console.log(`SERVER RUNNING on port ${PORT}`);
    setTimeout(() => loadTournamentsFromDb(), 2000);
    // Automatically replace legacy v1 custom nicknames with verified on-chain .skr domains
    setTimeout(() => syncAllUsersSkrDomains({ forceRefresh: false }).catch(() => {}), 8000);

    // Periodically broadcast online count & players to keep everyone in sync
    setInterval(() => {
        broadcastOnlinePlayers();
    }, 10000); // Every 10 seconds

    // Auto-finalize & pay out expired Round-Robin tournaments so funds can never get stuck!
    setInterval(async () => {
        const now = Date.now();
        for (const t of Object.values(tournaments)) {
            if (t && t.status === 'in_progress' && t.deadlineAt && now >= t.deadlineAt) {
                console.log(`[TOURNAMENT-RR] Deadline reached for ${t.id} "${t.name}" — resolving unplayed matches & settling payouts!`);
                const finRes = tournamentEngine.resolveExpiredTournament(t);
                if (finRes.ok && finRes.completed) {
                    await settleCompletedTournament(t);
                }
            }
        }
    }, 30000); // Check every 30 seconds
});
