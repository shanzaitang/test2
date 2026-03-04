(function () {
  const stage  = document.getElementById('stage');
  const hint   = document.getElementById('hint');
  const status = document.getElementById('status');

  const socket = io();

  const DRIFT_DURATION = 18; // seconds

  // socketId -> { el } for live typing bubbles from other users
  const typingBubbles = new Map();
  // socketId -> timestamp (ms) when drift started, for computing remaining duration
  const driftStartTimes = new Map();

  // The currently active input placed by this user
  let activeInput = null; // { wrap, x, y, drifting, driftStartTime }
  // Captured position/duration for the own bubble, filled in sendMessage, consumed in 'message' handler
  let pendingOwnBubble = null;

  // ── Connection ──────────────────────────────────────────────────
  function setStatus(online) {
    status.className = 'dot ' + (online ? 'online' : 'offline');
    status.title = online ? 'Connected' : 'Disconnected';
  }
  socket.on('connect',    () => setStatus(true));
  socket.on('disconnect', () => setStatus(false));

  // ── History ─────────────────────────────────────────────────────
  socket.on('history', (msgs) => {
    msgs.forEach((m) => renderBubble(m.text, m.x, m.y));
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
    entry.el.querySelector('.btext').textContent = text;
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
        renderBubble(msg.text, x, y, duration);
      } else {
        renderBubble(msg.text, msg.x, msg.y);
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
      renderBubble(msg.text, x, y, remaining);
    } else {
      removeTypingBubble(msg.senderId);
      renderBubble(msg.text, msg.x, msg.y);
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
    wrap.appendChild(ta);
    document.body.appendChild(wrap);

    activeInput = { wrap, x, y, drifting: false, driftStartTime: null };
    ta.focus();

    ta.addEventListener('input', () => {
      autoResize(ta);
      socket.emit('typing', { text: ta.value, x, y });
    });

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

  function renderBubble(text, x, y, duration = DRIFT_DURATION) {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.style.left = x + '%';
    el.style.top  = y + '%';
    el.style.animation = `pop 0.15s ease, drift-right ${duration}s linear forwards`;

    el.appendChild(document.createTextNode(text));
    el.addEventListener('animationend', onDriftEnd);
    stage.appendChild(el);
  }

  function onDriftEnd(e) {
    if (e.animationName === 'drift-right') e.target.remove();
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
    ta.style.height = ta.scrollHeight + 'px';
  }

  function hideHint() {
    hint.style.opacity = '0';
  }
})();
