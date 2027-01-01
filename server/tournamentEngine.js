const crypto = require('crypto');

const roundSkr = (val) => Math.round(Number(val) * 10000) / 10000;

function cryptoShuffle(list) {
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function getRoundLabel(maxPlayers, roundIndex) {
    const totalRounds = Math.log2(maxPlayers); // 2 for 4p, 3 for 8p
    const roundsFromFinal = totalRounds - 1 - roundIndex;
    if (roundsFromFinal === 0) return 'FINAL';
    if (roundsFromFinal === 1) return 'SEMIFINAL';
    if (roundsFromFinal === 2) return 'QUARTERFINAL';
    return `ROUND ${roundIndex + 1}`;
}

function createTournament({ name, maxPlayers, entryFeeSkr, creator }) {
    const size = Number(maxPlayers) === 8 ? 8 : 4;
    const entry = Number(entryFeeSkr) > 0 ? roundSkr(Number(entryFeeSkr)) : 0;
    const totalPotSkr = roundSkr(entry * size);
    const firstPrizeSkr = entry > 0 ? roundSkr(totalPotSkr * 0.70) : 0;
    const secondPrizeSkr = entry > 0 ? roundSkr(totalPotSkr * 0.25) : 0;
    const feeSkr = entry > 0 ? roundSkr(totalPotSkr - firstPrizeSkr - secondPrizeSkr) : 0;

    const id = `trn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const cleanName = (typeof name === 'string' && name.trim().length > 0)
        ? name.trim().slice(0, 32)
        : `Play24 Cup #${Math.floor(100 + crypto.randomInt(0, 900))}`;

    return {
        id,
        name: cleanName,
        maxPlayers: size,
        entryFeeSkr: entry,
        totalPotSkr,
        firstPrizeSkr,
        secondPrizeSkr,
        feeSkr,
        creatorWallet: creator.wallet,
        creatorName: creator.name,
        status: 'open', // 'open' | 'in_progress' | 'completed' | 'cancelled'
        players: [{
            wallet: creator.wallet,
            name: creator.name,
            avatar: creator.avatar || null,
            level: creator.level || 1,
            stats: creator.stats || { wins: 0, losses: 0, xp: 0 },
            paid: entry > 0 ? !!creator.paid : true,
            depositSig: creator.depositSig || null,
            joinedAt: Date.now()
        }],
        rounds: [],
        firstPlace: null,
        secondPlace: null,
        payoutProcessed: false,
        createdAt: Date.now(),
        startedAt: null,
        completedAt: null
    };
}

function startBracket(tournament) {
    if (!tournament || tournament.status !== 'open') {
        return { ok: false, error: 'Tournament is not open.' };
    }
    if (tournament.players.length !== tournament.maxPlayers) {
        return { ok: false, error: 'Tournament is not full yet.' };
    }

    const seeded = cryptoShuffle(tournament.players);
    const totalRounds = Math.log2(tournament.maxPlayers);
    const rounds = [];

    for (let r = 0; r < totalRounds; r++) {
        const matchesInRound = tournament.maxPlayers / Math.pow(2, r + 1);
        const roundLabel = getRoundLabel(tournament.maxPlayers, r);
        const roundMatches = [];

        for (let m = 0; m < matchesInRound; m++) {
            const p1 = r === 0 ? seeded[m * 2] : null;
            const p2 = r === 0 ? seeded[m * 2 + 1] : null;
            roundMatches.push({
                roundIndex: r,
                matchIndex: m,
                roundLabel,
                p1: p1 ? { wallet: p1.wallet, name: p1.name, avatar: p1.avatar || null, level: p1.level || 1 } : null,
                p2: p2 ? { wallet: p2.wallet, name: p2.name, avatar: p2.avatar || null, level: p2.level || 1 } : null,
                status: 'pending', // 'pending' | 'playing' | 'completed'
                roomId: null,
                winnerWallet: null,
                loserWallet: null,
                reason: null
            });
        }
        rounds.push(roundMatches);
    }

    tournament.rounds = rounds;
    tournament.status = 'in_progress';
    tournament.startedAt = Date.now();
    return { ok: true, rounds };
}

function recordMatchResult(tournament, roundIndex, matchIndex, winnerWallet, loserWallet, reason = 'win') {
    if (!tournament || tournament.status !== 'in_progress') {
        return { ok: false, error: 'Tournament not in progress.' };
    }
    const round = tournament.rounds[roundIndex];
    if (!round || !round[matchIndex]) {
        return { ok: false, error: 'Match not found in bracket.' };
    }
    const match = round[matchIndex];
    if (match.status === 'completed') {
        return { ok: false, error: 'Match already recorded.' };
    }

    const winnerObj = (match.p1 && match.p1.wallet === winnerWallet)
        ? match.p1
        : ((match.p2 && match.p2.wallet === winnerWallet) ? match.p2 : { wallet: winnerWallet, name: winnerWallet.slice(0, 6), avatar: null, level: 1 });
    const loserObj = (match.p1 && match.p1.wallet === loserWallet)
        ? match.p1
        : ((match.p2 && match.p2.wallet === loserWallet) ? match.p2 : { wallet: loserWallet, name: loserWallet.slice(0, 6), avatar: null, level: 1 });

    match.status = 'completed';
    match.winnerWallet = winnerObj.wallet;
    match.loserWallet = loserObj.wallet;
    match.reason = reason;

    const isFinal = roundIndex === tournament.rounds.length - 1;
    if (isFinal) {
        tournament.status = 'completed';
        tournament.completedAt = Date.now();
        tournament.firstPlace = {
            wallet: winnerObj.wallet,
            name: winnerObj.name,
            payoutSkr: tournament.firstPrizeSkr,
            payoutSig: null
        };
        tournament.secondPlace = {
            wallet: loserObj.wallet,
            name: loserObj.name,
            payoutSkr: tournament.secondPrizeSkr,
            payoutSig: null
        };
        return { ok: true, completed: true, firstPlace: tournament.firstPlace, secondPlace: tournament.secondPlace };
    }

    // Advance winner to next round
    const nextRoundIndex = roundIndex + 1;
    const nextMatchIndex = Math.floor(matchIndex / 2);
    const nextSlot = (matchIndex % 2 === 0) ? 'p1' : 'p2';
    const nextMatch = tournament.rounds[nextRoundIndex][nextMatchIndex];
    nextMatch[nextSlot] = {
        wallet: winnerObj.wallet,
        name: winnerObj.name,
        avatar: winnerObj.avatar || null,
        level: winnerObj.level || 1
    };

    const nextMatchReady = !!(nextMatch.p1 && nextMatch.p2 && nextMatch.status === 'pending');
    return {
        ok: true,
        completed: false,
        nextRoundIndex,
        nextMatchIndex,
        nextMatchReady,
        nextMatch
    };
}

function serializeTournament(t) {
    if (!t) return null;
    return {
        id: t.id,
        name: t.name,
        maxPlayers: t.maxPlayers,
        entryFeeSkr: t.entryFeeSkr,
        totalPotSkr: t.totalPotSkr,
        firstPrizeSkr: t.firstPrizeSkr,
        secondPrizeSkr: t.secondPrizeSkr,
        feeSkr: t.feeSkr,
        creatorWallet: t.creatorWallet,
        creatorName: t.creatorName,
        status: t.status,
        players: (t.players || []).map(p => ({
            wallet: p.wallet,
            name: p.name,
            avatar: (p.avatar && p.avatar.length <= 60000) ? p.avatar : null,
            level: p.level || 1,
            paid: !!p.paid
        })),
        rounds: (t.rounds || []).map(r => r.map(m => ({
            roundIndex: m.roundIndex,
            matchIndex: m.matchIndex,
            roundLabel: m.roundLabel,
            p1: m.p1 ? { wallet: m.p1.wallet, name: m.p1.name, level: m.p1.level || 1 } : null,
            p2: m.p2 ? { wallet: m.p2.wallet, name: m.p2.name, level: m.p2.level || 1 } : null,
            status: m.status,
            roomId: m.roomId || null,
            winnerWallet: m.winnerWallet || null,
            loserWallet: m.loserWallet || null,
            reason: m.reason || null
        }))),
        firstPlace: t.firstPlace ? { ...t.firstPlace } : null,
        secondPlace: t.secondPlace ? { ...t.secondPlace } : null,
        createdAt: t.createdAt,
        startedAt: t.startedAt,
        completedAt: t.completedAt
    };
}

module.exports = {
    createTournament,
    startBracket,
    recordMatchResult,
    serializeTournament,
    getRoundLabel
};
