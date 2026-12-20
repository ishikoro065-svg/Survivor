const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());

app.get('/', (req, res) => {
  res.send('CYBER SURVIVOR Socket.io Server is running.');
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const rooms = {};

function getOrCreateRoom(roomCode) {
  if (!rooms[roomCode]) {
    rooms[roomCode] = {
      state: 'waiting',
      mode: 'solo_vs',
      lobby: {},
      players: {},
      teams: {},
      map: null,
      nodes: {},
      drops: {},
      matchStartTime: 0
    };
  }
  return rooms[roomCode];
}

io.on('connection', (socket) => {
  socket.currentRoom = null;
  socket.playerId = null;

  // --- 1. ロビー入室確認 ---
  socket.on('joinLobby', ({ roomCode, playerId, name, team }) => {
    const room = getOrCreateRoom(roomCode);
    const playerCount = Object.keys(room.players).length;
    const lobbyCount = Object.keys(room.lobby).length;

    if (room.state === 'playing' && playerCount > 0) {
      socket.emit('joinLobbyResult', { status: 'playing' });
      return;
    }

    const isFreshRoom = (playerCount === 0 && lobbyCount === 0) || room.state !== 'waiting';
    if (isFreshRoom) {
      room.state = 'waiting';
      room.mode = 'solo_vs';
      room.players = {};
      room.teams = {};
      room.nodes = {};
      room.drops = {};
      room.map = null;
    }

    socket.join(roomCode);
    socket.currentRoom = roomCode;
    socket.playerId = playerId;

    room.lobby[playerId] = {
      name: name || 'ANONYMOUS',
      team: team || 'AUTO',
      socketId: socket.id,
      lastActive: Date.now() // ★追加
    };

    socket.emit('joinLobbyResult', {
      status: 'joined',
      mode: room.mode,
      lobby: room.lobby,
      isFreshRoom: isFreshRoom
    });

    io.to(roomCode).emit('lobbyUpdate', room.lobby);
  });

  // --- 2. ロビーでのチーム変更 ---
  socket.on('updateLobbyTeam', ({ roomCode, playerId, team }) => {
    const room = rooms[roomCode];
    if (!room || !room.lobby[playerId]) return;
    room.lobby[playerId].team = team;
    io.to(roomCode).emit('lobbyUpdate', room.lobby);
  });

  // --- 3. モード切替 ---
  socket.on('toggleGameMode', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || room.state !== 'waiting') return;
    room.mode = (room.mode === 'solo_vs') ? 'team_vs' : 'solo_vs';
    io.to(roomCode).emit('modeUpdate', room.mode);
  });

  // --- 4. ロビー退出 ---
  socket.on('leaveLobby', ({ roomCode, playerId }) => {
    const room = rooms[roomCode];
    if (room && room.lobby[playerId]) {
      delete room.lobby[playerId];
      io.to(roomCode).emit('lobbyUpdate', room.lobby);
      if (Object.keys(room.lobby).length === 0 && Object.keys(room.players).length === 0) {
        delete rooms[roomCode];
      }
    }
    socket.leave(roomCode);
    socket.currentRoom = null;
  });

  // --- 5. マッチ開始 ---
  socket.on('startMatch', ({ roomCode, map }) => {
    const room = rooms[roomCode];
    if (!room || room.state === 'playing') return;

    room.state = 'playing';
    room.map = map;
    room.nodes = {};
    room.drops = {};
    room.players = {};
    room.teams = {};
    room.matchStartTime = Date.now();

    if (room.mode === 'team_vs') {
      const pIds = Object.keys(room.lobby);
      let redCount = 0;
      let blueCount = 0;
      const autoPlayers = [];

      pIds.forEach(id => {
        const pref = room.lobby[id].team || 'AUTO';
        if (pref === 'RED') { room.teams[id] = 'RED'; redCount++; }
        else if (pref === 'BLUE') { room.teams[id] = 'BLUE'; blueCount++; }
        else autoPlayers.push(id);
      });

      autoPlayers.sort(() => Math.random() - 0.5);
      autoPlayers.forEach(id => {
        if (redCount <= blueCount) { room.teams[id] = 'RED'; redCount++; }
        else { room.teams[id] = 'BLUE'; blueCount++; }
      });
    }

    const startPayload = {
      mode: room.mode,
      map: room.map,
      teams: room.teams,
      matchStartTime: room.matchStartTime
    };

    room.lobby = {};
    io.to(roomCode).emit('matchStarted', startPayload);
  });

  // --- 6. ゲーム参加登録 ---
  socket.on('enterGame', ({ roomCode, playerId, data }) => {
    const room = rooms[roomCode];
    if (!room) return;
    socket.join(roomCode);
    socket.currentRoom = roomCode;
    socket.playerId = playerId;

    room.players[playerId] = { ...data, socketId: socket.id };
    room.players[playerId] = { ...data, socketId: socket.id, lastActive: Date.now() };
    socket.emit('allPlayersInit', room.players);
    socket.to(roomCode).emit('playerUpdated', { id: playerId, data: room.players[playerId] });
  });

  // --- 7. 途中観戦参加 ---
  socket.on('joinSpectator', ({ roomCode, playerId }) => {
    const room = rooms[roomCode];
    if (!room || room.state !== 'playing') {
      socket.emit('spectatorJoinFailed');
      return;
    }
    socket.join(roomCode);
    socket.currentRoom = roomCode;
    socket.playerId = playerId;

    socket.emit('spectatorData', {
      mode: room.mode,
      map: room.map,
      teams: room.teams,
      players: room.players,
      nodes: room.nodes,
      drops: room.drops,
      matchStartTime: room.matchStartTime
    });
  });

  // --- 8. プレイヤー座標・行動同期 (マージ＋volatileで超低遅延化) ---
  socket.on('playerUpdate', ({ roomCode, playerId, data }) => {
    const room = rooms[roomCode];
    if (!room || !room.players[playerId]) return;
    Object.assign(room.players[playerId], data);
    room.players[playerId].socketId = socket.id;
    room.players[playerId].lastActive = Date.now(); // ★追加
    socket.volatile.to(roomCode).emit('playerUpdated', { id: playerId, data });
  });

  // --- 9. 弾発射・グレネード・クリティカルのリレー ---
  socket.on('playerShoot', ({ roomCode, bullets }) => {
    socket.to(roomCode).emit('otherPlayerShoot', { bullets });
  });

  socket.on('playerThrowGrenade', (payload) => {
    socket.to(payload.roomCode).emit('otherThrowGrenade', payload);
  });

  socket.on('playerCrit', ({ roomCode, x, y }) => {
    socket.to(roomCode).emit('otherPlayerCrit', { x, y });
  });

  // --- 10. 死亡・ゲーム離脱 ---
  socket.on('leaveGame', ({ roomCode, playerId }) => {
    handlePlayerLeaveGame(socket, roomCode, playerId);
  });

  // --- 11. ダメージ送信 ---
  socket.on('dealDamage', ({ roomCode, targetId, dmg }) => {
    const room = rooms[roomCode];
    if (!room || !room.players[targetId]) return;
    const targetSocketId = room.players[targetId].socketId;
    if (targetSocketId) {
      io.to(targetSocketId).emit('takeDamage', { dmg });
    }
  });

  // --- 12. 共有ノード生成＆ダメージ ---
  socket.on('spawnNode', ({ roomCode, nid, node }) => {
    const room = rooms[roomCode];
    if (!room) return;
    room.nodes[nid] = node;
    io.to(roomCode).emit('nodesUpdate', room.nodes);
  });

  socket.on('damageNode', ({ roomCode, nid, dmg }) => {
    const room = rooms[roomCode];
    if (!room || !room.nodes[nid]) return;
    const node = room.nodes[nid];
    node.hp -= dmg;
    if (node.hp <= 0) {
      const destroyedPos = { x: node.x, y: node.y };
      delete room.nodes[nid];
      socket.emit('nodeDestroyed', destroyedPos);
    }
    io.to(roomCode).emit('nodesUpdate', room.nodes);
  });

  // --- 13. 共有ドロップ生成＆取得 ---
  socket.on('spawnDrop', ({ roomCode, did, drop }) => {
    const room = rooms[roomCode];
    if (!room) return;
    room.drops[did] = drop;
    io.to(roomCode).emit('dropsUpdate', room.drops);
  });

  socket.on('pickupDrop', ({ roomCode, did }) => {
    const room = rooms[roomCode];
    if (!room || !room.drops[did]) return;
    const drop = room.drops[did];
    delete room.drops[did];
    socket.emit('dropPickedUp', drop);
    io.to(roomCode).emit('dropsUpdate', room.drops);
  });

  // --- 14. 管理者機能 ---
  socket.on('adminGetRooms', () => {
    const summary = {};
    for (const code in rooms) {
      const r = rooms[code];
      const pCount = Object.keys(r.players).length;
      const lCount = Object.keys(r.lobby).length;
      let alive = 0;
      for (const pid in r.players) {
        if (r.players[pid].hp > 0) alive++;
      }
      if (pCount > 0 || lCount > 0) {
        summary[code] = { state: r.state, aliveCount: alive, totalPlayers: pCount, lobbyCount: lCount };
      }
    }
    socket.emit('adminRoomsList', summary);
  });

  socket.on('adminResetRoom', ({ roomCode }) => {
    if (rooms[roomCode]) {
      io.to(roomCode).emit('forceResetByAdmin');
      delete rooms[roomCode];
      socket.emit('adminResetResult', { success: true, roomCode });
    } else {
      socket.emit('adminResetResult', { success: false, roomCode });
    }
  });

  // --- 15. 切断時のクリーンアップ ---
  socket.on('disconnect', () => {
    const roomCode = socket.currentRoom;
    const playerId = socket.playerId;
    if (!roomCode || !rooms[roomCode]) return;

    const room = rooms[roomCode];
    if (playerId && room.lobby[playerId]) {
      delete room.lobby[playerId];
      io.to(roomCode).emit('lobbyUpdate', room.lobby);
    }
    if (playerId && room.players[playerId]) {
      handlePlayerLeaveGame(socket, roomCode, playerId);
    }
    const roomSockets = io.sockets.adapter.rooms.get(roomCode);
    if (!roomSockets || roomSockets.size === 0) {
      delete rooms[roomCode];
    }
  });
});

function handlePlayerLeaveGame(socket, roomCode, playerId) {
  const room = rooms[roomCode];
  if (!room) return;
  if (room.players[playerId]) {
    delete room.players[playerId];
    io.to(roomCode).emit('playerRemoved', playerId);
  }
  if (Object.keys(room.players).length === 0) {
    room.state = 'waiting';
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
