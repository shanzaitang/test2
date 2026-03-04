const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 100;
const MAX_MESSAGE_LENGTH = 500;
const ADMIN_KEY = process.env.ADMIN_KEY || 'changeme';

const history = [];

app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin/history', (req, res) => {
  if (req.query.key !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
  res.json(history.map(m => ({ time: m.time, text: m.text })));
});

function clamp(v) {
  return typeof v === 'number' ? Math.max(0, Math.min(100, v)) : 50;
}

io.on('connection', (socket) => {
  socket.emit('history', history);

  socket.on('message', ({ text, x, y } = {}) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_MESSAGE_LENGTH) return;

    const msg = {
      text: trimmed,
      x: clamp(x),
      y: clamp(y),
      time: new Date().toISOString(),
      senderId: socket.id,
    };

    history.push(msg);
    if (history.length > MAX_HISTORY) history.shift();

    io.emit('message', msg);
  });

  socket.on('typing', ({ text, x, y } = {}) => {
    if (typeof text !== 'string') return;
    socket.broadcast.emit('typing', {
      id: socket.id,
      text: text.slice(0, MAX_MESSAGE_LENGTH),
      x: clamp(x),
      y: clamp(y),
    });
  });

  socket.on('start_drift', () => {
    socket.broadcast.emit('start_drift', socket.id);
  });

  socket.on('disconnect', () => {
    socket.broadcast.emit('stop_typing', socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Chat running at http://localhost:${PORT}`);
});
