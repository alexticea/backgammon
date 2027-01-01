const crypto = require('crypto');

const PLAYER_WHITE = 1; // 'white' — moves 23 -> 0, bears off at -1, home 0..5
const PLAYER_RED = -1;   // 'red'   — moves 0 -> 23, bears off at -1, home 18..23

function colorNameToNum(color) {
    return color === 'white' ? PLAYER_WHITE : PLAYER_RED;
}

function colorNumToName(num) {
    return num === PLAYER_WHITE ? 'white' : 'red';
}

function opponentOf(player) {
    return player === PLAYER_WHITE ? PLAYER_RED : PLAYER_WHITE;
}

function createInitialBoard() {
    const board = Array.from({ length: 24 }, () => ({ count: 0, player: 0 }));
    const place = (idx, count, player) => {
        board[idx] = { count, player };
    };
    // White (PLAYER_WHITE = 1)
    place(23, 2, PLAYER_WHITE);
    place(12, 5, PLAYER_WHITE);
    place(7, 3, PLAYER_WHITE);
    place(5, 5, PLAYER_WHITE);
    // Red / Black (PLAYER_RED = 2)
    place(0, 2, PLAYER_RED);
    place(11, 5, PLAYER_RED);
    place(16, 3, PLAYER_RED);
    place(18, 5, PLAYER_RED);
    return board;
}

function cloneBoard(board) {
    return board.map(p => ({ count: p.count, player: p.player }));
}

function createInitialGameState() {
    return {
        phase: 'opening_roll', // 'opening_roll' | 'playing' | 'finished'
        openingRolls: { [PLAYER_WHITE]: null, [PLAYER_RED]: null },
        turnColor: null,       // PLAYER_WHITE | PLAYER_RED
        board: createInitialBoard(),
        bar: { [PLAYER_WHITE]: 0, [PLAYER_RED]: 0 },
        off: { [PLAYER_WHITE]: 0, [PLAYER_RED]: 0 },
        dice: [],
        visualDice: [],
        turnHistory: [],
        winnerColor: null
    };
}

function cryptoDie() {
    return crypto.randomInt(1, 7); // Cryptographically secure uniform [1..6]
}

function countRemainingPieces(board, bar, player) {
    let total = Number(bar[player] || 0);
    for (let i = 0; i < 24; i++) {
        if (board[i].player === player) {
            total += board[i].count;
        }
    }
    return total;
}

function canPlayerBearOff(board, bar, player) {
    if ((bar[player] || 0) > 0) return false;
    if (player === PLAYER_WHITE) {
        for (let i = 6; i < 24; i++) {
            if (board[i].player === PLAYER_WHITE && board[i].count > 0) return false;
        }
    } else {
        for (let i = 0; i < 18; i++) {
            if (board[i].player === PLAYER_RED && board[i].count > 0) return false;
        }
    }
    return true;
}

function hasHigherHomeChecker(board, player, index) {
    if (player === PLAYER_WHITE) {
        for (let k = index + 1; k <= 5; k++) {
            if (board[k].player === PLAYER_WHITE && board[k].count > 0) return true;
        }
    } else {
        for (let k = index - 1; k >= 18; k--) {
            if (board[k].player === PLAYER_RED && board[k].count > 0) return true;
        }
    }
    return false;
}

function getValidTargets(board, bar, player, from, dice) {
    if (!Array.isArray(dice) || dice.length === 0) return [];
    const opp = opponentOf(player);
    const uniqueDice = [...new Set(dice)];
    const targets = [];

    if ((bar[player] || 0) > 0) {
        if (from !== 'bar') return [];
        for (const d of uniqueDice) {
            const target = player === PLAYER_WHITE ? (24 - d) : (d - 1);
            if (target >= 0 && target <= 23) {
                const dest = board[target];
                if (!(dest.player === opp && dest.count > 1)) {
                    targets.push(target);
                }
            }
        }
        return targets;
    }

    if (!Number.isInteger(from) || from < 0 || from > 23) return [];
    if (board[from].player !== player || board[from].count <= 0) return [];

    const dir = player === PLAYER_WHITE ? -1 : 1;
    const bearOffAllowed = canPlayerBearOff(board, bar, player);

    for (const d of uniqueDice) {
        const target = from + d * dir;
        if (target >= 0 && target <= 23) {
            const dest = board[target];
            if (!(dest.player === opp && dest.count > 1)) {
                targets.push(target);
            }
        } else if (bearOffAllowed) {
            const isBearOff = player === PLAYER_WHITE ? (target < 0) : (target > 23);
            if (isBearOff) {
                const exact = player === PLAYER_WHITE ? (from - d === -1) : (from + d === 24);
                if (exact || !hasHigherHomeChecker(board, player, from)) {
                    if (!targets.includes(-1)) targets.push(-1);
                }
            }
        }
    }

    return targets;
}

function hasAnyValidMove(board, bar, player, dice) {
    if (!Array.isArray(dice) || dice.length === 0) return false;
    if ((bar[player] || 0) > 0) {
        return getValidTargets(board, bar, player, 'bar', dice).length > 0;
    }
    for (let i = 0; i < 24; i++) {
        if (board[i].player === player && board[i].count > 0) {
            if (getValidTargets(board, bar, player, i, dice).length > 0) {
                return true;
            }
        }
    }
    return false;
}

function handleOpeningRoll(state, player) {
    if (state.phase !== 'opening_roll') {
        return { ok: false, error: 'Opening roll already finished.' };
    }
    if (state.openingRolls[player] !== null) {
        return { ok: false, error: 'You already rolled for opening turn.' };
    }

    const die = cryptoDie();
    state.openingRolls[player] = die;

    const wDie = state.openingRolls[PLAYER_WHITE];
    const rDie = state.openingRolls[PLAYER_RED];
    const result = {
        ok: true,
        rollerColor: player,
        die,
        openingRolls: { [PLAYER_WHITE]: wDie, [PLAYER_RED]: rDie },
        resolved: false,
        tie: false,
        winnerColor: null
    };

    if (wDie !== null && rDie !== null) {
        if (wDie === rDie) {
            result.tie = true;
            // Clear immediately so both players can re-roll cleanly
            state.openingRolls = { [PLAYER_WHITE]: null, [PLAYER_RED]: null };
        } else {
            const winner = wDie > rDie ? PLAYER_WHITE : PLAYER_RED;
            state.phase = 'playing';
            state.turnColor = winner;
            state.dice = [];
            state.visualDice = [];
            state.turnHistory = [];
            result.resolved = true;
            result.winnerColor = winner;
        }
    }

    return result;
}

function handleDiceRoll(state, player) {
    if (state.phase !== 'playing') {
        return { ok: false, error: 'Game is not in playing phase.' };
    }
    if (state.turnColor !== player) {
        return { ok: false, error: 'Not your turn.' };
    }
    if (state.visualDice.length > 0 || state.dice.length > 0) {
        return { ok: false, error: 'Dice already rolled this turn.' };
    }

    const d1 = cryptoDie();
    const d2 = cryptoDie();
    const visualDice = [d1, d2];
    const dice = d1 === d2 ? [d1, d1, d1, d1] : [d1, d2];

    state.visualDice = visualDice;
    state.dice = dice;
    state.turnHistory = [];

    const canMove = hasAnyValidMove(state.board, state.bar, player, dice);
    return {
        ok: true,
        rollerColor: player,
        dice: [...dice],
        visualDice: [...visualDice],
        canMove
    };
}

function handleMove(state, player, from, to) {
    if (state.phase !== 'playing') {
        return { ok: false, error: 'Game is not active.' };
    }
    if (state.turnColor !== player) {
        return { ok: false, error: 'Not your turn.' };
    }
    if (!state.dice || state.dice.length === 0) {
        return { ok: false, error: 'No dice remaining.' };
    }

    const normFrom = from === 'bar' ? 'bar' : Number(from);
    const normTo = Number(to);
    if (!Number.isInteger(normTo) || normTo < -1 || normTo > 23) {
        return { ok: false, error: 'Invalid destination point.' };
    }

    const validTargets = getValidTargets(state.board, state.bar, player, normFrom, state.dice);
    if (!validTargets.includes(normTo)) {
        return { ok: false, error: 'Illegal move rejected by server.' };
    }

    // Determine exact die consumed
    let dieUsed;
    if (normFrom === 'bar') {
        dieUsed = player === PLAYER_WHITE ? (24 - normTo) : (normTo + 1);
    } else if (normTo === -1) {
        const exactDie = player === PLAYER_WHITE ? (normFrom + 1) : (24 - normFrom);
        if (state.dice.includes(exactDie)) {
            dieUsed = exactDie;
        } else {
            // Use smallest available overshoot die
            const overshoots = state.dice
                .filter(d => (player === PLAYER_WHITE ? (normFrom - d < -1) : (normFrom + d > 23)))
                .sort((a, b) => a - b);
            dieUsed = overshoots[0];
        }
    } else {
        dieUsed = Math.abs(normFrom - normTo);
    }

    const dieIdx = state.dice.indexOf(dieUsed);
    if (dieIdx === -1) {
        return { ok: false, error: 'Required die is not available.' };
    }

    // Push snapshot for server-authoritative undo
    state.turnHistory.push({
        board: cloneBoard(state.board),
        bar: { ...state.bar },
        off: { ...state.off },
        dice: [...state.dice]
    });

    // Remove checker from source
    if (normFrom === 'bar') {
        state.bar[player] -= 1;
    } else {
        state.board[normFrom].count -= 1;
        if (state.board[normFrom].count === 0) {
            state.board[normFrom].player = 0;
        }
    }

    // Place checker on destination
    let hit = false;
    let borneOff = false;
    if (normTo === -1) {
        state.off[player] += 1;
        borneOff = true;
    } else {
        const opp = opponentOf(player);
        const dest = state.board[normTo];
        if (dest.player === opp && dest.count === 1) {
            state.bar[opp] += 1;
            dest.player = player;
            dest.count = 1;
            hit = true;
        } else {
            dest.player = player;
            dest.count += 1;
        }
    }

    // Consume die
    state.dice.splice(dieIdx, 1);

    // Check authoritative win condition (all 15 checkers off the board!)
    let winnerColor = null;
    if (countRemainingPieces(state.board, state.bar, player) === 0) {
        winnerColor = player;
        state.winnerColor = player;
        state.phase = 'finished';
        state.dice = [];
    }

    const canMoveNext = winnerColor === null && state.dice.length > 0
        ? hasAnyValidMove(state.board, state.bar, player, state.dice)
        : false;

    return {
        ok: true,
        dieUsed,
        hit,
        borneOff,
        winnerColor,
        canMoveNext
    };
}

function handleUndo(state, player) {
    if (state.phase !== 'playing') {
        return { ok: false, error: 'Game is not active.' };
    }
    if (state.turnColor !== player) {
        return { ok: false, error: 'Not your turn.' };
    }
    if (!state.turnHistory || state.turnHistory.length === 0) {
        return { ok: false, error: 'Nothing to undo.' };
    }

    const snap = state.turnHistory.pop();
    state.board = snap.board;
    state.bar = snap.bar;
    state.off = snap.off;
    state.dice = snap.dice;

    return {
        ok: true,
        canMoveNext: hasAnyValidMove(state.board, state.bar, player, state.dice)
    };
}

function handleEndTurn(state, player) {
    if (state.phase !== 'playing') {
        return { ok: false, error: 'Game is not active.' };
    }
    if (state.turnColor !== player) {
        return { ok: false, error: 'Not your turn.' };
    }
    if (state.visualDice.length === 0) {
        return { ok: false, error: 'You must roll dice before ending your turn.' };
    }
    if (state.dice.length > 0 && hasAnyValidMove(state.board, state.bar, player, state.dice)) {
        return { ok: false, error: 'You still have valid moves remaining.' };
    }

    state.turnColor = opponentOf(player);
    state.dice = [];
    state.visualDice = [];
    state.turnHistory = [];

    return {
        ok: true,
        nextTurnColor: state.turnColor
    };
}

function serializeGameState(state) {
    return {
        phase: state.phase,
        openingRolls: { ...state.openingRolls },
        turnColor: state.turnColor,
        board: cloneBoard(state.board),
        bar: { ...state.bar },
        off: { ...state.off },
        dice: [...state.dice],
        visualDice: [...state.visualDice],
        canUndo: (state.turnHistory || []).length > 0,
        winnerColor: state.winnerColor
    };
}

module.exports = {
    PLAYER_WHITE,
    PLAYER_RED,
    colorNameToNum,
    colorNumToName,
    opponentOf,
    createInitialBoard,
    createInitialGameState,
    cryptoDie,
    countRemainingPieces,
    canPlayerBearOff,
    getValidTargets,
    hasAnyValidMove,
    handleOpeningRoll,
    handleDiceRoll,
    handleMove,
    handleUndo,
    handleEndTurn,
    serializeGameState
};
