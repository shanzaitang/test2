(function () {
  const stage  = document.getElementById('stage');
  const hint   = document.getElementById('hint');
  const status = document.getElementById('status');
  const languages = document.getElementById('languages');

  const socket = io();

  const DRIFT_DURATION = 18; // seconds

  const SWAP_MS = 500;       // how long each version of a word shows
  const REVEAL_GAP_MS = 100; // pause between one word starting to flicker and the next

  // message id -> { el, text, translation, reveals, fit } for sent bubbles still on screen
  const sentBubbles = new Map();
  // socketId -> { el, text, translation, reveals } for live typing bubbles from other users
  const typingBubbles = new Map();
  // socketId -> timestamp (ms) when drift started, for computing remaining duration
  const driftStartTimes = new Map();

  // The currently active input placed by this user
  let activeInput = null; // { wrap, x, y, drifting, driftStartTime }
  // Captured position/duration for the own bubble, filled in sendMessage, consumed in 'message' handler
  let pendingOwnBubble = null;

  // ── Flicker between phrasings and languages ─────────────────────
  // The toggle: on shows every version, off only the English rephrasings. Each person
  // sets their own, and the browser remembers it.
  let allLanguages = localStorage.getItem('allLanguages') !== 'false';
  languages.setAttribute('aria-checked', allLanguages);

  // Keeps the text input focused when the toggle is clicked
  languages.addEventListener('mousedown', (e) => e.preventDefault());
  languages.addEventListener('click', () => {
    allLanguages = !allLanguages;
    localStorage.setItem('allLanguages', allLanguages);
    languages.setAttribute('aria-checked', allLanguages);
    if (activeInput) renderInput();
    typingBubbles.forEach(renderTyping);
    sentBubbles.forEach(renderSent);
  });

  // Remembers when each word starts to flicker, so words start one after another and
  // keep their rhythm when the text is drawn again.
  function makeReveals() {
    const byStart = new Map(); // index of the first word -> { key, at }
    let lastAt = 0;
    return (start, key) => {
      let reveal = byStart.get(start);
      if (!reveal || reveal.key !== key) {
        lastAt = Math.max(Date.now(), lastAt + REVEAL_GAP_MS);
        reveal = { key, at: lastAt };
        byStart.set(start, reveal);
      }
      return reveal.at;
    };
  }

  // Fills el with text, replacing each translated run of words with a flickering span.
  // A segment is used only while its words still match, so edits drop stale ones.
  function renderText(el, text, translation, reveals) {
    el.textContent = '';
    const words = [...text.matchAll(/\S+/g)];
    let pos = 0;
    for (const { start, end, forms: allForms } of translation ? translation.segments : []) {
      if (end >= words.length) break;
      const forms = allLanguages ? allForms : allForms.filter((f) => f.lang === 'en');
      if (!forms.length) continue;
      let same = true;
      for (let i = start; i <= end; i++) same = same && words[i][0] === translation.words[i];
      if (!same) continue;

      const from = words[start].index;
      const to = words[end].index + words[end][0].length;
      const original = text.slice(from, to);
      const startAt = reveals(start, [original, ...forms.map((f) => f.text)].join('|'));
      el.appendChild(document.createTextNode(text.slice(pos, from)));
      el.appendChild(makeSegment(original, forms, startAt - Date.now()));
      pos = to;
    }
    el.appendChild(document.createTextNode(text.slice(pos)));
  }

  // Stacks every version in one spot and shows each for SWAP_MS in turn, ending with
  // the original. startsIn is negative once the word has started, which resumes its
  // flicker mid-cycle.
  function makeSegment(original, forms, startsIn) {
    const seg = document.createElement('span');
    seg.className = 'seg';
    const count = forms.length + 1;
    const add = (className, lang, text, delay) => {
      const span = document.createElement('span');
      span.className = className;
      span.lang = lang;
      span.textContent = text;
      span.style.animation = `show-1-of-${count} ${count * SWAP_MS}ms step-end ${delay}ms infinite`;
      seg.appendChild(span);
    };
    // The original's turn ends just as the first version's begins
    add('original', 'en', original, startsIn - SWAP_MS);
    forms.forEach((f, i) => add('form', f.lang, f.text, startsIn + i * SWAP_MS));
    return seg;
  }

  // The input's text is drawn by an overlay on top of the textarea. Versions can be
  // wider than the original, so the overlay spreads out and draws its own caret at the
  // end. While the caret is elsewhere, it shows plain text that lines up with the textarea.
  function renderInput() {
    const { wrap, ta, mirror, translation, reveals, x, y } = activeInput;
    const atEnd = ta.selectionStart === ta.value.length;
    wrap.classList.toggle('at-end', atEnd && ta.value !== '');
    renderText(mirror, ta.value, atEnd ? translation : null, reveals);
    // Gives an empty last line its height, so the box fits around it
    mirror.appendChild(document.createTextNode('\u200b'));
    keepOnScreen(wrap, x, y);
    mirror.scrollTop = atEnd ? mirror.scrollHeight : ta.scrollTop;
  }

  function renderTyping({ el, text, x, y, translation, reveals }) {
    renderText(el.querySelector('.btext'), text, translation, reveals);
    keepOnScreen(el, x, y);
  }

  function renderSent({ el, text, translation, reveals, fit }) {
    renderText(el, text, translation, reveals);
    fit();
  }

  document.addEventListener('selectionchange', () => {
    if (!activeInput) return;
    const { wrap, ta } = activeInput;
    const atEnd = ta.selectionStart === ta.value.length && ta.value !== '';
    if (atEnd !== wrap.classList.contains('at-end')) renderInput();
  });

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
    renderTyping(entry);
  });

  socket.on('message_translation', ({ id, translation }) => {
    const sent = sentBubbles.get(id);
    if (!sent) return;
    sent.translation = translation;
    renderSent(sent);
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
      entry = { el, x, y, reveals: makeReveals() };
      typingBubbles.set(id, entry);
    }
    entry.text = text;
    renderTyping(entry);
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
        const { x, y, duration, reveals } = pendingOwnBubble;
        pendingOwnBubble = null;
        renderBubble(msg, x, y, duration, reveals);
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
      renderBubble(msg, x, y, remaining, entry.reveals);
    } else {
      removeTypingBubble(msg.senderId);
      renderBubble(msg, msg.x, msg.y);
    }
  });

  // ── Click anywhere to place an input ────────────────────────────
  document.addEventListener('click', (e) => {
    if (e.target.closest('.input-wrap, #languages')) return;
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

    activeInput = { wrap, ta, mirror, translation: null, reveals: makeReveals(), x, y, drifting: false, driftStartTime: null };
    renderInput();
    ta.focus();

    ta.addEventListener('input', (e) => {
      renderInput();
      socket.emit('typing', { text: ta.value, x, y, pasted: e.inputType === 'insertFromPaste' });
    });

    ta.addEventListener('scroll', () => {
      if (!wrap.classList.contains('at-end')) mirror.scrollTop = ta.scrollTop;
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
    const { wrap, reveals, x, y, drifting, driftStartTime } = activeInput;
    const text = wrap.querySelector('textarea').value.trim();
    if (!text) { cancelInput(); return; }

    // Snapshot current visual position and remaining drift time
    let bx = x, by = y, duration = DRIFT_DURATION;
    if (drifting) {
      const elapsed = (Date.now() - driftStartTime) / 1000;
      duration = Math.max(0.5, DRIFT_DURATION - elapsed);
      ({ x: bx, y: by } = currentCenter(wrap));
    }
    pendingOwnBubble = { x: bx, y: by, duration, reveals };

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

  function renderBubble(msg, x, y, duration = DRIFT_DURATION, reveals = makeReveals()) {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.style.left = x + '%';
    el.style.top  = y + '%';
    el.style.animation = `pop 0.15s ease, drift-right ${duration}s linear forwards`;

    // A bubble that carries on a drift already under way must start where that one is
    const fit = () => { if (duration === DRIFT_DURATION) keepOnScreen(el, x, y); };
    const sent = { el, text: msg.text, translation: msg.translation, reveals, fit };
    sentBubbles.set(msg.id, sent);
    el.addEventListener('animationend', (e) => {
      if (e.animationName !== 'drift-right') return;
      el.remove();
      sentBubbles.delete(msg.id);
    });
    stage.appendChild(el);
    renderSent(sent);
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

  // Centers el on x, y (percent of the page), nudged so that no edge is cut off
  function keepOnScreen(el, x, y) {
    const place = (percent, size, room) => {
      const half = size / 2 + 8;
      const center = percent / 100 * room;
      return Math.max(half, Math.min(center, room - half)) + 'px';
    };
    el.style.left = place(x, el.offsetWidth, window.innerWidth);
    el.style.top  = place(y, el.offsetHeight, window.innerHeight);
  }

  function hideHint() {
    hint.style.opacity = '0';
  }
})();
