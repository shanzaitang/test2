const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const { translate, keepStable, splitWords } = require('./translate');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 100;
const MAX_MESSAGE_LENGTH = 500;
const ADMIN_KEY = process.env.ADMIN_KEY || 'changeme';

const history = [];
let nextMessageId = 1;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin/history', (req, res) => {
  if (req.query.key !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
  res.json(history.map(m => ({ time: m.time, text: m.text })));
});

function clamp(v) {
  return typeof v === 'number' ? Math.max(0, Math.min(100, v)) : 50;
}

function logTranslateError(err) {
  console.error(`Translation failed: ${err.message}`);
}

// Translates the finished words of one user's live text. Only one request runs at a
// time per user; if more words arrive meanwhile, only the newest text goes next.
function liveTranslator(socket) {
  let words = [];
  let running = false;
  let latest = null; // last { words, segments }

  async function run() {
    if (running) return;
    running = true;
    let done = '';
    while (words.length && words.join(' ') !== done) {
      const current = words;
      done = current.join(' ');
      try {
        const result = keepStable(await translate(current), latest);
        // Skip it if the text was cleared or sent while we waited
        if (words.length) {
          latest = result;
          io.emit('translation', { id: socket.id, translation: result });
        }
      } catch (err) {
        logTranslateError(err);
      }
    }
    running = false;
  }

  return {
    update(text, pasted) {
      // A typed word is finished once whitespace follows it; pasted text is all finished
      const finished = splitWords(pasted ? text : text.replace(/\S+$/, ''));
      if (finished.join(' ') === words.join(' ')) return;
      words = finished;
      if (words.length) run();
      else latest = null;
    },
    latest: () => latest,
  };
}

io.on('connection', (socket) => {
  const live = liveTranslator(socket);

  socket.emit('history', history);

  socket.on('message', ({ text, x, y } = {}) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_MESSAGE_LENGTH) return;

    const msg = {
      id: nextMessageId++,
      text: trimmed,
      x: clamp(x),
      y: clamp(y),
      time: new Date().toISOString(),
      senderId: socket.id,
      translation: live.latest(),
    };

    history.push(msg);
    if (history.length > MAX_HISTORY) history.shift();

    io.emit('message', msg);

    translate(splitWords(trimmed)).then((result) => {
      const translation = keepStable(result, msg.translation);
      msg.translation = translation;
      io.emit('message_translation', { id: msg.id, translation });
    }).catch(logTranslateError);
  });

  socket.on('typing', ({ text, x, y, pasted } = {}) => {
    if (typeof text !== 'string') return;
    const typed = text.slice(0, MAX_MESSAGE_LENGTH);
    live.update(typed, pasted === true);
    socket.broadcast.emit('typing', {
      id: socket.id,
      text: typed,
      x: clamp(x),
      y: clamp(y),
    });
  });

  socket.on('start_drift', () => {
    socket.broadcast.emit('start_drift', socket.id);
  });

  socket.on('disconnect', () => {
    live.update('');
    socket.broadcast.emit('stop_typing', socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Chat running at http://localhost:${PORT}`);
});
