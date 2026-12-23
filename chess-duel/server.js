import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { Chess } from 'chess.js';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: true, bodyLimit: 16 * 1024 });
const rooms = new Map();
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeRoomId() {
  let id;
  do {
    const bytes = randomBytes(6);
    id = [...bytes].map((b) => ROOM_CHARS[b % ROOM_CHARS.length]).join('');
  } while (rooms.has(id));
  return id;
}

function cleanName(value) {
  if (typeof value !== 'string') return 'Игрок';
  const name = value.trim().replace(/[<>\u0000-\u001f]/g, '').slice(0, 20);
  return name || 'Игрок';
}

function createRoom() {
  return {
    id: makeRoomId(),
    game: new Chess(),
    seats: { w: null, b: null },
    sockets: new Set(),
    drawOffer: null,
    rematchOffer: null,
    result: null,
    createdAt: Date.now(),
    lastActivity: Date.now()
  };
}

function gameStatus(room) {
  const game = room.game;
  if (room.result) return room.result;
  if (game.isCheckmate()) {
    return { type: 'checkmate', winner: game.turn() === 'w' ? 'b' : 'w', text: `Мат! Победили ${game.turn() === 'w' ? 'чёрные' : 'белые'}.` };
  }
  if (game.isStalemate()) return { type: 'draw', text: 'Пат. Ничья.' };
  if (game.isThreefoldRepetition()) return { type: 'draw', text: 'Ничья: троекратное повторение позиции.' };
  if (game.isInsufficientMaterial()) return { type: 'draw', text: 'Ничья: недостаточно материала.' };
  if (game.isDraw()) return { type: 'draw', text: 'Ничья по правилу 50/75 ходов.' };
  return { type: 'playing', text: `${game.turn() === 'w' ? 'Ход белых' : 'Ход чёрных'}${game.isCheck() ? ' · Шах!' : ''}` };
}

function stateFor(room) {
  const status = gameStatus(room);
  return {
    type: 'state',
    roomId: room.id,
    fen: room.game.fen(),
    turn: room.game.turn(),
    history: room.game.history(),
    lastMove: (() => { const moves = room.game.history({ verbose: true }); const last = moves[moves.length - 1]; return last ? { from: last.from, to: last.to } : null; })(),
    status,
    players: {
      w: room.seats.w ? { name: room.seats.w.name, online: room.seats.w.online } : null,
      b: room.seats.b ? { name: room.seats.b.name, online: room.seats.b.online } : null
    },
    drawOffer: room.drawOffer,
    rematchOffer: room.rematchOffer
  };
}

function send(socket, payload) {
  if (socket.readyState === 1) socket.send(JSON.stringify(payload));
}

function broadcast(room, payload = stateFor(room)) {
  const message = JSON.stringify(payload);
  for (const socket of room.sockets) {
    if (socket.readyState === 1) socket.send(message);
  }
}

function findColor(room, playerId) {
  if (room.seats.w?.playerId === playerId) return 'w';
  if (room.seats.b?.playerId === playerId) return 'b';
  return null;
}

await app.register(websocket);
await app.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
  prefix: '/',
  index: ['index.html']
});

app.get('/health', async () => ({ ok: true, rooms: rooms.size }));

app.post('/api/rooms', async (_request, reply) => {
  const room = createRoom();
  rooms.set(room.id, room);
  reply.code(201);
  return { roomId: room.id, url: `/?room=${room.id}` };
});

app.get('/api/rooms/:roomId', async (request, reply) => {
  const room = rooms.get(String(request.params.roomId).toUpperCase());
  if (!room) return reply.code(404).send({ error: 'Комната не найдена. Создайте новую игру.' });
  return { roomId: room.id, status: gameStatus(room), players: stateFor(room).players };
});

app.get('/ws/:roomId', { websocket: true }, (socket, request) => {
  const roomId = String(request.params.roomId).toUpperCase();
  const room = rooms.get(roomId);
  const playerId = String(request.query.playerId || '').slice(0, 80);
  const name = cleanName(request.query.name);

  if (!room) {
    send(socket, { type: 'error', message: 'Комната не найдена или сервер перезапускался. Создайте новую игру.' });
    socket.close();
    return;
  }
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(playerId)) {
    send(socket, { type: 'error', message: 'Не удалось определить игрока. Обновите страницу.' });
    socket.close();
    return;
  }

  let color = findColor(room, playerId);
  if (!color && !room.seats.w) {
    color = 'w';
    room.seats.w = { playerId, name, online: true, socket };
  } else if (!color && !room.seats.b) {
    color = 'b';
    room.seats.b = { playerId, name, online: true, socket };
  } else if (color) {
    const oldSocket = room.seats[color].socket;
    room.seats[color] = { ...room.seats[color], name, online: true, socket };
    if (oldSocket && oldSocket !== socket && oldSocket.readyState === 1) oldSocket.close(4001, 'Reconnected in another tab');
  }

  socket.playerId = playerId;
  socket.playerColor = color;
  room.sockets.add(socket);
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  room.lastActivity = Date.now();
  send(socket, { ...stateFor(room), yourColor: color || 'spectator' });
  broadcast(room);

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      send(socket, { type: 'error', message: 'Некорректное сообщение.' });
      return;
    }

    room.lastActivity = Date.now();
    const currentColor = socket.playerColor;

    if (message.type === 'legal') {
      if (!currentColor) return send(socket, { type: 'legal', moves: [], square: message.square });
      if (room.game.turn() !== currentColor || gameStatus(room).type !== 'playing') {
        return send(socket, { type: 'legal', moves: [], square: message.square });
      }
      try {
        const moves = room.game.moves({ square: String(message.square), verbose: true }).map((move) => ({
          from: move.from,
          to: move.to,
          promotion: move.promotion || null,
          san: move.san
        }));
        send(socket, { type: 'legal', square: message.square, moves });
      } catch {
        send(socket, { type: 'legal', square: message.square, moves: [] });
      }
      return;
    }

    if (message.type === 'move') {
      if (!currentColor) return send(socket, { type: 'error', message: 'Наблюдатель не может делать ходы.' });
      if (room.result || room.game.isGameOver()) return send(socket, { type: 'error', message: 'Партия уже завершена.' });
      if (room.game.turn() !== currentColor) return send(socket, { type: 'error', message: 'Сейчас ход соперника.' });
      try {
        const move = room.game.move({
          from: String(message.from),
          to: String(message.to),
          ...(message.promotion ? { promotion: String(message.promotion).toLowerCase() } : {})
        });
        if (!move) return send(socket, { type: 'error', message: 'Недопустимый ход.' });
        room.drawOffer = null;
        room.rematchOffer = null;
        broadcast(room);
      } catch {
        send(socket, { type: 'error', message: 'Недопустимый ход. Выбери подсвеченную клетку.' });
      }
      return;
    }

    if (message.type === 'resign') {
      if (!currentColor || room.result || room.game.isGameOver()) return;
      room.result = { type: 'resignation', winner: currentColor === 'w' ? 'b' : 'w', text: `${currentColor === 'w' ? 'Белые' : 'Чёрные'} сдались. Победа ${currentColor === 'w' ? 'чёрных' : 'белых'}!` };
      broadcast(room);
      return;
    }

    if (message.type === 'offerDraw') {
      if (!currentColor || room.result || room.game.isGameOver()) return;
      room.drawOffer = currentColor;
      broadcast(room);
      return;
    }

    if (message.type === 'respondDraw') {
      if (!currentColor || !room.drawOffer || room.drawOffer === currentColor) return;
      if (message.accept) {
        room.result = { type: 'draw', text: 'Ничья по соглашению игроков.' };
      }
      room.drawOffer = null;
      broadcast(room);
      return;
    }

    if (message.type === 'offerRematch') {
      if (!currentColor || gameStatus(room).type === 'playing') return;
      room.rematchOffer = currentColor;
      broadcast(room);
      return;
    }

    if (message.type === 'respondRematch') {
      if (!currentColor || !room.rematchOffer || room.rematchOffer === currentColor) return;
      if (message.accept) {
        room.game = new Chess();
        room.result = null;
        room.drawOffer = null;
        room.rematchOffer = null;
      } else {
        room.rematchOffer = null;
      }
      broadcast(room);
    }
  });

  socket.on('close', () => {
    room.sockets.delete(socket);
    const seat = socket.playerColor;
    if (seat && room.seats[seat]?.socket === socket) {
      room.seats[seat].online = false;
      room.seats[seat].socket = null;
    }
    room.lastActivity = Date.now();
    broadcast(room);
  });
});

// Keep public WebSocket connections alive through hosting proxies.
setInterval(() => {
  for (const room of rooms.values()) {
    for (const socket of room.sockets) {
      if (socket.readyState !== 1) continue;
      if (socket.isAlive === false) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }
}, 25 * 1000).unref();

// Remove abandoned rooms after 12 hours without activity.
setInterval(() => {
  const cutoff = Date.now() - 12 * 60 * 60 * 1000;
  for (const [id, room] of rooms) {
    if (room.sockets.size === 0 && room.lastActivity < cutoff) rooms.delete(id);
  }
}, 30 * 60 * 1000).unref();

const port = Number(process.env.PORT || 3000);
await app.listen({ port, host: '0.0.0.0' });
