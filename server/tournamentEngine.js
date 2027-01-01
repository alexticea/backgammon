const crypto = require('crypto');

const roundSkr = (val) => Math.round(Number(val) * 10000) / 10000;

function makePairKey(w1, w2) {
    return [String(w1 || ''), String(w2 || '')].sort().join('__');
}

function computePrizeBreakdown(entryFeeSkr, playerCount) {
    const entry = Number(entryFeeSkr) > 0 ? roundSkr(Number(entryFeeSkr)) : 0;
    const count = Math.max(0, Number(playerCount) || 0);
    const totalPotSkr = roundSkr(entry * count);
    if (entry <= 0 || totalPotSkr <= 0) {
        return {
            totalPotSkr: 0,
            firstPrizeSkr: 0,
            secondPrizeSkr: 0,
            organizerFeeSkr: 0,
            platformFeeSkr: 0
        };
    }
    const firstPrizeSkr = roundSkr(totalPotSkr * 0.60);
    const secondPrizeSkr = roundSkr(totalPotSkr * 0.25);
    const organizerFeeSkr = roundSkr(totalPotSkr * 0.10);
    const platformFeeSkr = roundSkr(totalPotSkr - firstPrizeSkr - secondPrizeSkr - organizerFeeSkr);
    return { totalPotSkr, firstPrizeSkr, secondPrizeSkr, organizerFeeSkr, platformFeeSkr };
}

function syncTournamentPrizes(t) {
    // While open, project pot using joined + pending invites if larger than joined, or exact joined once closed
    const basisCount = t.status === 'open'
        ? Math.max(t.players.length, t.players.length + (t.invitedPlayers || []).filter(i => i.status === 'pending').length)
        : t.players.length;
    const actualPrizes = computePrizeBreakdown(t.entryFeeSkr, t.players.length);
    const projectedPrizes = computePrizeBreakdown(t.entryFeeSkr, basisCount);

    t.totalPotSkr = actualPrizes.totalPotSkr;
    t.firstPrizeSkr = actualPrizes.firstPrizeSkr;
    t.secondPrizeSkr = actualPrizes.secondPrizeSkr;
    t.organizerFeeSkr = actualPrizes.organizerFeeSkr;
    t.platformFeeSkr = actualPrizes.platformFeeSkr;
    t.projectedPotSkr = projectedPrizes.totalPotSkr;
    return t;
}

function createTournament({ name, entryFeeSkr, durationHours = 24, creator, invitedList = [] }) {
    const entry = Number(entryFeeSkr) > 0 ? roundSkr(Number(entryFeeSkr)) : 0;
    const allowedHours = [1, 6, 24, 48, 168];
    const cleanHours = allowedHours.includes(Number(durationHours)) ? Number(durationHours) : 24;
    const durationMs = cleanHours * 60 * 60 * 1000;
    const id = `trn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const cleanName = (typeof name === 'string' && name.trim().length > 0)
        ? name.trim().slice(0, 32)
        : `Play24 League #${Math.floor(100 + crypto.randomInt(0, 900))}`;

    const seenWallets = new Set([creator.wallet]);
    const cleanInvites = [];
    for (const inv of (Array.isArray(invitedList) ? invitedList : [])) {
        if (!inv || !inv.wallet || inv.wallet.startsWith('Guest') || seenWallets.has(inv.wallet)) continue;
        seenWallets.add(inv.wallet);
        cleanInvites.push({
            wallet: inv.wallet,
            name: inv.name || `${inv.wallet.slice(0, 4)}...${inv.wallet.slice(-4)}`,
            avatar: (inv.avatar && inv.avatar.length <= 60000) ? inv.avatar : null,
            level: inv.level || 1,
            status: 'pending', // 'pending' | 'joined' | 'rejected'
            invitedAt: Date.now(),
            respondedAt: null
        });
    }

    const t = {
        id,
        name: cleanName,
        format: 'round_robin',
        entryFeeSkr: entry,
        totalPotSkr: 0,
        projectedPotSkr: 0,
        firstPrizeSkr: 0,
        secondPrizeSkr: 0,
        organizerFeeSkr: 0,
        platformFeeSkr: 0,
        creatorWallet: creator.wallet,
        creatorName: creator.name,
        status: 'open', // 'open' (waiting for invites to join) | 'in_progress' (room closed, round-robin playing) | 'completed' | 'cancelled'
        players: [{
            wallet: creator.wallet,
            name: creator.name,
            avatar: (creator.avatar && creator.avatar.length <= 60000) ? creator.avatar : null,
            level: creator.level || 1,
            paid: entry > 0 ? !!creator.paid : true,
            depositSig: creator.depositSig || null,
            joinedAt: Date.now()
        }],
        invitedPlayers: cleanInvites,
        matches: [], // Completed round-robin matches: { pairKey, p1Wallet, p1Name, p2Wallet, p2Name, winnerWallet, loserWallet, reason, playedAt }
        challengeLog: {}, // pairKey -> { challengesBy: {}, declinesBy: {}, lastDeclineAt: {} }
        durationHours: cleanHours,
        durationMs,
        deadlineAt: null,
        firstPlace: null,
        secondPlace: null,
        organizerPayout: null,
        payoutProcessed: false,
        createdAt: Date.now(),
        closedAt: null,
        completedAt: null
    };

    return syncTournamentPrizes(t);
}

function addInvitedPlayer(tournament, target) {
    if (!tournament || tournament.status !== 'open') {
        return { ok: false, error: 'Tournament room is already closed.' };
    }
    if (!target || !target.wallet || target.wallet.startsWith('Guest')) {
        return { ok: false, error: 'Invalid player.' };
    }
    if (tournament.players.some(p => p.wallet === target.wallet)) {
        return { ok: false, error: 'Player already joined this tournament.' };
    }
    const existing = (tournament.invitedPlayers || []).find(i => i.wallet === target.wallet);
    if (existing) {
        if (existing.status === 'pending') {
            return { ok: false, error: 'Player is already invited.' };
        }
        // Re-invite if previously rejected
        existing.status = 'pending';
        existing.invitedAt = Date.now();
        existing.respondedAt = null;
        if (target.name) existing.name = target.name;
        syncTournamentPrizes(tournament);
        return { ok: true, invite: existing };
    }
    const inv = {
        wallet: target.wallet,
        name: target.name || `${target.wallet.slice(0, 4)}...${target.wallet.slice(-4)}`,
        avatar: (target.avatar && target.avatar.length <= 60000) ? target.avatar : null,
        level: target.level || 1,
        status: 'pending',
        invitedAt: Date.now(),
        respondedAt: null
    };
    tournament.invitedPlayers.push(inv);
    syncTournamentPrizes(tournament);
    return { ok: true, invite: inv };
}

function checkShouldAutoClose(tournament) {
    if (!tournament || tournament.status !== 'open') return false;
    const invites = tournament.invitedPlayers || [];
    if (invites.length === 0) return false;
    const anyPending = invites.some(i => i.status === 'pending');
    if (anyPending) return false;
    return tournament.players.length >= 2;
}

function closeTournamentRoom(tournament) {
    if (!tournament || tournament.status !== 'open') {
        return { ok: false, error: 'Tournament is not open.' };
    }
    if (tournament.players.length < 2) {
        return { ok: false, error: 'At least 2 players must join before closing the room.' };
    }
    tournament.status = 'in_progress';
    tournament.closedAt = Date.now();
    const dur = Number(tournament.durationMs) > 0 ? Number(tournament.durationMs) : (24 * 60 * 60 * 1000);
    tournament.deadlineAt = tournament.closedAt + dur;
    // Mark any remaining pending invites as expired/rejected once room closes
    for (const inv of (tournament.invitedPlayers || [])) {
        if (inv.status === 'pending') {
            inv.status = 'rejected';
            inv.respondedAt = Date.now();
        }
    }
    syncTournamentPrizes(tournament);
    return { ok: true };
}

function computeStandings(tournament) {
    const players = tournament.players || [];
    const matches = tournament.matches || [];
    const map = new Map();

    for (const p of players) {
        map.set(p.wallet, {
            wallet: p.wallet,
            name: p.name,
            level: p.level || 1,
            paid: !!p.paid,
            played: 0,
            wins: 0,
            losses: 0,
            points: 0,
            joinedAt: p.joinedAt || 0
        });
    }

    const headToHead = new Map(); // pairKey -> winnerWallet
    for (const m of matches) {
        const w = map.get(m.winnerWallet);
        const l = map.get(m.loserWallet);
        if (w) {
            w.played += 1;
            w.wins += 1;
            w.points += 3;
        }
        if (l) {
            l.played += 1;
            l.losses += 1;
        }
        if (m.pairKey && m.winnerWallet) {
            headToHead.set(m.pairKey, m.winnerWallet);
        }
    }

    const rows = Array.from(map.values());
    rows.sort((a, b) => {
        if (b.points !== a.points) return b.points - a.points;
        if (b.wins !== a.wins) return b.wins - a.wins;
        // Direct head-to-head tiebreaker
        const pk = makePairKey(a.wallet, b.wallet);
        const h2hWinner = headToHead.get(pk);
        if (h2hWinner === a.wallet) return -1;
        if (h2hWinner === b.wallet) return 1;
        if (a.losses !== b.losses) return a.losses - b.losses;
        return a.joinedAt - b.joinedAt;
    });

    const n = players.length;
    const totalMatches = n >= 2 ? (n * (n - 1)) / 2 : 0;
    return {
        standings: rows.map((r, idx) => ({ ...r, rank: idx + 1 })),
        totalMatches,
        completedMatches: matches.length
    };
}

function hasPairPlayed(tournament, w1, w2) {
    const pk = makePairKey(w1, w2);
    return (tournament.matches || []).some(m => m.pairKey === pk);
}

const DECLINE_FORFEIT_LIMIT = 3;
const DECLINE_COOLDOWN_MS = 30 * 1000; // Prevent spamming 3 rapid challenges in 2 seconds

function ensurePairLog(tournament, w1, w2) {
    if (!tournament.challengeLog) tournament.challengeLog = {};
    const pk = makePairKey(w1, w2);
    if (!tournament.challengeLog[pk]) {
        tournament.challengeLog[pk] = { challengesBy: {}, declinesBy: {}, lastDeclineAt: {} };
    }
    return { pk, log: tournament.challengeLog[pk] };
}

function recordChallengeAttempt(tournament, challengerWallet, targetWallet) {
    const { log } = ensurePairLog(tournament, challengerWallet, targetWallet);
    log.challengesBy[challengerWallet] = (log.challengesBy[challengerWallet] || 0) + 1;
    return log.challengesBy[challengerWallet];
}

function recordChallengeDecline(tournament, challengerWallet, declinerWallet) {
    if (hasPairPlayed(tournament, challengerWallet, declinerWallet)) {
        return { forfeited: false, declines: 0, alreadyPlayed: true };
    }
    const { log } = ensurePairLog(tournament, challengerWallet, declinerWallet);
    const now = Date.now();
    const prevTs = log.lastDeclineAt[declinerWallet] || 0;
    // Count decline only if at least 30s passed since last counted decline for this pair (anti-spam)
    if (now - prevTs >= DECLINE_COOLDOWN_MS) {
        log.declinesBy[declinerWallet] = (log.declinesBy[declinerWallet] || 0) + 1;
        log.lastDeclineAt[declinerWallet] = now;
    }
    const declines = log.declinesBy[declinerWallet] || 0;
    if (declines >= DECLINE_FORFEIT_LIMIT) {
        const matchRes = recordRoundRobinMatch(tournament, challengerWallet, declinerWallet, 'decline_forfeit');
        return { forfeited: true, declines, matchRes };
    }
    return { forfeited: false, declines };
}

function resolveExpiredTournament(tournament) {
    if (!tournament || tournament.status !== 'in_progress') {
        return { ok: false, error: 'Tournament not in progress.' };
    }
    const players = tournament.players || [];
    for (let i = 0; i < players.length; i++) {
        for (let j = i + 1; j < players.length; j++) {
            const pA = players[i];
            const pB = players[j];
            if (hasPairPlayed(tournament, pA.wallet, pB.wallet)) continue;
            const pk = makePairKey(pA.wallet, pB.wallet);
            const log = (tournament.challengeLog && tournament.challengeLog[pk]) || null;
            const cA = Number(log?.challengesBy?.[pA.wallet] || 0);
            const cB = Number(log?.challengesBy?.[pB.wallet] || 0);
            if (cA > cB) {
                tournament.matches.push({
                    pairKey: pk,
                    p1Wallet: pA.wallet,
                    p1Name: pA.name,
                    p2Wallet: pB.wallet,
                    p2Name: pB.name,
                    winnerWallet: pA.wallet,
                    loserWallet: pB.wallet,
                    reason: 'timeout_forfeit',
                    playedAt: Date.now()
                });
            } else if (cB > cA) {
                tournament.matches.push({
                    pairKey: pk,
                    p1Wallet: pB.wallet,
                    p1Name: pB.name,
                    p2Wallet: pA.wallet,
                    p2Name: pA.name,
                    winnerWallet: pB.wallet,
                    loserWallet: pA.wallet,
                    reason: 'timeout_forfeit',
                    playedAt: Date.now()
                });
            }
        }
    }
    return finalizeTournament(tournament);
}

function recordRoundRobinMatch(tournament, winnerWallet, loserWallet, reason = 'win') {
    if (!tournament || (tournament.status !== 'open' && tournament.status !== 'in_progress')) {
        return { ok: false, error: 'Tournament is not active.' };
    }
    const pWin = tournament.players.find(p => p.wallet === winnerWallet);
    const pLose = tournament.players.find(p => p.wallet === loserWallet);
    if (!pWin || !pLose) {
        return { ok: false, error: 'Players are not in this tournament.' };
    }
    const pk = makePairKey(winnerWallet, loserWallet);
    if (hasPairPlayed(tournament, winnerWallet, loserWallet)) {
        return { ok: false, error: 'This matchup was already played.' };
    }

    tournament.matches.push({
        pairKey: pk,
        p1Wallet: pWin.wallet,
        p1Name: pWin.name,
        p2Wallet: pLose.wallet,
        p2Name: pLose.name,
        winnerWallet: pWin.wallet,
        loserWallet: pLose.wallet,
        reason,
        playedAt: Date.now()
    });

    syncTournamentPrizes(tournament);
    const { standings, totalMatches, completedMatches } = computeStandings(tournament);

    // Check if ALL matches are complete (only finalize once room is closed!)
    if (tournament.status === 'in_progress' && totalMatches > 0 && completedMatches >= totalMatches) {
        return finalizeTournament(tournament);
    }

    return { ok: true, completed: false, standings, totalMatches, completedMatches };
}

function finalizeTournament(tournament) {
    syncTournamentPrizes(tournament);
    const { standings, totalMatches, completedMatches } = computeStandings(tournament);
    const first = standings[0] || null;
    const second = standings[1] || null;

    tournament.status = 'completed';
    tournament.completedAt = Date.now();
    tournament.firstPlace = first ? {
        wallet: first.wallet,
        name: first.name,
        wins: first.wins,
        losses: first.losses,
        points: first.points,
        payoutSkr: tournament.firstPrizeSkr,
        payoutSig: null
    } : null;
    tournament.secondPlace = second ? {
        wallet: second.wallet,
        name: second.name,
        wins: second.wins,
        losses: second.losses,
        points: second.points,
        payoutSkr: tournament.secondPrizeSkr,
        payoutSig: null
    } : null;
    tournament.organizerPayout = {
        wallet: tournament.creatorWallet,
        name: tournament.creatorName,
        payoutSkr: tournament.organizerFeeSkr,
        payoutSig: null
    };

    return {
        ok: true,
        completed: true,
        standings,
        totalMatches,
        completedMatches,
        firstPlace: tournament.firstPlace,
        secondPlace: tournament.secondPlace,
        organizerPayout: tournament.organizerPayout
    };
}

function serializeTournament(t) {
    if (!t) return null;
    syncTournamentPrizes(t);
    const { standings, totalMatches, completedMatches } = computeStandings(t);
    return {
        id: t.id,
        name: t.name,
        format: 'round_robin',
        entryFeeSkr: t.entryFeeSkr,
        totalPotSkr: t.totalPotSkr,
        projectedPotSkr: t.projectedPotSkr,
        firstPrizeSkr: t.firstPrizeSkr,
        secondPrizeSkr: t.secondPrizeSkr,
        organizerFeeSkr: t.organizerFeeSkr,
        platformFeeSkr: t.platformFeeSkr,
        creatorWallet: t.creatorWallet,
        creatorName: t.creatorName,
        status: t.status,
        players: (t.players || []).map(p => ({
            wallet: p.wallet,
            name: p.name,
            avatar: (p.avatar && p.avatar.length <= 60000) ? p.avatar : null,
            level: p.level || 1,
            paid: !!p.paid,
            joinedAt: p.joinedAt
        })),
        invitedPlayers: (t.invitedPlayers || []).map(i => ({
            wallet: i.wallet,
            name: i.name,
            level: i.level || 1,
            status: i.status,
            invitedAt: i.invitedAt
        })),
        matches: (t.matches || []).map(m => ({ ...m })),
        challengeLog: t.challengeLog || {},
        durationHours: t.durationHours || 24,
        deadlineAt: t.deadlineAt || null,
        standings,
        totalMatches,
        completedMatches,
        firstPlace: t.firstPlace ? { ...t.firstPlace } : null,
        secondPlace: t.secondPlace ? { ...t.secondPlace } : null,
        organizerPayout: t.organizerPayout ? { ...t.organizerPayout } : null,
        createdAt: t.createdAt,
        closedAt: t.closedAt,
        completedAt: t.completedAt
    };
}

module.exports = {
    makePairKey,
    computePrizeBreakdown,
    syncTournamentPrizes,
    createTournament,
    addInvitedPlayer,
    checkShouldAutoClose,
    closeTournamentRoom,
    computeStandings,
    hasPairPlayed,
    recordChallengeAttempt,
    recordChallengeDecline,
    resolveExpiredTournament,
    recordRoundRobinMatch,
    finalizeTournament,
    serializeTournament
};
