const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const { translate, paraphrase, keepStable, splitWords } = require('./translate');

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

const ECHOES = [
  { key: 'casual', lang: '' }, // same language as the text
  { key: 'zh', lang: 'zh-Hans' },
  { key: 'vivid', lang: '' },
  { key: 'ja', lang: 'ja' },
];

// Random spots, in percent of the page, kept apart from the input and each other.
function pickSpots(x, y) {
  const taken = [{ x, y }];
  while (taken.length <= ECHOES.length) {
    let spot;
    for (let tries = 0; tries < 200; tries++) {
      spot = { x: 15 + Math.random() * 70, y: 10 + Math.random() * 80 };
      if (taken.every((t) => Math.abs(t.x - spot.x) > 27 || Math.abs(t.y - spot.y) > 18)) break;
    }
    taken.push(spot);
  }
  return taken.slice(1);
}

function placeEchoes(versions, spots) {
  return ECHOES.map(({ key, lang }, i) => {
    const texts = [versions[key]].flat().map((t) => t.trim()).filter(Boolean);
    return { ...spots[i], lang, texts };
  });
}

// Follows one user's live text: translates its finished words and writes its echoes,
// the parallel versions shown elsewhere on the page.
function liveText(socket) {
  const newLine = () => ({ words: [], translation: null, versions: null, spots: null });
  let line = newLine(); // replaced when the text is cleared or sent
  let pace = 120;       // how fast they type, in ms per character
  let last = { length: 0, at: 0 };

  // Runs one job at a time. If more words arrive meanwhile, only the newest go next.
  function latestOnly(job) {
    let running = false;
    return async () => {
      if (running) return;
      running = true;
      let done = null;
      while (line.words.length && line.words !== done) {
        done = line.words;
        await job(line, done).catch(logTranslateError);
      }
      running = false;
    };
  }

  const runTranslation = latestOnly(async (current, words) => {
    const result = keepStable(await translate(words), current.translation);
    if (current !== line) return;
    current.translation = result;
    io.emit('translation', { id: socket.id, translation: result });
  });

  const runEchoes = latestOnly(async (current, words) => {
    const versions = await paraphrase(words, current.versions);
    if (current !== line) return;
    current.versions = versions;
    io.emit('echoes', {
      id: socket.id,
      echoes: placeEchoes(versions, current.spots),
      duration: words.join(' ').length * pace,
    });
  });

  function measurePace(length, pasted) {
    const now = Date.now();
    const added = length - last.length;
    const elapsed = now - last.at;
    if (pasted) pace = 10;
    else if (added > 0 && elapsed < 2000) {
      const sample = Math.min(400, Math.max(30, elapsed / added));
      pace = pace * 0.7 + sample * 0.3;
    }
    last = { length, at: now };
  }

  return {
    update(text, { pasted = false, x = 50, y = 50 } = {}) {
      measurePace(text.length, pasted);
      // A typed word is finished once whitespace follows it; pasted text is all finished
      const finished = splitWords(pasted ? text : text.replace(/\S+$/, ''));
      if (finished.join(' ') === line.words.join(' ')) return;
      if (!finished.length) {
        line = newLine();
        io.emit('echoes', { id: socket.id, echoes: [], duration: 0 });
        return;
      }
      line.words = finished;
      line.spots ??= pickSpots(x, y);
      runTranslation();
      runEchoes();
    },
    current: () => line,
    pace: () => pace,
  };
}

io.on('connection', (socket) => {
  const live = liveText(socket);

  socket.emit('history', history);

  socket.on('message', ({ text, x, y } = {}) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_MESSAGE_LENGTH) return;

    const { translation, versions, spots } = live.current();
    const msg = {
      id: nextMessageId++,
      text: trimmed,
      x: clamp(x),
      y: clamp(y),
      time: new Date().toISOString(),
      senderId: socket.id,
      translation,
    };

    history.push(msg);
    if (history.length > MAX_HISTORY) history.shift();

    io.emit('message', msg);

    translate(splitWords(trimmed)).then((result) => {
      const translation = keepStable(result, msg.translation);
      msg.translation = translation;
      io.emit('message_translation', { id: msg.id, translation });
    }).catch(logTranslateError);

    const pace = live.pace();
    const places = spots || pickSpots(msg.x, msg.y);
    paraphrase(splitWords(trimmed), versions).then((final) => {
      io.emit('message_echoes', {
        id: msg.id,
        echoes: placeEchoes(final, places),
        duration: trimmed.length * pace,
      });
    }).catch(logTranslateError);
  });

  socket.on('typing', ({ text, x, y, pasted } = {}) => {
    if (typeof text !== 'string') return;
    const typed = text.slice(0, MAX_MESSAGE_LENGTH);
    live.update(typed, { pasted: pasted === true, x: clamp(x), y: clamp(y) });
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
