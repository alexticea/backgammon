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
const { Server } = require('socket.io');
const cors = require('cors');
const mongoose = require('mongoose');

const app = express();
app.use(cors());

// --- DATABASE SETUP ---
let dbType = 'lowdb';
let User; // Mongoose Model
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
        .then(() => console.log('[SERVER] Connected to MongoDB'))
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
        xp: { type: Number, default: 0 },
        level: { type: Number, default: 1 }
    });
    User = mongoose.model('User', userSchema);
} else {
    console.log('[SERVER] No MONGO_URI. Using local LowDB (db.json). NOT PERSISTENT ON RENDER!');
    const low = require('lowdb');
    const FileSync = require('lowdb/adapters/FileSync');
    const adapter = new FileSync('db.json');
    db = low(adapter);
    db.defaults({ users: [] }).write();
}

// --- DB HELPERS (ASYNC) ---

const getUser = async (wallet) => {
    if (dbType === 'mongo') {
        let user = await User.findOne({ wallet });
        if (!user) {
            console.log(`[SERVER-MONGO] Creating new user for ${wallet}`);
            user = new User({ wallet, wins: 0, losses: 0, xp: 0, level: 1, name: '', avatar: null });
            await user.save();
        }
        return user.toObject(); // Return plain object
    } else {
        const user = db.get('users').find({ wallet }).value();
        if (!user) {
            console.log(`[SERVER-LOWDB] Creating new user for ${wallet}`);
            const newUser = { wallet, wins: 0, losses: 0, xp: 0, level: 1, name: '', avatar: null };
            db.get('users').push(newUser).write();
            return newUser;
        }
        return user;
    }
};

const updateStats = async (wallet, result) => {
    // result = 'win' or 'loss'
    if (dbType === 'mongo') {
        const user = await User.findOne({ wallet });
        if (user) {
            if (result === 'win') {
                user.wins += 1;
                user.xp += 20;
            } else {
                user.losses += 1;
                user.xp += 5;
            }
            // Level up logic
            const newLevel = Math.floor(user.xp / 100) + 1;
            if (newLevel > user.level) {
                user.level = newLevel;
            }
            await user.save();
            console.log(`[SERVER-MONGO] Updated stats for ${wallet}`);
        }
    } else {
        const user = db.get('users').find({ wallet });
        if (user.value()) {
            const current = user.value();
            let updates = {};
            if (result === 'win') {
                updates.wins = current.wins + 1;
                updates.xp = current.xp + 20;
            } else {
                updates.losses = current.losses + 1;
                updates.xp = current.xp + 5;
            }
            const newLevel = Math.floor(updates.xp / 100) + 1;
            if (newLevel > current.level) {
                updates.level = newLevel;
            }
            user.assign(updates).write();
            console.log(`[SERVER-LOWDB] Updated stats for ${wallet}`);
        }
    }
};

const updateUserProfile = async (wallet, name, avatar) => {
    if (dbType === 'mongo') {
        const updates = {};
        if (name !== undefined) updates.name = name;
        if (avatar !== undefined) updates.avatar = avatar;

        if (Object.keys(updates).length > 0) {
            await User.updateOne({ wallet }, updates);
            console.log(`[SERVER-MONGO] Profile updated for ${wallet}`);
        }
    } else {
        const updates = {};
        if (name !== undefined) updates.name = name;
        if (avatar !== undefined) updates.avatar = avatar;

        if (Object.keys(updates).length > 0) {
            db.get('users').find({ wallet }).assign(updates).write();
            console.log(`[SERVER-LOWDB] Profile updated for ${wallet}`);
        }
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
        if (!info || !info.wallet) continue;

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

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    // Initial broadcast for this connection
    const initialPlayers = buildOnlinePlayersList();
    socket.emit('online_players_update', initialPlayers);
    socket.emit('online_count_update', { count: initialPlayers.length, sockets: io.sockets.sockets.size });

    socket.on('get_online_players', () => {
        const players = buildOnlinePlayersList();
        socket.emit('online_players_update', players);
        socket.emit('online_count_update', { count: players.length, sockets: io.sockets.sockets.size });
    });

    socket.on('update_presence', async (data) => {
        const status = data?.status === 'single' ? 'single' : 'available';
        let existing = onlineUsersMap.get(socket.id);
        if (!existing && data?.wallet) {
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

                    // Notify Opponent
                    const otherPlayerSocketId = game.players.find(id => id !== newSocketId);
                    if (otherPlayerSocketId) {
                        io.to(otherPlayerSocketId).emit('game_update', { type: 'opponent_reconnected', payload: {} });
                        io.to(otherPlayerSocketId).emit('request_state_sync', {});
                    }

                    // Emit Rejoin Success
                    socket.emit('rejoin_success', {
                        roomId: rid,
                        color: myData.color,
                        players: game.playerData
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

            // Sync Name if different
            if (clientUserData.name && clientUserData.name !== user.name) {
                await updateUserProfile(clientUserData.wallet, clientUserData.name, null);
                user.name = clientUserData.name;
            }
        } else {
            // Guest
            user = { ...clientUserData, wins: 0, losses: 0, level: 1 };
        }

        const userData = {
            ...clientUserData,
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
                players: [opponent.socketId, socket.id],
                playerData: {
                    [opponent.socketId]: { ...opponent.userData, color: 'white' },
                    [socket.id]: { ...userData, color: 'red' }
                },
                board: null,
                turn: null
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
                players: [hostSocketId, socket.id],
                playerData: {
                    [hostSocketId]: { ...hostData, color: 'white' },
                    [socket.id]: { ...userData, color: 'red' }
                }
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

    // 2. GAME EVENTS
    socket.on('game_event', async ({ roomId, type, payload }) => {
        socket.to(roomId).emit('game_update', { type, payload });

        if (type === 'resign') {
            const game = games[roomId];
            if (game) {
                const loserSocketId = socket.id;
                const winnerSocketId = game.players.find(pid => pid !== loserSocketId);

                if (game.playerData[loserSocketId] && game.playerData[winnerSocketId]) {
                    const lWallet = game.playerData[loserSocketId].wallet;
                    const wWallet = game.playerData[winnerSocketId].wallet;

                    if (lWallet && !lWallet.startsWith('Guest')) {
                        await updateStats(lWallet, 'loss');
                        const updatedL = await getUser(lWallet);
                        io.to(loserSocketId).emit('user_profile_update', {
                            name: updatedL.name,
                            avatar: updatedL.avatar,
                            stats: { wins: updatedL.wins, losses: updatedL.losses, xp: updatedL.xp, level: updatedL.level }
                        });
                    }
                    if (wWallet && !wWallet.startsWith('Guest')) {
                        await updateStats(wWallet, 'win');
                        const updatedW = await getUser(wWallet);
                        io.to(winnerSocketId).emit('user_profile_update', {
                            name: updatedW.name,
                            avatar: updatedW.avatar,
                            stats: { wins: updatedW.wins, losses: updatedW.losses, xp: updatedW.xp, level: updatedW.level }
                        });
                    }
                }
                delete games[roomId];
                broadcastOnlinePlayers();
            }
        }
    });

    // 3. SYNC
    socket.on('sync_state', ({ roomId, state }) => {
        if (roomId && state) {
            socket.to(roomId).emit('sync_state_received', state);
        }
    });

    // 4. CHAT
    socket.on('chat_message', ({ roomId, message, sender }) => {
        socket.to(roomId).emit('chat_message', { sender, text: message });
    });

    // 5. WITHDRAW
    socket.on('request_withdraw', ({ wallet, amount }) => {
        setTimeout(() => {
            const mockSignature = "5KiW...WithdrawSig..." + Date.now();
            socket.emit('withdraw_success', { amount, signature: mockSignature });
        }, 1000);
    });

    // 6. FINISH GAME
    socket.on('finish_game', async ({ roomId, result }) => {
        const game = games[roomId];
        if (game) {
            const winnerSocketId = socket.id;
            const loserSocketId = game.players.find(pid => pid !== winnerSocketId);

            if (winnerSocketId && loserSocketId) {
                const wData = game.playerData[winnerSocketId];
                const lData = game.playerData[loserSocketId];

                if (wData && lData) {
                    if (wData.wallet && !wData.wallet.startsWith('Guest')) {
                        await updateStats(wData.wallet, 'win');
                        const updatedW = await getUser(wData.wallet);
                        io.to(winnerSocketId).emit('user_profile_update', {
                            name: updatedW.name,
                            avatar: updatedW.avatar,
                            stats: { wins: updatedW.wins, losses: updatedW.losses, xp: updatedW.xp, level: updatedW.level }
                        });
                    }
                    if (lData.wallet && !lData.wallet.startsWith('Guest')) {
                        await updateStats(lData.wallet, 'loss');
                        const updatedL = await getUser(lData.wallet);
                        io.to(loserSocketId).emit('user_profile_update', {
                            name: updatedL.name,
                            avatar: updatedL.avatar,
                            stats: { wins: updatedL.wins, losses: updatedL.losses, xp: updatedL.xp, level: updatedL.level }
                        });
                    }
                }
            }
            delete games[roomId];
            broadcastOnlinePlayers();
        }
    });

    // 7. REGISTER / SYNC PROFILE
    socket.on('register_user', async (data) => {
        try {
            const wallet = (typeof data === 'string') ? data : data.wallet;
            const name = (typeof data === 'object' && 'name' in data) ? data.name : undefined;
            const avatar = (typeof data === 'object' && 'avatar' in data) ? data.avatar : undefined;

            if (wallet && !wallet.startsWith('Guest')) {
                // Immediately mark user online before DB roundtrip so presence never lags or drops
                socket.wallet = wallet;
                onlineWallets.set(wallet, socket.id);
                const prevPresence = onlineUsersMap.get(socket.id);
                onlineUsersMap.set(socket.id, {
                    socketId: socket.id,
                    wallet,
                    name: name || prevPresence?.name || formatShortWallet(wallet),
                    avatar: avatar || prevPresence?.avatar || null,
                    level: prevPresence?.level || 1,
                    wins: prevPresence?.wins || 0,
                    losses: prevPresence?.losses || 0,
                    status: prevPresence?.status || 'available'
                });
                broadcastOnlinePlayers();

                const user = await getUser(wallet);

                // Update Profile if fields are provided AND NOT EMPTY
                // This prevents names from being wiped by stale client cache
                if ((name !== undefined && name !== '') || (avatar !== undefined && avatar !== null)) {
                    await updateUserProfile(wallet, name, avatar);
                    if (name) user.name = name;
                    if (avatar) user.avatar = avatar;
                }

                // AGGRESSIVE: Clear any existing lobbies for this wallet (e.g. from a past stale connection)
                clearLobby(socket.id, wallet);

                const latestPresence = onlineUsersMap.get(socket.id);
                onlineUsersMap.set(socket.id, {
                    socketId: socket.id,
                    wallet,
                    name: user.name || name || formatShortWallet(wallet),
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
                    stats: {
                        wins: user.wins || 0,
                        losses: user.losses || 0,
                        xp: user.xp || 0,
                        level: user.level || 1
                    }
                });
                broadcastOnlinePlayers();
                console.log(`[SERVER] Registered: ${wallet} (${socket.id}). OnlineWallets: ${onlineWallets.size}`);
            } else if (wallet && wallet.startsWith('Guest')) {
                socket.wallet = wallet;
                onlineWallets.set(wallet, socket.id);
                const prevPresence = onlineUsersMap.get(socket.id);
                onlineUsersMap.set(socket.id, {
                    socketId: socket.id,
                    wallet,
                    name: name || wallet,
                    avatar: null,
                    level: 1,
                    wins: 0,
                    losses: 0,
                    status: prevPresence?.status || 'available'
                });
                broadcastOnlinePlayers();
            }
        } catch (err) {
            console.error(`[SERVER] Registration error for socket ${socket.id}:`, err);
        }
    });

    // 7.5 INVITE LOGIC
    socket.on('invite_player', async ({ targetWallet, stake }) => {
        if (!socket.wallet) {
            console.error(`[INVITE] Blocked: Socket ${socket.id} tried to invite without a registered wallet.`);
            socket.emit('invite_result', { response: 'error', message: 'You must be logged in to challenge.' });
            return;
        }
        if (targetWallet === socket.wallet) {
            socket.emit('invite_result', { response: 'error', message: 'Cannot challenge yourself.' });
            return;
        }

        const targetSocketId = onlineWallets.get(targetWallet);
        if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
            const targetPresence = onlineUsersMap.get(targetSocketId);
            const targetMulti = getActiveMultiMatchInfo(targetSocketId, targetWallet);
            if (targetMulti.inMulti || targetPresence?.status === 'single') {
                socket.emit('invite_result', { response: 'busy', message: 'Player is currently busy in a match.' });
                return;
            }

            const isGuestSender = socket.wallet.startsWith('Guest');
            const requesterProfile = isGuestSender
                ? { name: onlineUsersMap.get(socket.id)?.name || socket.wallet, avatar: null, level: 1, wins: 0, losses: 0, xp: 0 }
                : await getUser(socket.wallet).catch(() => ({}));
            console.log(`[INVITE] ${socket.wallet} -> ${targetWallet} (${targetSocketId})`);

            socket.to(targetSocketId).emit('receive_invite', {
                fromWallet: socket.wallet,
                fromName: requesterProfile.name || formatShortWallet(socket.wallet),
                avatar: requesterProfile.avatar || null,
                level: requesterProfile.level || 1,
                stats: {
                    wins: requesterProfile.wins || 0,
                    losses: requesterProfile.losses || 0,
                    xp: requesterProfile.xp || 0
                },
                stake: stake || 0
            });
        } else {
            console.log(`[INVITE] Failed: Target ${targetWallet} not found in onlineWallets.`);
            socket.emit('invite_result', { response: 'error', message: 'Player is currently offline.' });
        }
        // Also clear any lobby the requester might have open while they invite someone
        clearLobby(socket.id, socket.wallet);
    });

    socket.on('cancel_invite', ({ targetWallet }) => {
        if (!socket.wallet || !targetWallet) return;
        const targetSocketId = onlineWallets.get(targetWallet);
        if (targetSocketId) {
            socket.to(targetSocketId).emit('invite_cancelled', { fromWallet: socket.wallet });
        }
    });

    socket.on('invite_response', async ({ fromWallet, response, myUserData, fromUserData }) => {
        if (!socket.wallet) return; // Guard against unregistered sockets
        const requesterSocketId = onlineWallets.get(fromWallet);
        const requesterSocket = io.sockets.sockets.get(requesterSocketId);

        if (requesterSocket && response === 'accept') {
            console.log(`[INVITE-ACCEPTED] ${socket.wallet} accepted invite from ${fromWallet}. Starting game...`);

            // Fetch absolute latest data from DB (or Guest presence)
            const profileA = fromWallet.startsWith('Guest')
                ? { name: onlineUsersMap.get(requesterSocketId)?.name || fromWallet, avatar: null, level: 1, wins: 0, losses: 0, xp: 0 }
                : await getUser(fromWallet);
            const profileB = socket.wallet.startsWith('Guest')
                ? { name: onlineUsersMap.get(socket.id)?.name || socket.wallet, avatar: null, level: 1, wins: 0, losses: 0, xp: 0 }
                : await getUser(socket.wallet);

            const gameRoomId = `invite_${fromWallet}_${socket.id}_${Date.now()}`;
            socket.join(gameRoomId);
            requesterSocket.join(gameRoomId);

            games[gameRoomId] = {
                id: gameRoomId,
                players: [requesterSocketId, socket.id],
                playerData: {
                    [requesterSocketId]: {
                        wallet: fromWallet,
                        name: profileA.name || formatShortWallet(fromWallet),
                        avatar: profileA.avatar || null,
                        level: profileA.level || 1,
                        stats: { wins: profileA.wins || 0, losses: profileA.losses || 0, xp: profileA.xp || 0 },
                        color: 'white'
                    },
                    [socket.id]: {
                        wallet: socket.wallet,
                        name: profileB.name || formatShortWallet(socket.wallet),
                        avatar: profileB.avatar || null,
                        level: profileB.level || 1,
                        stats: { wins: profileB.wins || 0, losses: profileB.losses || 0, xp: profileB.xp || 0 },
                        color: 'red'
                    }
                }
            };

            // Cleanup lobbies for both
            clearLobby(requesterSocketId, fromWallet);
            clearLobby(socket.id, socket.wallet);

            io.to(requesterSocketId).emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'white'
            });
            socket.emit('match_found', {
                roomId: gameRoomId,
                players: games[gameRoomId].playerData,
                yourColor: 'red'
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

    // 8. SINGLE PLAYER STATS
    socket.on('update_single_player_stats', async ({ wallet, result }) => {
        if (wallet && !wallet.startsWith('Guest')) {
            await updateStats(wallet, result);
            const user = await getUser(wallet);
            socket.emit('user_profile_update', {
                name: user.name,
                avatar: user.avatar,
                stats: { wins: user.wins, losses: user.losses, xp: user.xp, level: user.level }
            });
        }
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
                                    if (wData && wData.wallet && !wData.wallet.startsWith('Guest')) {
                                        await updateStats(wData.wallet, 'win');
                                    }
                                }
                                // Update Loser (The one who disconnected)
                                if (wallet && !wallet.startsWith('Guest')) {
                                    await updateStats(wallet, 'loss');
                                    // (Emit not possible here usually as socket is gone, but syncs on next join)
                                }

                                io.to(roomId).emit('game_update', { type: 'opponent_disconnected', payload: {} });
                                delete games[roomId];
                                broadcastOnlinePlayers();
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

    // Periodically broadcast online count & players to keep everyone in sync
    setInterval(() => {
        broadcastOnlinePlayers();
    }, 10000); // Every 10 seconds
});
