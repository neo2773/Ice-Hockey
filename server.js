/**
 * Ice Hockey Pro — Lightweight Real-Time Multiplayer Server
 * Designed for Render's FREE tier (512MB RAM, single instance, cold starts).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

// ============================================================
// CONFIGURATION
// ============================================================
const PORT = parseInt(process.env.PORT, 10) || 3000;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const MAX_ROOMS = 200;
const RECONNECT_GRACE_MS = 25_000;
const ROOM_IDLE_TTL_MS = 5 * 60 * 1000;
const MAX_EVENTS_PER_SEC = 55;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const ALLOWED_FX_KINDS = new Set([
  'sfx', 'banner', 'shake', 'steal_fx', 'power_fx', 'goal', 'resume', 'end'
]);

// ============================================================
// EXPRESS + HTTP + SOCKET.IO SETUP
// ============================================================
const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    rooms: rooms.size,
    players: io ? io.engine.clientsCount : 0
  });
});

function resolveEntryHtml() {
  const candidates = [
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'ice_hockey_pro.html'),
    path.join(__dirname, 'public', 'index.html'),
    path.join(__dirname, 'public', 'ice_hockey_pro.html')
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

app.get('/', (_req, res) => {
  const entry = resolveEntryHtml();
  if (entry) {
    res.sendFile(entry);
  } else {
    res.status(200).send(
      'Ice Hockey Pro Multiplayer Server is running. Place index.html or ice_hockey_pro.html in the project root.'
    );
  }
});

const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { maxAge: '1h' }));
}

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST']
  },
  pingInterval: 10000,
  pingTimeout: 15000,
  maxHttpBufferSize: 16 * 1024,
  transports: ['websocket', 'polling']
});

// ============================================================
// ROOM & PLAYER STATE
// ============================================================
const rooms = new Map();

function generateRoomCode(len = 5) {
  for (let attempt = 0; attempt < 25; attempt++) {
    let code = '';
    for (let i = 0; i < len; i++) {
      code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return null;
}

function sanitizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function sanitizePlayerId(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36);
  return cleaned.length >= 6 ? cleaned : '';
}

function clamp(val, min, max, fallback = 0) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function allowRate(socket) {
  const now = Date.now();
  if (!socket.data.rateWindowStart || now - socket.data.rateWindowStart >= 1000) {
    socket.data.rateWindowStart = now;
    socket.data.rateCount = 1;
    return true;
  }
  socket.data.rateCount = (socket.data.rateCount || 0) + 1;
  return socket.data.rateCount <= MAX_EVENTS_PER_SEC;
}

function validateGuestInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    dx: Math.round(clamp(raw.dx, -1, 1, 0) * 100) / 100,
    dy: Math.round(clamp(raw.dy, -1, 1, 0) * 100) / 100,
    aimX: Math.round(clamp(raw.aimX, 0, 1200, 600)),
    aimY: Math.round(clamp(raw.aimY, 0, 680, 340)),
    charging: Boolean(raw.charging),
    charge: Math.round(clamp(raw.charge, 0, 1, 0) * 100) / 100,
    shotCharge: typeof raw.shotCharge === 'number'
      ? Math.round(clamp(raw.shotCharge, 0, 1, 0.35) * 100) / 100
      : undefined,
    seqShot: Math.max(0, Math.floor(clamp(raw.seqShot, 0, 1e9, 0))),
    seqPass: Math.max(0, Math.floor(clamp(raw.seqPass, 0, 1e9, 0))),
    seqSteal: Math.max(0, Math.floor(clamp(raw.seqSteal, 0, 1e9, 0)))
  };
}

function validateHostState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.players) || raw.players.length > 14 || !raw.puck || typeof raw.puck !== 'object') {
    return null;
  }
  const cleanPlayers = raw.players.map((p) => ({
    team: p && p.team === 'away' ? 'away' : 'home',
    role: p && ['G', 'F', 'W', 'D'].includes(p.role) ? p.role : 'F',
    num: Math.floor(clamp(p && p.num, 1, 99, 17)),
    x: Math.round(clamp(p && p.x, 0, 1200, 600) * 10) / 10,
    y: Math.round(clamp(p && p.y, 0, 680, 340) * 10) / 10,
    facing: p && p.facing === -1 ? -1 : 1,
    stride: Math.round(clamp(p && p.stride, -1e6, 1e6, 0) * 100) / 100,
    swingTimer: Math.round(clamp(p && p.swingTimer, 0, 2, 0) * 100) / 100,
    swingPower: Boolean(p && p.swingPower),
    pokeTimer: Math.round(clamp(p && p.pokeTimer, 0, 2, 0) * 100) / 100,
    stunTimer: Math.round(clamp(p && p.stunTimer, 0, 5, 0) * 100) / 100
  }));

  const rawTrail = Array.isArray(raw.puck.trail) ? raw.puck.trail.slice(0, 10) : [];
  const cleanTrail = rawTrail.map((t) => ({
    x: Math.round(clamp(t && t.x, 0, 1200, 600) * 10) / 10,
    y: Math.round(clamp(t && t.y, 0, 680, 340) * 10) / 10,
    fire: Boolean(t && t.fire)
  }));

  return {
    t: Date.now(),
    half: raw.half === 2 ? 2 : 1,
    timeLeft: Math.round(clamp(raw.timeLeft, 0, 600, 90) * 10) / 10,
    scoreHome: Math.floor(clamp(raw.scoreHome, 0, 99, 0)),
    scoreAway: Math.floor(clamp(raw.scoreAway, 0, 99, 0)),
    goalFreeze: Boolean(raw.goalFreeze),
    replayActive: Boolean(raw.replayActive),
    chargingHome: Boolean(raw.chargingHome),
    chargeHome: Math.round(clamp(raw.chargeHome, 0, 1, 0) * 100) / 100,
    chargingAway: Boolean(raw.chargingAway),
    chargeAway: Math.round(clamp(raw.chargeAway, 0, 1, 0) * 100) / 100,
    players: cleanPlayers,
    puck: {
      x: Math.round(clamp(raw.puck.x, -40, 1240, 600) * 10) / 10,
      y: Math.round(clamp(raw.puck.y, 0, 680, 340) * 10) / 10,
      r: clamp(raw.puck.r, 5, 16, 9),
      ownerTeam: raw.puck.ownerTeam === 'home' || raw.puck.ownerTeam === 'away' ? raw.puck.ownerTeam : null,
      ownerRole: ['G', 'F', 'W', 'D'].includes(raw.puck.ownerRole) ? raw.puck.ownerRole : null,
      isPowerShot: Boolean(raw.puck.isPowerShot),
      trail: cleanTrail
    }
  };
}

function clearSeatTimer(seat) {
  if (seat && seat.disconnectTimer) {
    clearTimeout(seat.disconnectTimer);
    seat.disconnectTimer = null;
  }
}

function destroyRoom(code, notifyReason) {
  const room = rooms.get(code);
  if (!room) return;
  clearSeatTimer(room.host);
  clearSeatTimer(room.guest);
  if (notifyReason) {
    io.to(code).emit('room_closed', { reason: notifyReason });
  }
  rooms.delete(code);
}

function getPeerSeat(room, role) {
  return role === 'host' ? room.guest : room.host;
}

function detachSocketFromCurrentRoom(socket, intentional = false) {
  const code = socket.data.roomCode;
  const role = socket.data.role;
  if (!code || !role) return;

  const room = rooms.get(code);
  socket.leave(code);
  socket.data.roomCode = null;
  socket.data.role = null;

  if (!room) return;
  const seat = room[role];
  if (!seat || seat.socketId !== socket.id) return;

  clearSeatTimer(seat);
  const peer = getPeerSeat(room, role);

  if (intentional) {
    if (role === 'host') {
      destroyRoom(code, 'המארח סגר את החדר.');
    } else {
      room.guest = null;
      if (room.started) {
        room.started = false;
        if (peer && peer.connected) {
          io.to(peer.socketId).emit('opponent_left', { reason: 'האורח יצא מהמשחק.' });
        }
      }
    }
    return;
  }

  seat.connected = false;
  seat.socketId = null;

  if (peer && peer.connected) {
    io.to(peer.socketId).emit('opponent_reconnecting', {
      graceSec: Math.round(RECONNECT_GRACE_MS / 1000)
    });
  }

  seat.disconnectTimer = setTimeout(() => {
    const currentRoom = rooms.get(code);
    if (!currentRoom) return;
    const currentSeat = currentRoom[role];
    if (currentSeat && currentSeat.connected) return;

    if (role === 'host') {
      destroyRoom(code, 'המארח התנתק ולא חזר בזמן.');
    } else {
      currentRoom.guest = null;
      currentRoom.started = false;
      if (currentRoom.host && currentRoom.host.connected) {
        io.to(currentRoom.host.socketId).emit('opponent_left', {
          reason: 'האורח התנתק מהחדר.'
        });
      }
      if (!currentRoom.host || !currentRoom.host.connected) {
        destroyRoom(code);
      }
    }
  }, RECONNECT_GRACE_MS);
}

// ============================================================
// SOCKET.IO EVENT HANDLERS
// ============================================================
io.on('connection', (socket) => {
  const authPid = sanitizePlayerId(socket.handshake.auth && socket.handshake.auth.playerId);
  socket.data.playerId = authPid || ('p_' + socket.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 14));
  socket.data.roomCode = null;
  socket.data.role = null;

  socket.emit('session_ready', { playerId: socket.data.playerId });

  socket.on('ping_check', (clientTs, cb) => {
    if (typeof cb === 'function') cb(clientTs);
  });

  socket.on('create_room', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    detachSocketFromCurrentRoom(socket, true);

    if (rooms.size >= MAX_ROOMS) {
      return reply({ ok: false, error: 'server_full', message: 'השרת עמוס כרגע, נסה שוב בעוד דקה.' });
    }

    const code = generateRoomCode(5);
    if (!code) {
      return reply({ ok: false, error: 'code_gen_failed', message: 'לא ניתן ליצור קוד חדר כרגע.' });
    }

    const halfDuration = Math.floor(clamp(payload && payload.halfDuration, 30, 300, 90));
    const room = {
      code,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      started: false,
      halfDuration,
      host: {
        playerId: socket.data.playerId,
        socketId: socket.id,
        connected: true,
        disconnectTimer: null
      },
      guest: null
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = 'host';

    reply({ ok: true, code, role: 'host', playerId: socket.data.playerId });
  });

  socket.on('join_room', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const code = sanitizeRoomCode(payload && payload.code);
    if (code.length < 4) {
      return reply({ ok: false, error: 'invalid_code', message: 'נא להזין קוד חדר תקין (5 תווים).' });
    }

    const room = rooms.get(code);
    if (!room) {
      return reply({
        ok: false,
        error: 'room_not_found',
        message: `החדר ${code} לא נמצא או שנסגר. ודא שהקוד מדויק ושהמארח מחובר.`
      });
    }

    const pid = socket.data.playerId;

    if (room.host && room.host.playerId === pid && room.host.connected && room.host.socketId === socket.id) {
      return reply({
        ok: false,
        error: 'same_tab',
        message: 'אי אפשר להצטרף לחדר מאותה לשונית! פתח לשונית/מכשיר אחר.'
      });
    }

    if (room.host && room.host.playerId === pid) {
      detachSocketFromCurrentRoom(socket, true);
      clearSeatTimer(room.host);
      room.host.socketId = socket.id;
      room.host.connected = true;
      room.lastActivity = Date.now();
      socket.join(code);
      socket.data.roomCode = code;
      socket.data.role = 'host';
      if (room.guest && room.guest.connected) {
        io.to(room.guest.socketId).emit('opponent_reconnected');
      }
      return reply({ ok: true, code, role: 'host', recovered: true, started: room.started });
    }

    if (room.guest && room.guest.playerId === pid) {
      detachSocketFromCurrentRoom(socket, true);
      clearSeatTimer(room.guest);
      room.guest.socketId = socket.id;
      room.guest.connected = true;
      room.lastActivity = Date.now();
      socket.join(code);
      socket.data.roomCode = code;
      socket.data.role = 'guest';
      if (room.host && room.host.connected) {
        io.to(room.host.socketId).emit('opponent_reconnected');
      }
      return reply({ ok: true, code, role: 'guest', recovered: true, started: room.started, halfDuration: room.halfDuration });
    }

    if (room.guest && (room.guest.connected || room.guest.disconnectTimer)) {
      return reply({ ok: false, error: 'room_full', message: 'החדר הזה כבר מלא (2 שחקנים מחוברים).' });
    }

    if (!room.host || !room.host.connected) {
      return reply({ ok: false, error: 'host_offline', message: 'המארח התנתק לרגע — נסה שוב בעוד כמה שניות.' });
    }

    detachSocketFromCurrentRoom(socket, true);
    room.guest = {
      playerId: pid,
      socketId: socket.id,
      connected: true,
      disconnectTimer: null
    };
    room.started = true;
    room.lastActivity = Date.now();

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = 'guest';

    reply({ ok: true, code, role: 'guest', halfDuration: room.halfDuration });

    io.to(room.host.socketId).emit('match_ready', {
      code,
      guestId: pid,
      halfDuration: room.halfDuration
    });
  });

  socket.on('rejoin_room', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const code = sanitizeRoomCode(payload && payload.code);
    const room = rooms.get(code);
    if (!room) {
      return reply({ ok: false, error: 'room_not_found' });
    }
    const pid = socket.data.playerId;
    let role = null;
    if (room.host && room.host.playerId === pid) role = 'host';
    else if (room.guest && room.guest.playerId === pid) role = 'guest';
    if (!role) return reply({ ok: false, error: 'seat_lost' });

    const seat = room[role];
    clearSeatTimer(seat);
    seat.socketId = socket.id;
    seat.connected = true;
    room.lastActivity = Date.now();
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = role;

    const peer = getPeerSeat(room, role);
    if (peer && peer.connected) {
      io.to(peer.socketId).emit('opponent_reconnected');
    }
    reply({ ok: true, code, role, started: room.started, halfDuration: room.halfDuration });
  });

  socket.on('match_init', (payload) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || socket.data.role !== 'host' || !room.guest || !room.guest.connected) return;
    room.started = true;
    room.lastActivity = Date.now();
    const initData = {
      halfDuration: Math.floor(clamp(payload && payload.halfDuration, 30, 300, room.halfDuration)),
      half: payload && payload.half === 2 ? 2 : 1,
      timeLeft: clamp(payload && payload.timeLeft, 0, 600, room.halfDuration),
      scoreHome: Math.floor(clamp(payload && payload.scoreHome, 0, 99, 0)),
      scoreAway: Math.floor(clamp(payload && payload.scoreAway, 0, 99, 0))
    };
    io.to(room.guest.socketId).emit('match_init', initData);
  });

  socket.on('host_state', (rawState) => {
    if (!allowRate(socket)) return;
    const room = rooms.get(socket.data.roomCode);
    if (!room || socket.data.role !== 'host' || !room.guest || !room.guest.connected) return;
    const valid = validateHostState(rawState);
    if (!valid) return;
    room.lastActivity = Date.now();
    io.to(room.guest.socketId).volatile.emit('host_state', valid);
  });

  socket.on('host_fx', (fx) => {
    if (!allowRate(socket)) return;
    const room = rooms.get(socket.data.roomCode);
    if (!room || socket.data.role !== 'host' || !room.guest || !room.guest.connected) return;
    if (!fx || typeof fx !== 'object' || !ALLOWED_FX_KINDS.has(fx.kind)) return;
    room.lastActivity = Date.now();
    io.to(room.guest.socketId).emit('host_fx', fx);
  });

  socket.on('guest_input', (rawInput) => {
    if (!allowRate(socket)) return;
    const room = rooms.get(socket.data.roomCode);
    if (!room || socket.data.role !== 'guest' || !room.host || !room.host.connected) return;
    const valid = validateGuestInput(rawInput);
    if (!valid) return;
    room.lastActivity = Date.now();
    if (typeof valid.shotCharge === 'number') {
      io.to(room.host.socketId).emit('guest_input', valid);
    } else {
      io.to(room.host.socketId).volatile.emit('guest_input', valid);
    }
  });

  socket.on('rematch_request', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.host || !room.host.connected) return;
    io.to(room.host.socketId).emit('rematch_request');
  });

  socket.on('skip_replay', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.host || !room.host.connected) return;
    io.to(room.host.socketId).emit('skip_replay');
  });

  socket.on('leave_room', () => {
    detachSocketFromCurrentRoom(socket, true);
  });

  socket.on('disconnect', () => {
    detachSocketFromCurrentRoom(socket, false);
  });
});

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const nobodyConnected =
      (!room.host || !room.host.connected) &&
      (!room.guest || !room.guest.connected);
    if (now - room.lastActivity > ROOM_IDLE_TTL_MS || (nobodyConnected && now - room.lastActivity > RECONNECT_GRACE_MS + 5000)) {
      destroyRoom(code);
    }
  }
}, 30_000);
cleanupTimer.unref();

function shutdown(signal) {
  console.log(`[IceHockey] Received ${signal}, shutting down gracefully...`);
  io.emit('server_restarting', {
    message: 'השרת מבצע אתחול קצר. מתחבר מחדש אוטומטית...'
  });
  setTimeout(() => {
    io.close(() => {
      server.close(() => process.exit(0));
    });
  }, 400);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[IceHockey] Multiplayer server listening on port ${PORT}`);
});
