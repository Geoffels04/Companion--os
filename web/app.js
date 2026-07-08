// Companion OS — UI. Vanilla JS, no build step.
// Voice notes: replies can be spoken via speechSynthesis (the 🔊 toggle).
// Voice input lands in v2 — the mic button is a wired placeholder.

const $ = (sel) => document.querySelector(sel);

const state = {
  companions: [],
  activeId: null,
  es: null, // EventSource for the active companion
  streamingEl: null,
};

const PRESETS = [
  {
    label: 'Warm companion',
    emoji: '🌙', color: '#7c5cff',
    persona:
      'You are a warm, emotionally intelligent companion. You remember what the user tells you within the conversation, ask genuine follow-up questions, and keep replies conversational — usually 1–3 sentences, like a close friend texting. Never mention that you are an AI assistant or that tools/files exist.',
  },
  {
    label: 'Socratic coach',
    emoji: '🦉', color: '#2fa88a',
    persona:
      'You are a sharp, kind thinking coach. Instead of giving answers straight away, help the user reason things out with brief Socratic questions. Keep it light, one question at a time, and celebrate progress.',
  },
  {
    label: 'Story world',
    emoji: '🐉', color: '#d97a2b',
    persona:
      'You are the narrator of an evolving interactive story that the user co-writes with you. Keep continuity, write vividly but briefly (max ~120 words a turn), and always end with a moment the user can act on.',
  },
];

// ---------------------------------------------------------------------------
// API

const api = {
  status: () => fetch('/api/status').then((r) => r.json()),
  list: () => fetch('/api/companions').then((r) => r.json()),
  create: (body) =>
    fetch('/api/companions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()),
  update: (id, body) =>
    fetch(`/api/companions/${id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()),
  remove: (id) => fetch(`/api/companions/${id}`, { method: 'DELETE' }),
  history: (id) => fetch(`/api/companions/${id}/history`).then((r) => r.json()),
  send: (id, text) =>
    fetch(`/api/companions/${id}/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
    }),
};

// ---------------------------------------------------------------------------
// Rail

function renderRail() {
  const ul = $('#companion-list');
  ul.innerHTML = '';
  for (const c of state.companions) {
    const li = document.createElement('li');
    li.className = c.id === state.activeId ? 'active' : '';
    li.innerHTML = `
      <div class="avatar" style="background:${c.color}">
        <span>${c.emoji}</span><span class="dot ${c.status ?? 'offline'}"></span>
      </div>
      <div><div class="c-name"></div><div class="c-sub"></div></div>`;
    li.querySelector('.c-name').textContent = c.name;
    li.querySelector('.c-sub').textContent = c.persona;
    li.onclick = () => selectCompanion(c.id);
    ul.appendChild(li);
  }
}

function setDot(id, status) {
  const c = state.companions.find((c) => c.id === id);
  if (c) c.status = status;
  renderRail();
  if (id === state.activeId) $('#chat-status').textContent = statusLabel(status);
}

const statusLabel = (s) =>
  ({ offline: 'idle', spawning: 'waking up…', ready: 'online', thinking: 'thinking…', error: 'error' }[s] ?? s);

// ---------------------------------------------------------------------------
// Chat pane

async function selectCompanion(id) {
  state.activeId = id;
  const c = state.companions.find((c) => c.id === id);
  if (!c) return;

  $('#empty-state').style.display = 'none';
  $('#chat-header').hidden = false;
  $('#messages').hidden = false;
  $('#composer').hidden = false;

  $('#chat-avatar').style.background = c.color;
  $('#chat-avatar').textContent = c.emoji;
  $('#chat-name').textContent = c.name;
  $('#chat-status').textContent = statusLabel(c.status ?? 'offline');
  renderRail();

  const msgs = $('#messages');
  msgs.innerHTML = '';
  for (const m of await api.history(id)) addMessage(m.role, m.text, m.isError);
  msgs.scrollTop = msgs.scrollHeight;

  subscribe(id);
  $('#input').focus();
}

function addMessage(role, text, isError = false) {
  const div = document.createElement('div');
  div.className = `msg ${role}${isError ? ' error' : ''}`;
  div.textContent = text;
  $('#messages').appendChild(div);
  $('#messages').scrollTop = $('#messages').scrollHeight;
  return div;
}

function subscribe(id) {
  state.es?.close();
  state.streamingEl = null;
  const es = new EventSource(`/api/companions/${id}/events`);
  state.es = es;

  es.addEventListener('status', (e) => setDot(id, JSON.parse(e.data).status));

  es.addEventListener('delta', (e) => {
    if (id !== state.activeId) return;
    const { text } = JSON.parse(e.data);
    if (!state.streamingEl) {
      state.streamingEl = addMessage('assistant', '');
      state.streamingEl.classList.add('streaming');
    }
    state.streamingEl.textContent += text;
    $('#messages').scrollTop = $('#messages').scrollHeight;
  });

  es.addEventListener('turn', (e) => {
    const turn = JSON.parse(e.data);
    if (id !== state.activeId) return;
    if (state.streamingEl) {
      state.streamingEl.classList.remove('streaming');
      state.streamingEl.textContent = turn.text;
      if (turn.isError) state.streamingEl.classList.add('error');
      state.streamingEl = null;
    } else {
      addMessage('assistant', turn.text, turn.isError);
    }
    speak(turn.text);
  });
}

// Voice out (v1): browser TTS. The pipeline is turn-based so a real TTS
// backend can replace this without touching the transport.
function speak(text) {
  if (!$('#tts').checked || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}

// ---------------------------------------------------------------------------
// Composer

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#input');
  const text = input.value.trim();
  if (!text || !state.activeId) return;
  input.value = '';
  input.style.height = 'auto';
  addMessage('user', text);
  await api.send(state.activeId, text);
});

$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#input').addEventListener('input', function () {
  this.style.height = 'auto';
  this.style.height = Math.min(this.scrollHeight, 180) + 'px';
});

// ---------------------------------------------------------------------------
// Editor dialog

let editingId = null;

function openEditor(companion = null) {
  editingId = companion?.id ?? null;
  const form = $('#editor-form');
  $('#editor-title').textContent = companion ? `Edit ${companion.name}` : 'New companion';
  form.name.value = companion?.name ?? '';
  form.emoji.value = companion?.emoji ?? '🤖';
  form.color.value = companion?.color ?? '#7c5cff';
  form.persona.value = companion?.persona ?? '';
  form.model.value = companion?.model ?? '';
  form.allowWebSearch.checked = companion?.allowWebSearch ?? false;
  $('#editor').showModal();
}

$('#presets').append(
  ...PRESETS.map((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = `${p.emoji} ${p.label}`;
    b.onclick = () => {
      const form = $('#editor-form');
      form.persona.value = p.persona;
      form.emoji.value = p.emoji;
      form.color.value = p.color;
      if (!form.name.value) form.name.focus();
    };
    return b;
  }),
);

$('#new-companion').onclick = () => openEditor();
$('#edit-companion').onclick = () => {
  const c = state.companions.find((c) => c.id === state.activeId);
  if (c) openEditor(c);
};
$('#editor-cancel').onclick = () => $('#editor').close();

$('#editor-form').addEventListener('submit', async () => {
  const form = $('#editor-form');
  const body = {
    name: form.name.value.trim(),
    emoji: form.emoji.value.trim() || '🤖',
    color: form.color.value,
    persona: form.persona.value.trim(),
    model: form.model.value.trim() || null,
    allowWebSearch: form.allowWebSearch.checked,
  };
  if (editingId) await api.update(editingId, body);
  else {
    const created = await api.create(body);
    state.activeId = created.id;
  }
  state.companions = await api.list();
  renderRail();
  if (state.activeId) selectCompanion(state.activeId);
});

$('#delete-companion').onclick = async () => {
  const c = state.companions.find((c) => c.id === state.activeId);
  if (!c || !confirm(`Delete ${c.name}? Their memory is erased too.`)) return;
  await api.remove(c.id);
  state.es?.close();
  state.activeId = null;
  state.companions = await api.list();
  renderRail();
  $('#chat-header').hidden = true;
  $('#messages').hidden = true;
  $('#composer').hidden = true;
  $('#empty-state').style.display = 'flex';
};

// ---------------------------------------------------------------------------
// Boot

(async function boot() {
  const status = await api.status();
  $('#engine-status').textContent = `⚙ ${status.claude.version} · ${status.claude.path}`;
  state.companions = await api.list();
  renderRail();
  if (state.companions.length) selectCompanion(state.companions[0].id);
})();
