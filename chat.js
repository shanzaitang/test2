(function () {
  const stage  = document.getElementById('stage');
  const hint   = document.getElementById('hint');
  const status = document.getElementById('status');

  const socket = io();

  const DRIFT_DURATION = 18; // seconds

  const FLICKER_MS = 500;

  // message id -> { el, text } for sent bubbles still on screen
  const sentBubbles = new Map();
  // socketId -> { el } for live typing bubbles from other users
  const typingBubbles = new Map();
  // socketId -> timestamp (ms) when drift started, for computing remaining duration
  const driftStartTimes = new Map();

  // The currently active input placed by this user
  let activeInput = null; // { wrap, x, y, drifting, driftStartTime }
  // Captured position/duration for the own bubble, filled in sendMessage, consumed in 'message' handler
  let pendingOwnBubble = null;

  // ── English/Chinese flicker ──────────────────────────────────────
  // One shared clock, so every word on every screen flips together
  (function tick() {
    const now = Date.now();
    document.body.classList.toggle('zh', Math.floor(now / FLICKER_MS) % 2 === 1);
    setTimeout(tick, FLICKER_MS - (now % FLICKER_MS));
  })();

  // Fills el with text, wrapping each translated run of words in a flickering span.
  // A segment is used only while its words still match, so edits drop stale ones.
  function renderText(el, text, translation) {
    el.textContent = '';
    const words = [...text.matchAll(/\S+/g)];
    let pos = 0;
    for (const { start, end, zh } of translation ? translation.segments : []) {
      if (end >= words.length) break;
      let same = true;
      for (let i = start; i <= end; i++) same = same && words[i][0] === translation.words[i];
      const from = words[start].index;
      const to = words[end].index + words[end][0].length;
      const en = text.slice(from, to);
      if (!same || zh === en) continue;

      el.appendChild(document.createTextNode(text.slice(pos, from)));
      const seg = document.createElement('span');
      seg.className = 'seg';
      seg.appendChild(makeSpan('en', en));
      seg.appendChild(makeSpan('cn', zh));
      el.appendChild(seg);
      pos = to;
    }
    el.appendChild(document.createTextNode(text.slice(pos)));
  }

  function makeSpan(className, text) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    return span;
  }

  // The input's text is drawn by an overlay on top of the textarea. English keeps its
  // width there so the caret stays lined up, and wider Chinese is shrunk to fit.
  function renderInput() {
    const { ta, mirror, translation } = activeInput;
    renderText(mirror, ta.value, translation);
    mirror.querySelectorAll('.seg').forEach((seg) => {
      const cn = seg.querySelector('.cn');
      const room = seg.querySelector('.en').getClientRects()[0].width + 6;
      if (cn.offsetWidth > room) {
        cn.style.transform = `scale(${Math.max(0.6, room / cn.offsetWidth)})`;
      }
    });
    mirror.scrollTop = ta.scrollTop;
  }

  socket.on('translation', ({ id, translation }) => {
    if (id === socket.id) {
      if (!activeInput) return;
      activeInput.translation = translation;
      renderInput();
      return;
    }
    const entry = typingBubbles.get(id);
    if (!entry) return;
    entry.translation = translation;
    renderText(entry.el.querySelector('.btext'), entry.text, translation);
  });

  socket.on('message_translation', ({ id, translation }) => {
    const sent = sentBubbles.get(id);
    if (sent) renderText(sent.el, sent.text, translation);
  });

  // ── Connection ──────────────────────────────────────────────────
  function setStatus(online) {
    status.className = 'dot ' + (online ? 'online' : 'offline');
    status.title = online ? 'Connected' : 'Disconnected';
  }
  socket.on('connect',    () => setStatus(true));
  socket.on('disconnect', () => setStatus(false));

  // ── History ─────────────────────────────────────────────────────
  socket.on('history', (msgs) => {
    msgs.forEach((m) => renderBubble(m, m.x, m.y));
    if (msgs.length > 0) hideHint();
  });

  // ── Incoming live typing from another user ───────────────────────
  socket.on('typing', ({ id, text, x, y }) => {
    if (!text) {
      removeTypingBubble(id);
      return;
    }
    hideHint();
    let entry = typingBubbles.get(id);
    if (!entry) {
      const el = makePreviewBubble(x, y);
      stage.appendChild(el);
      entry = { el };
      typingBubbles.set(id, entry);
    }
    entry.text = text;
    renderText(entry.el.querySelector('.btext'), text, entry.translation);
  });

  socket.on('stop_typing', (id) => removeTypingBubble(id));

  // ── Start drift for another user's preview bubble ────────────────
  socket.on('start_drift', (id) => {
    const entry = typingBubbles.get(id);
    if (!entry) return;
    driftStartTimes.set(id, Date.now());
    entry.el.classList.add('drifting');
    entry.el.addEventListener('animationend', () => {
      removeTypingBubble(id);
      driftStartTimes.delete(id);
    });
  });

  // ── Incoming permanent message ───────────────────────────────────
  socket.on('message', (msg) => {
    hideHint();

    if (msg.senderId === socket.id) {
      // Use the position/duration snapshotted at send time
      if (pendingOwnBubble) {
        const { x, y, duration } = pendingOwnBubble;
        pendingOwnBubble = null;
        renderBubble(msg, x, y, duration);
      } else {
        renderBubble(msg, msg.x, msg.y);
      }
      return;
    }

    // Another user's message: replace their drifting preview at its current position
    const entry = typingBubbles.get(msg.senderId);
    if (entry && driftStartTimes.has(msg.senderId)) {
      const elapsed  = (Date.now() - driftStartTimes.get(msg.senderId)) / 1000;
      const remaining = Math.max(0.5, DRIFT_DURATION - elapsed);
      const { x, y } = currentCenter(entry.el);
      removeTypingBubble(msg.senderId);
      driftStartTimes.delete(msg.senderId);
      renderBubble(msg, x, y, remaining);
    } else {
      removeTypingBubble(msg.senderId);
      renderBubble(msg, msg.x, msg.y);
    }
  });

  // ── Click anywhere to place an input ────────────────────────────
  document.addEventListener('click', (e) => {
    if (e.target.closest('.input-wrap')) return;
    cancelInput();
    const x = (e.clientX / window.innerWidth)  * 100;
    const y = (e.clientY / window.innerHeight) * 100;
    placeInput(x, y);
  });

  function placeInput(x, y) {
    const wrap = document.createElement('div');
    wrap.className = 'input-wrap';
    wrap.style.left = x + '%';
    wrap.style.top  = y + '%';

    const ta = document.createElement('textarea');
    ta.rows = 1;
    ta.maxLength = 500;
    ta.placeholder = 'type here…';
    const mirror = document.createElement('div');
    mirror.className = 'mirror';
    wrap.appendChild(ta);
    wrap.appendChild(mirror);
    document.body.appendChild(wrap);

    activeInput = { wrap, ta, mirror, translation: null, x, y, drifting: false, driftStartTime: null };
    ta.focus();

    ta.addEventListener('input', () => {
      autoResize(ta);
      renderInput();
      socket.emit('typing', { text: ta.value, x, y });
    });

    ta.addEventListener('scroll', () => { mirror.scrollTop = ta.scrollTop; });

    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!activeInput.drifting) {
          // First Enter: start drifting, stay editable
          activeInput.drifting = true;
          activeInput.driftStartTime = Date.now();
          wrap.classList.add('drifting');
          socket.emit('start_drift');
          wrap.addEventListener('animationend', () => {
            // Drifted off without 2nd Enter — clean up
            if (activeInput && activeInput.wrap === wrap) {
              socket.emit('typing', { text: '', x, y });
              wrap.remove();
              activeInput = null;
            }
          });
        } else {
          // Second Enter: send and lock
          sendMessage();
        }
      }
      if (e.key === 'Escape') cancelInput();
    });
  }

  function sendMessage() {
    if (!activeInput) return;
    const { wrap, x, y, drifting, driftStartTime } = activeInput;
    const text = wrap.querySelector('textarea').value.trim();
    if (!text) { cancelInput(); return; }

    // Snapshot current visual position and remaining drift time
    let bx = x, by = y, duration = DRIFT_DURATION;
    if (drifting) {
      const elapsed = (Date.now() - driftStartTime) / 1000;
      duration = Math.max(0.5, DRIFT_DURATION - elapsed);
      ({ x: bx, y: by } = currentCenter(wrap));
    }
    pendingOwnBubble = { x: bx, y: by, duration };

    socket.emit('message', { text, x, y });
    socket.emit('typing',  { text: '', x, y });
    wrap.remove();
    activeInput = null;
  }

  function cancelInput() {
    if (!activeInput) return;
    const { wrap, x, y } = activeInput;
    socket.emit('typing', { text: '', x, y });
    wrap.remove();
    activeInput = null;
  }

  // ── DOM helpers ──────────────────────────────────────────────────
  function makePreviewBubble(x, y) {
    const el = document.createElement('div');
    el.className = 'bubble preview';
    el.style.left = x + '%';
    el.style.top  = y + '%';
    const span = document.createElement('span');
    span.className = 'btext';
    el.appendChild(span);
    return el;
  }

  function renderBubble(msg, x, y, duration = DRIFT_DURATION) {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.style.left = x + '%';
    el.style.top  = y + '%';
    el.style.animation = `pop 0.15s ease, drift-right ${duration}s linear forwards`;

    renderText(el, msg.text, msg.translation);
    sentBubbles.set(msg.id, { el, text: msg.text });
    el.addEventListener('animationend', (e) => {
      if (e.animationName !== 'drift-right') return;
      el.remove();
      sentBubbles.delete(msg.id);
    });
    stage.appendChild(el);
  }

  function removeTypingBubble(id) {
    const entry = typingBubbles.get(id);
    if (entry) { entry.el.remove(); typingBubbles.delete(id); }
  }

  // Returns current visual center of an element as viewport percentages
  function currentCenter(el) {
    const r = el.getBoundingClientRect();
    return {
      x: (r.left + r.width  / 2) / window.innerWidth  * 100,
      y: (r.top  + r.height / 2) / window.innerHeight * 100,
    };
  }

  function autoResize(ta) {
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 2 + 'px'; // + borders
  }

  function hideHint() {
    hint.style.opacity = '0';
  }
})();
