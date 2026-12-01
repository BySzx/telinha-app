import { initReactions, showReaction } from './reactions.js';
import { createLive } from './live.js';
import { StreamBuffer, playOverlay, recordingSupported } from './recorder.js';
import { createSfu } from './sfu.js';
import { isNative, listAudioApps, startNativeAudio, bindWindowControls, appVersion, checkUpdate, installUpdate, watchState, nudgeWindow, onHotkey, clipsAvailable, saveClipFile, listClips, deleteClip, openClipsFolder } from './native.js';
import { playPoke, shakeScreen, startThumbs, trackWatching } from './extras.js';

const SERVER = window.TELINHA_SERVER ?? (isNative ? 'https://telinha-xp0y.onrender.com' : location.origin);
const WS_URL = SERVER.replace(/^http/, 'ws');
const ROOM_RE = /^[A-Za-z0-9_-]{4,64}$/;

const QUALITIES = {
  '720p30': { label: '720p 30', height: 720, fps: 30, bitrate: 2_500_000 },
  '720p60': { label: '720p 60', height: 720, fps: 60, bitrate: 4_000_000 },
  '1080p30': { label: '1080p 30', height: 1080, fps: 30, bitrate: 4_500_000 },
  '1080p60': { label: '1080p 60', height: 1080, fps: 60, bitrate: 7_000_000 },
  '1440p60': { label: '1440p 60', height: 1440, fps: 60, bitrate: 12_000_000 },
  '2160p30': { label: '4K 30', height: 2160, fps: 30, bitrate: 16_000_000 },
  '2160p60': { label: '4K 60', height: 2160, fps: 60, bitrate: 25_000_000 },
};

const $ = (sel) => document.querySelector(sel);

const storage = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch {}
  },
};

const randomId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
};

const peers = new Map();
let ws = null;
let iceServers = [];
let mode = 'p2p';
let sfu = null;
let myId = null;
let myName = '';
let roomId = '';
let screenStream = null;
let displayStream = null;
let nativeAudio = null;
let localTile = null;
let focusedTile = null;
let qualityKey = (storage.get('quality') ?? '') in QUALITIES ? storage.get('quality') : '1080p30';
const readList = (key) => {
  try { return new Set(JSON.parse(storage.get(key) ?? '[]')); } catch { return new Set(); }
};
const savedMode = storage.get('audioMode');
let audioChoice = { kind: isNative ? (['system', 'apps', 'none'].includes(savedMode) ? savedMode : 'system') : 'browser' };
const excludedNames = readList('audioExclude');
const includedNames = readList('audioInclude');
let audioApps = [];
let toastTimer = 0;
let roomName = null;
let stopThumbs = null;
let panic = false;
let shareMode = 'screen';
let duel = null;
const player = loadPlayer();
const live = createLive({ send: (msg) => send(msg), me: () => myId, openShare: () => openSheet(), toast: (m, ms) => toast(m, ms) });
live.setPlayer(player.id);
live.onDuel((players) => {
  duel = players;
  updateStage();
});
document.body.classList.add(isNative ? 'native' : 'web');

function loadPlayer() {
  try {
    const saved = JSON.parse(storage.get('player') ?? 'null');
    if (/^[0-9a-f-]{36}$/.test(saved?.id) && /^[0-9a-f]{64}$/.test(saved?.secret)) return saved;
  } catch {}
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  const fresh = { id: crypto.randomUUID(), secret };
  storage.set('player', JSON.stringify(fresh));
  return fresh;
}
const isWatching = trackWatching(isNative ? watchState : null, () => {
  if (myId) send({ t: 'state', state: myState() });
  renderPeople();
});

bindWindowControls();
setupUpdates();
$('#name').value = storage.get('name') ?? '';

function parseInvite(input) {
  const value = input.trim();
  if (!value) return null;
  try {
    const params = new URL(value).searchParams;
    const r = params.get('r');
    const n = params.get('n')?.trim().slice(0, 32);
    if (r && ROOM_RE.test(r)) return { id: r, name: n || null };
  } catch {}
  return ROOM_RE.test(value) ? { id: value, name: null } : null;
}

const inviteLink = (id, name) => `${SERVER}/sala?r=${id}${name ? `&n=${encodeURIComponent(name)}` : ''}`;

function lobbyError(message) {
  const el = $('#lobbyError');
  el.textContent = message;
  el.classList.remove('shake');
  void el.offsetWidth;
  el.classList.add('shake');
}

function toast(message, ms = 4500) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

async function enter(targetRoom) {
  const name = $('#name').value.trim();
  if (!name) return lobbyError('Coloca seu nome primeiro.');
  if (!targetRoom) return lobbyError('Código ou link de sala inválido.');
  myName = name;
  roomId = targetRoom;
  roomName = fixedRooms.find((r) => r.id === targetRoom)?.name ?? null;
  stopRoomPolling();
  storage.set('name', name);
  document.querySelectorAll('#lobbyForm .btn').forEach((b) => (b.disabled = true));
  $('#lobbyError').textContent = '';
  try {
    await join();
  } catch (err) {
    lobbyError(err instanceof Error ? err.message : String(err));
    document.querySelectorAll('#lobbyForm .btn').forEach((b) => (b.disabled = false));
    startRoomPolling();
  }
}

$('#createRoom').addEventListener('click', () => enter(randomId()));
$('#lobbyForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const invite = parseInvite($('#roomInput').value);
  if (invite?.name) saveFixedRoom(invite);
  enter(invite?.id ?? null);
});

const fixedRooms = readFixedRooms();
const fixedCards = new Map();
let roomPoll = 0;

function readFixedRooms() {
  try {
    const list = JSON.parse(storage.get('fixedRooms') ?? '[]');
    return Array.isArray(list) ? list.filter((r) => ROOM_RE.test(r?.id) && typeof r.name === 'string') : [];
  } catch {
    return [];
  }
}

function persistFixedRooms() {
  storage.set('fixedRooms', JSON.stringify(fixedRooms));
}

function saveFixedRoom({ id, name }) {
  const existing = fixedRooms.find((r) => r.id === id);
  if (existing) existing.name = name;
  else fixedRooms.unshift({ id, name });
  persistFixedRooms();
  renderFixedRooms();
}

function removeFixedRoom(id) {
  const i = fixedRooms.findIndex((r) => r.id === id);
  if (i < 0) return;
  fixedRooms.splice(i, 1);
  persistFixedRooms();
  renderFixedRooms();
}

async function copyInvite(id, name) {
  const link = inviteLink(id, name);
  try {
    await navigator.clipboard.writeText(link);
    toast(`Convite de "${name}" copiado! Manda pra galera.`, 3000);
  } catch {
    toast(link, 8000);
  }
}

function iconButton(svg, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fixed-icon';
  btn.title = title;
  btn.innerHTML = svg;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderFixedRooms() {
  const list = $('#fixedList');
  $('#fixedEmpty').hidden = fixedRooms.length > 0;
  for (const [id, card] of fixedCards) {
    if (!fixedRooms.some((r) => r.id === id)) {
      card.el.remove();
      fixedCards.delete(id);
    }
  }
  for (const room of fixedRooms) {
    let card = fixedCards.get(room.id);
    if (!card) {
      const el = document.createElement('li');
      el.className = 'fixed-card';
      const thumb = document.createElement('div');
      thumb.className = 'fixed-thumb';
      const img = document.createElement('img');
      img.alt = '';
      img.hidden = true;
      const idle = eyes({ w: 7, h: 11, gap: 7, mood: 'look', color: 'rgba(255,255,255,.5)' });
      const live = document.createElement('span');
      live.className = 'people-tag fixed-live';
      live.textContent = 'AO VIVO';
      live.hidden = true;
      thumb.append(img, idle, live);
      const body = document.createElement('div');
      body.className = 'fixed-body';
      const title = document.createElement('strong');
      const status = document.createElement('span');
      status.className = 'fixed-status';
      status.textContent = '…';
      body.append(title, status);
      const actions = document.createElement('div');
      actions.className = 'fixed-actions';
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'btn btn-white fixed-go';
      go.textContent = 'Entrar';
      go.addEventListener('click', () => enter(room.id));
      actions.append(
        go,
        iconButton(ICONS.invite, 'Copiar convite', () => copyInvite(room.id, room.name)),
        iconButton(ICONS.trash, 'Remover da lista', () => {
          removeFixedRoom(room.id);
          toast(`"${room.name}" saiu da sua lista. Dá pra voltar pelo convite.`, 3000);
        }),
      );
      el.append(thumb, body, actions);
      card = { el, img, idle, live, title, status };
      fixedCards.set(room.id, card);
    }
    card.title.textContent = room.name;
    list.append(card.el);
  }
}

function updateFixedCard(card, people) {
  const sharers = people.filter((p) => p.sharing);
  const shot = sharers.find((p) => p.thumb)?.thumb ?? null;
  card.el.classList.toggle('busy', people.length > 0);
  card.live.hidden = sharers.length === 0;
  card.img.hidden = !shot;
  card.idle.hidden = !!shot;
  if (shot && card.img.src !== shot) card.img.src = shot;
  if (!people.length) card.status.textContent = 'Vazia';
  else {
    const names = people.map((p) => p.name);
    const who = names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
    card.status.textContent = sharers.length ? `${sharers.map((p) => p.name).join(', ')} ao vivo · ${who}` : who;
  }
}

async function pollFixedRooms() {
  if (!fixedRooms.length || document.visibilityState !== 'visible') return;
  try {
    const data = await fetch(`${SERVER}/rooms?ids=${fixedRooms.map((r) => r.id).join(',')}`).then((r) => r.json());
    for (const { id, people } of data) {
      const card = fixedCards.get(id);
      if (card && Array.isArray(people)) updateFixedCard(card, people);
    }
  } catch {}
}

function startRoomPolling() {
  clearInterval(roomPoll);
  pollFixedRooms();
  roomPoll = setInterval(pollFixedRooms, 4_000);
}

function stopRoomPolling() {
  clearInterval(roomPoll);
  roomPoll = 0;
}

$('#newFixed').addEventListener('click', () => {
  const form = $('#fixedForm');
  form.hidden = !form.hidden;
  if (!form.hidden) $('#fixedName').focus();
});

$('#fixedForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const name = $('#fixedName').value.trim().slice(0, 32);
  if (!name) return;
  const id = randomId();
  saveFixedRoom({ id, name });
  $('#fixedName').value = '';
  $('#fixedForm').hidden = true;
  copyInvite(id, name);
});

document.addEventListener('visibilitychange', () => {
  if (roomPoll && document.visibilityState === 'visible') pollFixedRooms();
});

const PING_EVERY_MS = 20_000;
const PONG_TIMEOUT_MS = 12_000;
const STALE_PEER_MS = 40_000;
let myToken = null;
let leaving = false;
let pingSentAt = 0;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

async function loadConfig() {
  const config = await fetch(`${SERVER}/config`)
    .then((r) => r.json())
    .catch(() => {
      throw new Error('Servidor fora do ar. Tenta de novo em alguns segundos (ele pode estar acordando).');
    });
  iceServers = config.iceServers;
}

async function join() {
  await loadConfig();
  await openSocket();
}

function openSocket() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    ws = socket;
    socket.addEventListener(
      'open',
      () => {
        const resume = myId && myToken ? { id: myId, token: myToken } : undefined;
        const wantSfu = resume ? mode === 'sfu' : typeof RTCRtpSender !== 'undefined';
        socket.send(JSON.stringify({ t: 'join', room: roomId, name: myName, state: myState(), sfu: wantSfu, resume, player }));
        resolve();
      },
      { once: true },
    );
    socket.addEventListener('message', (ev) => {
      if (ws !== socket) return;
      pingSentAt = 0;
      onServerMessage(JSON.parse(ev.data));
    });
    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      ws = null;
      reject(new Error('Não foi possível conectar ao servidor.'));
      connectionLost();
    });
  });
}

function startKeepalive() {
  clearInterval(keepaliveTimer);
  pingSentAt = 0;
  keepaliveTimer = setInterval(() => {
    if (pingSentAt && Date.now() - pingSentAt > PONG_TIMEOUT_MS) {
      const dead = ws;
      ws = null;
      dead?.close();
      connectionLost();
      return;
    }
    if (!pingSentAt) {
      pingSentAt = Date.now();
      send({ t: 'ping' });
    }
  }, PING_EVERY_MS);
}

function connectionLost() {
  clearInterval(keepaliveTimer);
  if (leaving || !myId || reconnectTimer) return;
  setLinkBanner(true);
  const delay = Math.min(500 * 2 ** reconnectAttempt, 8000) + Math.random() * 500;
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(reconnect, delay);
}

async function reconnect() {
  reconnectTimer = null;
  if (leaving || ws) return;
  try {
    await loadConfig();
    for (const peer of peers.values()) {
      try {
        peer.pc?.setConfiguration({ ...peer.pc.getConfiguration(), iceServers });
      } catch {}
    }
  } catch {}
  openSocket().catch(() => {});
}

window.addEventListener('online', () => {
  if (!myId || leaving || ws) return;
  clearTimeout(reconnectTimer);
  reconnectAttempt = 0;
  reconnect();
});

function setLinkBanner(on) {
  $('#linkBanner').hidden = !on;
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function signal(to, data) {
  send({ t: 'signal', to, data });
}

function myState() {
  return { screen: screenStream?.id ?? null, watching: isWatching(), panic: !!screenStream && panic, radio: !!screenStream && shareMode === 'radio' };
}

function onServerMessage(msg) {
  switch (msg.t) {
    case 'welcome': {
      const resumed = myId !== null;
      const sameId = msg.id === myId;
      myId = msg.id;
      myToken = typeof msg.token === 'string' ? msg.token : null;
      reconnectAttempt = 0;
      setLinkBanner(false);
      startKeepalive();
      const nextMode = msg.mode === 'sfu' ? 'sfu' : 'p2p';
      if (!resumed) {
        mode = nextMode;
        if (mode === 'sfu') startSfu();
        enterRoom();
      } else {
        toast('Reconectado!', 2000);
        if (!sameId) for (const id of [...peers.keys()]) removePeer(id);
        if (mode === 'sfu' && nextMode === 'p2p') switchToP2p();
        else if (mode === 'sfu') restartSfu();
      }
      const listed = new Set();
      for (const info of msg.peers) {
        listed.add(info.id);
        upsertPeer(info);
      }
      for (const peer of peers.values()) {
        if (!listed.has(peer.id)) markStale(peer);
        else if (resumed) healPeer(peer);
      }
      updateCounters();
      break;
    }
    case 'joined': {
      const known = peers.has(msg.peer.id);
      const peer = upsertPeer(msg.peer);
      if (known) healPeer(peer);
      updateCounters();
      if (!known) toast(`${msg.peer.name} entrou na sala`, 2500);
      break;
    }
    case 'left': {
      const name = peers.get(msg.id)?.name;
      removePeer(msg.id);
      updateCounters();
      if (name) toast(`${name} saiu`, 2500);
      break;
    }
    case 'state': {
      const peer = peers.get(msg.id);
      if (!peer) break;
      const prevScreen = peer.state.screen;
      peer.state = msg.state;
      if (mode === 'p2p' && prevScreen && prevScreen !== msg.state.screen) removeRemoteTile(peer);
      if (peer.state.radio && !peer.tile && peer.lastStream?.getAudioTracks().length) showRemoteTile(peer, peer.lastStream);
      updateVeil(peer);
      renderPeople();
      break;
    }
    case 'signal': {
      const peer = peers.get(msg.from);
      if (!peer?.pc) break;
      peer.queue = peer.queue.then(() => handleSignal(peer, msg.data)).catch((err) => console.warn(err));
      break;
    }
    case 'sfu':
      sfu?.handle(msg);
      break;
    case 'mode':
      if (msg.mode === 'p2p' && mode === 'sfu') switchToP2p();
      break;
    case 'react':
      showReaction(msg.name, msg.r);
      break;
    case 'face':
      showReaction(msg.name, msg.r, msg.frames);
      break;
    case 'replay':
      playReplay(msg.target, msg.by);
      break;
    case 'poke':
      playPoke();
      shakeScreen();
      nudgeWindow();
      toast(`${msg.name} te cutucou!`, 3000);
      break;
    case 'error':
      lobbyError(msg.reason === 'full' ? 'Sala cheia (máx. 10).' : 'Dados inválidos.');
      document.querySelectorAll('#lobbyForm .btn').forEach((b) => (b.disabled = false));
      break;
    default:
      live.handle(msg);
  }
}

function enterRoom() {
  $('#lobby').hidden = true;
  $('#room').hidden = false;
  $('#roomLabel').textContent = roomName ?? roomId;
  $('#copyRoom').hidden = false;
  document.body.classList.add('in-room');
  startTintLoop();
  initReactions((r, withFace) => (withFace ? sendFace(r) : send({ t: 'react', r })), { faceAvailable: !!navigator.mediaDevices?.getUserMedia });
  if (!isNative) history.replaceState(null, '', `/sala?r=${roomId}${roomName ? `&n=${encodeURIComponent(roomName)}` : ''}`);
}

function createPeer(info) {
  const peer = {
    id: info.id,
    name: info.name,
    state: info.state,
    pc: null,
    polite: myId > info.id,
    makingOffer: false,
    ignoreOffer: false,
    queue: Promise.resolve(),
    screenTx: [],
    tile: null,
    stale: null,
    iceTimer: null,
  };
  peers.set(peer.id, peer);
  if (mode === 'p2p') attachPc(peer);
  else if (sfuStreams.has(peer.id)) showRemoteTile(peer, sfuStreams.get(peer.id));
  return peer;
}

function upsertPeer(info) {
  const peer = peers.get(info.id);
  if (!peer) return createPeer(info);
  clearTimeout(peer.stale);
  peer.stale = null;
  peer.name = info.name;
  const prevScreen = peer.state.screen;
  peer.state = info.state;
  if (mode === 'p2p' && prevScreen && prevScreen !== info.state.screen) removeRemoteTile(peer);
  updateVeil(peer);
  return peer;
}

function markStale(peer) {
  if (peer.stale) return;
  peer.stale = setTimeout(() => {
    if (peers.get(peer.id) !== peer) return;
    removePeer(peer.id);
    updateCounters();
  }, STALE_PEER_MS);
}

function healPeer(peer) {
  const { pc } = peer;
  if (!pc || pc.signalingState === 'closed') return;
  if (pc.signalingState === 'have-local-offer' && pc.localDescription) {
    signal(peer.id, { description: pc.localDescription });
  } else if (pc.remoteDescription && pc.connectionState !== 'connected') {
    pc.restartIce();
  }
}

const sfuStreams = new Map();

function startSfu() {
  sfu = createSfu({
    send,
    iceServers,
    onStream(owner, stream) {
      sfuStreams.set(owner, stream);
      const peer = peers.get(owner);
      if (peer) showRemoteTile(peer, stream);
    },
    onStreamGone(owner) {
      sfuStreams.delete(owner);
      const peer = peers.get(owner);
      if (peer) removeRemoteTile(peer);
    },
    onState() {
      for (const peer of peers.values()) updateTileStatus(peer);
    },
  });
}

async function restartSfu() {
  sfu?.close();
  sfuStreams.clear();
  for (const peer of peers.values()) removeRemoteTile(peer);
  startSfu();
  if (screenStream) await sfu.publish(screenStream, QUALITIES[qualityKey], codecPrefs).catch((err) => console.warn(err));
}

function switchToP2p() {
  mode = 'p2p';
  sfu?.close();
  sfu = null;
  sfuStreams.clear();
  for (const peer of peers.values()) {
    removeRemoteTile(peer);
    attachPc(peer);
  }
}

function attachPc(peer) {
  const pc = new RTCPeerConnection({ iceServers });
  peer.pc = pc;

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      signal(peer.id, { description: pc.localDescription });
    } catch (err) {
      console.warn(err);
    } finally {
      peer.makingOffer = false;
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) signal(peer.id, { candidate });
  };

  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] ?? new MediaStream([track]);
    peer.lastStream = stream;
    if (track.kind === 'video' || peer.state.radio) showRemoteTile(peer, stream);
  };

  pc.onconnectionstatechange = () => {
    clearTimeout(peer.iceTimer);
    if (pc.connectionState === 'failed') pc.restartIce();
    else if (pc.connectionState === 'disconnected') {
      peer.iceTimer = setTimeout(() => {
        if (pc.connectionState === 'disconnected') pc.restartIce();
      }, 4000);
    }
    updateTileStatus(peer);
  };

  if (screenStream) addScreenTo(peer);
}

async function handleSignal(peer, { description, candidate }) {
  const { pc } = peer;
  if (description) {
    const collision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) return;
    await pc.setRemoteDescription(description);
    if (description.type === 'offer') {
      await pc.setLocalDescription();
      signal(peer.id, { description: pc.localDescription });
    }
  } else if (candidate) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      if (!peer.ignoreOffer) throw err;
    }
  }
}

function removePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  clearTimeout(peer.stale);
  clearTimeout(peer.iceTimer);
  peer.pc?.close();
  removeRemoteTile(peer);
  peers.delete(id);
}

function showRemoteTile(peer, stream) {
  if (peer.tile?.stream === stream) return;
  removeRemoteTile(peer);
  peer.tile = makeTile(peer.name, stream, false, peer.id);
  updateTileStatus(peer);
  updateVeil(peer);
  setTimeout(() => {
    if (peer.tile?.stream === stream && (peer.pc?.connectionState ?? sfu?.state) !== 'connected') {
      peer.tile.status.textContent = 'Sem conexão. Desligue VPN/proxy e tente de novo.';
    }
  }, 15_000);
  stream.addEventListener('removetrack', () => {
    if (peer.tile?.stream !== stream) return;
    if (stream.getVideoTracks().length === 0 && !(peer.state.radio && stream.getAudioTracks().length)) removeRemoteTile(peer);
  });
}

function updateTileStatus(peer) {
  if (!peer.tile) return;
  const state = peer.pc ? peer.pc.connectionState : sfu?.state ?? 'new';
  const { status, statusText } = peer.tile;
  status.hidden = state === 'connected';
  status.classList.toggle('failed', state === 'failed');
  if (state === 'failed') statusText.textContent = 'Falha na conexão. Desligue VPN/proxy e tente de novo.';
  else if (state !== 'connected') statusText.textContent = 'Conectando…';
}

function removeRemoteTile(peer) {
  if (!peer.tile) return;
  destroyTile(peer.tile);
  peer.tile = null;
}

function makeTile(label, stream, isLocal, owner) {
  const el = document.createElement('div');
  const radio = stream.getVideoTracks().length === 0;
  el.className = radio ? 'tile radio' : 'tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = isLocal;
  video.srcObject = stream;

  const status = document.createElement('div');
  status.className = 'tile-status';
  status.hidden = true;
  status.append(eyes({ w: 10, h: 16, gap: 10, mood: 'busy' }));
  const statusText = document.createElement('span');
  status.append(statusText);

  const bar = document.createElement('div');
  bar.className = 'tile-bar';

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = isLocal ? `${label} (você)` : label;
  bar.append(name);

  if (!isLocal) {
    const wrap = document.createElement('label');
    wrap.className = 'vol';
    wrap.title = 'Volume';
    wrap.innerHTML = ICONS.volume;
    const vol = document.createElement('input');
    vol.type = 'range';
    vol.min = '0';
    vol.max = '1';
    vol.step = '0.05';
    vol.value = '1';
    vol.addEventListener('input', () => {
      video.volume = Number(vol.value);
      vol.style.setProperty('--v', vol.value);
    });
    wrap.append(vol);
    bar.append(wrap);
  }

  const tile = { el, video, stream, status, statusText, owner, isLocal, radio, buffer: null, label };

  if (!radio && recordingSupported) {
    tile.buffer = new StreamBuffer(stream, { bitrate: isLocal ? 2_500_000 : 4_000_000 });
    bar.append(
      tileButton(ICONS.rewind, 'Voltar a transmissão', () => openDvr(tile)),
      tileButton(ICONS.replay, 'Replay pra todo mundo (Ctrl+Alt+R)', () => requestReplay(tile)),
      tileButton(ICONS.scissors, 'Clipar os últimos 30s (Ctrl+Alt+C)', () => saveClip(tile)),
    );
  }

  const fs = document.createElement('button');
  fs.type = 'button';
  fs.className = 'icon-btn';
  fs.innerHTML = ICONS.fullscreen;
  fs.title = 'Tela cheia';
  bar.append(fs);

  const veil = document.createElement('div');
  veil.className = 'tile-veil';
  veil.hidden = true;
  veil.append(eyes({ w: 12, h: 18, gap: 12, mood: 'shut', color: 'rgba(255,255,255,.7)' }), document.createElement('span'));
  tile.veil = veil;

  el.append(video, status, veil, bar);
  if (radio) el.insertBefore(radioArt(label), status);
  $('#stage').append(el);

  video.addEventListener('click', () => toggleFocus(tile));
  video.addEventListener('dblclick', () => fullscreen(el));
  fs.addEventListener('click', () => fullscreen(el));
  video.play().catch(() => {});
  updateStage();
  return tile;
}

function destroyTile(tile) {
  if (focusedTile === tile) focusedTile = null;
  tile.buffer?.close();
  tile.video.srcObject = null;
  tile.el.remove();
  updateStage();
}

function toggleFocus(tile) {
  focusedTile?.el.classList.remove('focused');
  focusedTile = focusedTile === tile ? null : tile;
  focusedTile?.el.classList.add('focused');
  updateStage();
}

function fullscreen(el) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else el.requestFullscreen().catch(() => {});
}

function updateStage() {
  const stage = $('#stage');
  const tiles = allTiles();
  const duelTiles = duel ? duel.map((id) => tiles.find((t) => t.owner === id) ?? null) : null;
  const duelOn = !!duelTiles?.every(Boolean);
  stage.classList.toggle('duel', duelOn);
  for (const tile of tiles) {
    tile.el.classList.toggle('duel-a', duelOn && tile === duelTiles[0]);
    tile.el.classList.toggle('duel-b', duelOn && tile === duelTiles[1]);
  }
  let vs = $('#duelVs');
  if (duelOn && !vs) {
    vs = document.createElement('span');
    vs.id = 'duelVs';
    vs.className = 'duel-vs';
    vs.textContent = 'VS';
    stage.append(vs);
  } else if (!duelOn) vs?.remove();
  stage.classList.toggle('has-focus', !!focusedTile && !duelOn);
  $('#emptyStage').hidden = stage.querySelector('.tile') !== null;
}

function allTiles() {
  return [localTile, ...[...peers.values()].map((p) => p.tile)].filter(Boolean);
}

function tileButton(svg, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn';
  btn.innerHTML = svg;
  btn.title = title;
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

function radioArt(label) {
  const art = document.createElement('div');
  art.className = 'radio-art';
  const bars = document.createElement('span');
  bars.className = 'eq';
  for (let i = 0; i < 5; i++) bars.append(document.createElement('i'));
  const title = document.createElement('strong');
  title.textContent = label;
  const tag = document.createElement('span');
  tag.className = 'people-tag';
  tag.textContent = 'RÁDIO';
  art.append(eyes({ w: 14, h: 22, gap: 14, mood: 'look' }), bars, title, tag);
  return art;
}

function updateVeil(peer) {
  const tile = peer.tile;
  if (!tile?.veil) return;
  tile.veil.hidden = !peer.state.panic;
  tile.veil.lastChild.textContent = `${peer.name} escondeu a tela`;
}

function targetTile() {
  if (focusedTile) return focusedTile;
  const remote = [...peers.values()].map((p) => p.tile).find((t) => t && !t.radio);
  return remote ?? (localTile && !localTile.radio ? localTile : null);
}

function requestReplay(tile) {
  if (!tile) return toast('Ninguém transmitindo pra dar replay.', 2500);
  if ((tile.buffer?.seconds ?? 0) < 3) return toast('Ainda gravando… espera uns segundos.', 2500);
  send({ t: 'replay', target: tile.isLocal ? myId : tile.owner });
}

function tileFor(ownerId) {
  if (ownerId === myId) return localTile;
  return peers.get(ownerId)?.tile ?? null;
}

function playReplay(ownerId, by) {
  const tile = tileFor(ownerId);
  const clip = tile?.buffer?.exportClip(10);
  if (!clip) return;
  playOverlay(tile, clip.blob, { label: `REPLAY · ${by}`, rate: 0.5 });
}

function openDvr(tile) {
  const clip = tile.buffer?.exportClip(75);
  if (!clip || clip.seconds < 3) return toast('Ainda gravando… espera uns segundos.', 2500);
  playOverlay(tile, clip.blob, { label: `VOLTANDO ${Math.round(clip.seconds)}s`, controls: true, startFromEnd: 15 });
}

function snapshot(video, width = 480) {
  return new Promise((resolve) => {
    if (!video.videoWidth) return resolve(null);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.round((width * video.videoHeight) / video.videoWidth);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(resolve, 'image/jpeg', 0.8);
  });
}

async function saveClip(tile) {
  if (!tile) return toast('Ninguém transmitindo pra clipar.', 2500);
  const clip = tile.buffer?.exportClip(30);
  if (!clip || clip.seconds < 2) return toast('Ainda gravando… espera uns segundos.', 2500);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const who = (tile.label ?? 'tela').normalize('NFD').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) || 'tela';
  const name = `${stamp}-${who}`;
  try {
    if (clipsAvailable) {
      await saveClipFile(name, 'mp4', clip.blob);
      const thumb = await snapshot(tile.video);
      if (thumb) await saveClipFile(name, 'jpg', thumb);
      toast(`✂ Clipe de ${Math.round(clip.seconds)}s salvo! Veja em Clipes.`, 3000);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(clip.blob);
      a.download = `telinha-${name}.mp4`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      toast(`✂ Clipe de ${Math.round(clip.seconds)}s baixado.`, 3000);
    }
  } catch (err) {
    toast(`Não deu pra salvar o clipe: ${err}`, 5000);
  }
}

async function captureFace() {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240, facingMode: 'user' }, audio: false });
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 350));
    const size = 150;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const frames = [];
    for (let i = 0; i < 6; i++) {
      const side = Math.min(video.videoWidth, video.videoHeight);
      ctx.save();
      ctx.translate(size, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
      ctx.restore();
      frames.push(canvas.toDataURL('image/jpeg', 0.7));
      await new Promise((r) => setTimeout(r, 140));
    }
    let total = frames.reduce((n, f) => n + f.length, 0);
    while (total > 54_000 && frames.length > 2) {
      frames.splice(1, 1);
      total = frames.reduce((n, f) => n + f.length, 0);
    }
    return frames;
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

async function sendFace(r) {
  try {
    const frames = await captureFace();
    showReaction('Você', r, frames);
    send({ t: 'face', r, frames });
  } catch {
    toast('Sem acesso à câmera. Mandando a reação normal.', 2500);
    showReaction('Você', r);
    send({ t: 'react', r });
  }
}

function setPanic(on) {
  if (!screenStream) on = false;
  panic = on;
  for (const track of screenStream?.getVideoTracks() ?? []) track.enabled = !on;
  $('#panicBtn').classList.toggle('on', on);
  if (localTile?.veil) {
    localTile.veil.hidden = !on;
    localTile.veil.lastChild.textContent = 'Sua tela está escondida pra galera';
  }
  send({ t: 'state', state: myState() });
  if (screenStream) toast(on ? '🙈 Tela escondida. Ninguém está vendo.' : '👀 Tela de volta.', 1800);
}

function renderQualityChips() {
  const box = $('#qualityChips');
  box.replaceChildren(
    ...Object.entries(QUALITIES).map(([key, q]) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip${key === qualityKey ? ' selected' : ''}`;
      chip.textContent = q.label;
      chip.addEventListener('click', () => {
        qualityKey = key;
        storage.set('quality', key);
        renderQualityChips();
        applyQuality();
      });
      return chip;
    }),
  );
  updateUploadHint();
}

function updateUploadHint() {
  const viewers = peers.size;
  const mbps = (QUALITIES[qualityKey].bitrate * viewers) / 1_000_000;
  const hint = $('#uploadHint');
  hint.textContent = viewers
    ? `Upload necessário: ~${mbps.toFixed(1)} Mbps pra ${viewers} ${viewers === 1 ? 'pessoa' : 'pessoas'}`
    : 'Ninguém na sala ainda. O upload depende de quantas pessoas assistem.';
  hint.classList.toggle('warn', mbps > 40);
}

function audioOption({ key, title, subtitle, mono = false, badge, choice }) {
  const label = document.createElement('label');
  const selected = JSON.stringify(choice) === JSON.stringify(audioChoice);
  label.className = `option${selected ? ' selected' : ''}`;
  label.dataset.key = key;

  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'audio';
  input.checked = selected;

  const radio = document.createElement('span');
  radio.className = 'radio';

  const text = document.createElement('span');
  text.className = 'label';
  const b = document.createElement('b');
  b.textContent = title;
  text.append(b);
  if (subtitle) {
    const small = document.createElement('small');
    if (mono) small.className = 'mono';
    small.textContent = subtitle;
    text.append(small);
  }

  label.append(input, radio, text);
  if (badge) {
    const tag = document.createElement('span');
    tag.className = 'badge';
    tag.textContent = badge;
    label.append(tag);
  }
  label.addEventListener('click', (ev) => {
    ev.preventDefault();
    audioChoice = choice;
    if (isNative) storage.set('audioMode', choice.kind);
    renderAudioOptions();
  });
  return label;
}

function appCheck(app, list, removing) {
  const checked = list.has(app.name);
  const label = document.createElement('label');
  label.className = `option check${checked ? ' selected' : ''}${checked && removing ? ' removed' : ''}`;
  const box = document.createElement('span');
  box.className = 'box';
  box.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const text = document.createElement('span');
  text.className = 'label';
  const b = document.createElement('b');
  b.textContent = app.name;
  const small = document.createElement('small');
  small.className = 'mono';
  small.textContent = checked && removing ? 'fora da transmissão' : `PID ${app.pid}`;
  text.append(b, small);
  label.append(box, text);
  if (app.active) {
    const tag = document.createElement('span');
    tag.className = 'badge';
    tag.textContent = 'TOCANDO';
    label.append(tag);
  }
  label.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (checked) list.delete(app.name);
    else list.add(app.name);
    storage.set(removing ? 'audioExclude' : 'audioInclude', JSON.stringify([...list]));
    renderAudioOptions();
  });
  return label;
}

function chosenApps() {
  return audioApps.filter((a) => includedNames.has(a.name));
}

function renderAudioOptions() {
  const box = $('#audioOptions');
  const items = [];
  if (isNative) {
    const removed = audioApps.filter((a) => excludedNames.has(a.name)).map((a) => a.name);
    const picked = chosenApps().map((a) => a.name);
    items.push(audioOption({
      key: 'system',
      title: 'Todo o som do PC',
      subtitle: removed.length ? `Menos o Telinha, ${removed.join(', ')}` : 'Menos o próprio Telinha, então não dá eco',
      choice: { kind: 'system' },
    }));
    items.push(audioOption({
      key: 'apps',
      title: 'Só os apps que eu escolher',
      subtitle: picked.length ? picked.join(' + ') : 'Marque um ou mais apps abaixo',
      choice: { kind: 'apps' },
    }));
    items.push(audioOption({ key: 'none', title: 'Sem áudio', subtitle: 'Só a imagem', choice: { kind: 'none' } }));
    if (audioChoice.kind === 'system' || audioChoice.kind === 'apps') {
      const removing = audioChoice.kind === 'system';
      const group = document.createElement('div');
      group.className = 'options-group';
      group.textContent = removing ? 'Tirar do som' : 'Incluir no som';
      items.push(group);
      if (audioApps.length) {
        for (const app of audioApps) items.push(appCheck(app, removing ? excludedNames : includedNames, removing));
      } else {
        const empty = document.createElement('div');
        empty.className = 'options-empty';
        empty.textContent = 'Nenhum app tocando som agora. Abra o jogo ou vídeo e clique em Atualizar.';
        items.push(empty);
      }
    }
  } else {
    items.push(audioOption({ key: 'browser', title: 'Som do navegador', subtitle: 'Marque “Compartilhar áudio” na janela de escolha', choice: { kind: 'browser' } }));
    items.push(audioOption({ key: 'none', title: 'Sem áudio', subtitle: 'Só a imagem', choice: { kind: 'none' } }));
  }
  box.replaceChildren(...items);
  const submit = $('#shareSheet button[type=submit]');
  const blocked = audioChoice.kind === 'apps' && chosenApps().length === 0;
  submit.disabled = blocked;
  submit.title = blocked ? 'Marque pelo menos um app' : '';
}

async function refreshAudioApps() {
  if (!isNative) return;
  try {
    audioApps = await listAudioApps();
  } catch (err) {
    audioApps = [];
    toast(`Não deu pra listar os apps: ${err}`);
  }
  renderAudioOptions();
}

function openSheet() {
  renderQualityChips();
  renderAudioOptions();
  $('#refreshApps').hidden = !isNative;
  const backdrop = $('#sheetBackdrop');
  backdrop.classList.remove('closing');
  backdrop.hidden = false;
  refreshAudioApps();
}

function closeSheet() {
  const backdrop = $('#sheetBackdrop');
  if (backdrop.hidden) return;
  backdrop.classList.add('closing');
  setTimeout(() => {
    backdrop.hidden = true;
    backdrop.classList.remove('closing');
  }, 200);
}

$('#refreshApps').addEventListener('click', refreshAudioApps);
$('#cancelShare').addEventListener('click', closeSheet);
$('#sheetBackdrop').addEventListener('click', (ev) => {
  if (ev.target === ev.currentTarget) closeSheet();
});
$('#shareSheet').addEventListener('submit', (ev) => {
  ev.preventDefault();
  closeSheet();
  startShare();
});

function nativeAudioSource() {
  return audioChoice.kind === 'apps'
    ? { kind: 'apps', pids: chosenApps().map((a) => a.pid) }
    : { kind: 'system', exclude: audioApps.filter((a) => excludedNames.has(a.name)).map((a) => a.pid), excludeNames: [...excludedNames] };
}

async function startRadio() {
  if (audioChoice.kind === 'none') return toast('Pra rádio, escolha de onde vem o áudio.', 3500);
  try {
    nativeAudio = await startNativeAudio(nativeAudioSource());
  } catch (err) {
    nativeAudio = null;
    return toast(`Não deu pra capturar o áudio (${err}).`, 6000);
  }
  displayStream = null;
  screenStream = new MediaStream([nativeAudio.track]);
  send({ t: 'state', state: myState() });
  for (const peer of peers.values()) addScreenTo(peer);
  localTile = makeTile(myName, screenStream, true, myId);
  $('#shareLabel').textContent = 'Parar rádio';
  $('#share').classList.add('active');
  $('#panicBtn').hidden = true;
  updateCounters();
}

async function startShare() {
  if (isNative && shareMode === 'radio') return startRadio();
  const q = QUALITIES[qualityKey];
  const wantsBrowserAudio = !isNative && audioChoice.kind === 'browser';
  let display;
  try {
    display = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: q.fps, max: q.fps }, height: { ideal: q.height, max: q.height } },
      audio: wantsBrowserAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      systemAudio: 'include',
      surfaceSwitching: 'include',
    });
  } catch {
    return;
  }

  const [video] = display.getVideoTracks();
  video.contentHint = 'motion';
  video.addEventListener('ended', stopShare, { once: true });

  let audioTracks = display.getAudioTracks();
  if (isNative && audioChoice.kind !== 'none') {
    try {
      nativeAudio = await startNativeAudio(nativeAudioSource());
      audioTracks = [nativeAudio.track];
    } catch (err) {
      nativeAudio = null;
      toast(`Áudio indisponível (${err}). Transmitindo só a imagem.`, 7000);
    }
  } else if (wantsBrowserAudio && !audioTracks.length) {
    toast('O navegador não mandou áudio. Escolha "Tela inteira" e marque "Compartilhar áudio".', 7000);
  }

  displayStream = display;
  screenStream = new MediaStream([video, ...audioTracks]);
  send({ t: 'state', state: myState() });
  await hardwareCodecPrefs();
  if (sfu) await sfu.publish(screenStream, QUALITIES[qualityKey], codecPrefs);
  for (const peer of peers.values()) addScreenTo(peer);

  localTile = makeTile(myName, screenStream, true, myId);
  startShareStats(localTile);
  stopThumbs?.();
  stopThumbs = startThumbs(() => (panic ? null : localTile?.video), (data) => send({ t: 'thumb', data }));
  $('#shareLabel').textContent = 'Parar';
  $('#share').classList.add('active');
  $('#panicBtn').hidden = false;
  updateCounters();
}

function addScreenTo(peer) {
  if (!screenStream || !peer.pc) return;
  const q = QUALITIES[qualityKey];
  peer.screenTx = screenStream.getTracks().map((track) => {
    const tx = peer.pc.addTransceiver(track, {
      direction: 'sendonly',
      streams: [screenStream],
      ...(track.kind === 'video' && { sendEncodings: [{ maxBitrate: q.bitrate, maxFramerate: q.fps }] }),
    });
    if (track.kind === 'video' && codecPrefs?.length) {
      try { tx.setCodecPreferences(codecPrefs); } catch {}
    }
    return tx;
  });
}

let codecEfficient = new Set();
let statsTimer = 0;
let lastBytes = 0;
let lastStatsAt = 0;

const CODEC_NAMES = { 'video/H264': 'H.264', 'video/AV1': 'AV1', 'video/VP9': 'VP9', 'video/VP8': 'VP8' };
const LIMITS = { cpu: 'processador no limite', bandwidth: 'internet no limite' };

function videoSenders() {
  const list = [...peers.values()].flatMap((p) => p.screenTx.map((tx) => tx.sender));
  return [...list, ...(sfu?.videoSenders() ?? [])].filter((s) => s.track?.kind === 'video');
}

function startShareStats(tile) {
  const box = document.createElement('div');
  box.className = 'share-stats';
  tile.el.append(box);
  lastBytes = 0;
  lastStatsAt = 0;
  clearInterval(statsTimer);
  const tick = async () => {
    if (!screenStream || !box.isConnected) return clearInterval(statsTimer);
    const reports = await Promise.all(videoSenders().map((s) => s.getStats().catch(() => null)));
    let codec = '';
    let hw = null;
    let fps = Infinity;
    let height = 0;
    let bytes = 0;
    let limit = '';
    let streams = 0;
    for (const report of reports) {
      report?.forEach((st) => {
        if (st.type !== 'outbound-rtp' || st.kind !== 'video') return;
        streams++;
        bytes += st.bytesSent ?? 0;
        if (st.framesPerSecond != null) fps = Math.min(fps, st.framesPerSecond);
        height = Math.max(height, st.frameHeight ?? 0);
        if (st.qualityLimitationReason && st.qualityLimitationReason !== 'none') limit = st.qualityLimitationReason;
        const c = report.get(st.codecId);
        if (c) codec = c.mimeType;
        if (st.powerEfficientEncoder != null) hw = st.powerEfficientEncoder;
        else if (/MediaFoundation|Nvenc|Amf|Qsv|VideoToolbox|VAAPI|V4L2/i.test(st.encoderImplementation ?? '')) hw = true;
      });
    }
    const now = performance.now();
    const mbps = lastStatsAt ? ((bytes - lastBytes) * 8) / ((now - lastStatsAt) * 1000) : 0;
    lastBytes = bytes;
    lastStatsAt = now;
    if (hw === null && codec) hw = codecEfficient.has(codec);
    const viewers = peers.size;
    const chips = [];
    if (!streams) {
      chips.push(['', viewers ? 'Conectando…' : 'Ninguém assistindo ainda']);
    } else {
      chips.push(['', CODEC_NAMES[codec] ?? codec.replace('video/', '')]);
      chips.push([hw ? 'ok' : 'warn', hw ? 'placa de vídeo' : 'processador']);
      if (Number.isFinite(fps)) chips.push([fps < (QUALITIES[qualityKey].fps * 0.75) ? 'warn' : '', `${Math.round(fps)} fps`]);
      if (height) chips.push(['', `${height}p`]);
      if (mbps > 0) chips.push(['', `${mbps.toFixed(1)} Mbps`]);
      chips.push(['', `${viewers} assistindo`]);
      if (limit) chips.push(['warn', LIMITS[limit] ?? limit]);
    }
    box.replaceChildren(
      ...chips.map(([cls, text]) => {
        const span = document.createElement('span');
        if (cls) span.className = cls;
        span.textContent = text;
        return span;
      }),
    );
  };
  statsTimer = setInterval(tick, 1000);
  tick();
}

let codecPrefs = null;

async function hardwareCodecPrefs() {
  if (codecPrefs) return codecPrefs;
  const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs ?? [];
  const efficient = new Set();
  for (const mime of ['video/H264', 'video/AV1', 'video/VP9']) {
    try {
      const info = await navigator.mediaCapabilities.encodingInfo({
        type: 'webrtc',
        video: { contentType: mime, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 60 },
      });
      if (info.supported && info.powerEfficient) efficient.add(mime);
    } catch {}
  }
  codecEfficient = efficient;
  const rank = ({ mimeType: m, sdpFmtpLine: f = '' }) => {
    const base = efficient.has(m) ? 0 : 10;
    const order = { 'video/H264': 0, 'video/AV1': 1, 'video/VP9': 2, 'video/VP8': 3 }[m] ?? 50;
    const h264Mode = m === 'video/H264' && !f.includes('packetization-mode=1') ? 0.5 : 0;
    return (order === 50 ? 100 : base + order) + h264Mode;
  };
  codecPrefs = caps.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(({ c }) => c);
  return codecPrefs;
}

function stopShare() {
  if (!screenStream) return;
  for (const track of screenStream.getTracks()) track.stop();
  for (const track of displayStream?.getTracks() ?? []) track.stop();
  nativeAudio?.stop();
  nativeAudio = null;
  displayStream = null;
  for (const peer of peers.values()) {
    for (const tx of peer.screenTx) {
      try { tx.stop(); } catch {}
    }
    peer.screenTx = [];
  }
  sfu?.unpublish();
  stopThumbs?.();
  stopThumbs = null;
  screenStream = null;
  panic = false;
  $('#panicBtn').hidden = true;
  $('#panicBtn').classList.remove('on');
  send({ t: 'state', state: myState() });
  clearInterval(statsTimer);
  if (localTile) destroyTile(localTile);
  localTile = null;
  $('#shareLabel').textContent = 'Compartilhar tela';
  $('#share').classList.remove('active');
  updateCounters();
}

async function applyQuality() {
  updateUploadHint();
  if (!screenStream) return;
  const q = QUALITIES[qualityKey];
  const [video] = screenStream.getVideoTracks();
  await video?.applyConstraints({ frameRate: { ideal: q.fps, max: q.fps }, height: { ideal: q.height, max: q.height } }).catch(() => {});
  await sfu?.setQuality(q);
  for (const peer of peers.values()) {
    for (const tx of peer.screenTx) {
      if (tx.sender.track?.kind !== 'video') continue;
      const params = tx.sender.getParameters();
      if (!params.encodings?.length) continue;
      params.encodings[0].maxBitrate = q.bitrate;
      params.encodings[0].maxFramerate = q.fps;
      await tx.sender.setParameters(params).catch(() => {});
    }
  }
}

function updateCounters() {
  $('#peopleCount').textContent = `${peers.size + 1}/10`;
  renderPeople();
  updateUploadHint();
}

function renderPeople() {
  const anyoneSharing = !!screenStream || [...peers.values()].some((p) => p.state.screen);
  const rows = [
    { id: null, name: myName, you: true, sharing: !!screenStream, watching: isWatching() },
    ...[...peers.values()].map((p) => ({ id: p.id, name: p.name, you: false, sharing: !!p.state.screen, watching: p.state.watching !== false })),
  ];
  $('#peopleList').replaceChildren(
    ...rows.map(({ id, name, you, sharing, watching }) => {
      const li = document.createElement('li');
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.textContent = (name.trim()[0] ?? '?').toUpperCase();
      avatar.style.background = toneFor(name);
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = name;
      if (you) {
        const tag = document.createElement('span');
        tag.className = 'you';
        tag.textContent = ' (você)';
        who.append(tag);
      }
      li.append(avatar, who);
      if (sharing) {
        const tag = document.createElement('span');
        tag.className = 'people-tag';
        tag.textContent = 'AO VIVO';
        li.append(tag);
      } else if (anyoneSharing) {
        const look = eyes({ w: 4, h: 7, gap: 3, mood: watching ? 'look' : 'shut', color: watching ? '#f5f5f6' : 'rgba(255,255,255,.35)' });
        look.classList.add('watch-eyes');
        look.title = watching ? 'Olhando' : 'Não está olhando';
        li.append(look);
      }
      if (!you) {
        const poke = document.createElement('button');
        poke.type = 'button';
        poke.className = 'poke-btn';
        poke.title = `Cutucar ${name}`;
        poke.innerHTML = ICONS.poke;
        poke.addEventListener('click', () => {
          if (poke.classList.contains('sent')) return;
          send({ t: 'poke', to: id });
          poke.classList.add('sent');
          setTimeout(() => poke.classList.remove('sent'), 3000);
          toast(`Você cutucou ${name}`, 1800);
        });
        li.append(poke);
      }
      return li;
    }),
  );
}

$('#viewers').addEventListener('click', (ev) => {
  ev.stopPropagation();
  const list = $('#peopleList');
  list.hidden = !list.hidden;
  $('#viewers').setAttribute('aria-expanded', String(!list.hidden));
});

document.addEventListener('click', (ev) => {
  const list = $('#peopleList');
  if (!list.hidden && !list.contains(ev.target)) {
    list.hidden = true;
    $('#viewers').setAttribute('aria-expanded', 'false');
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') closeSheet();
});

$('#share').addEventListener('click', () => (screenStream ? stopShare() : openSheet()));

$('#copyLink').addEventListener('click', async () => {
  const link = inviteLink(roomId, roomName);
  try {
    await navigator.clipboard.writeText(link);
    toast('Link copiado! Quem não tem o app entra pelo navegador ou baixa em telinha-xp0y.onrender.com/download', 4500);
  } catch {
    toast(link, 8000);
  }
});

$('#leave').addEventListener('click', () => {
  leaving = true;
  stopShare();
  send({ t: 'leave' });
  for (const id of [...peers.keys()]) removePeer(id);
  myId = null;
  ws?.close();
  location.reload();
});

window.addEventListener('beforeunload', () => {
  leaving = true;
  send({ t: 'leave' });
  ws?.close();
});

const ICONS = {
  rewind: '<svg viewBox="0 0 24 24"><path d="M11 19 2 12l9-7v14zM22 19l-9-7 9-7v14z"/></svg>',
  replay: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="m10 9 5 3-5 3z"/></svg>',
  scissors: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>',
  invite: '<svg viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
  poke: '<svg viewBox="0 0 24 24"><path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V10m0-1.5a1.5 1.5 0 0 1 3 0V11m0-1a1.5 1.5 0 0 1 3 0v4.5a6.5 6.5 0 0 1-6.5 6.5h-.9a6 6 0 0 1-4.6-2.2L4 16a1.6 1.6 0 0 1 2.4-2L9 16"/></svg>',
  volume: '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
};

const TONES = ['#f5f5f6', '#ff9b52', '#ff5fa8', '#47e08a', '#ffdcc6', '#7cc4ff', '#ff5f6d'];

function toneFor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return TONES[h % TONES.length];
}

function eyes({ w, h, gap, mood = 'look', color = '#f5f5f6' }) {
  const root = document.createElement('span');
  root.className = `eyes eyes-${mood}`;
  root.style.cssText = `--ew:${w}px;--eh:${h}px;--eg:${gap}px;--ec:${color};--amp:${Math.max(1.5, w * 0.35)}px`;
  const inner = document.createElement('span');
  inner.className = 'eyes-in';
  inner.append(document.createElement('i'), document.createElement('i'));
  for (const i of inner.children) i.className = 'eye';
  root.append(inner);
  return root;
}

const DEFAULT_TINT = [124, 196, 255];
const tintCanvas = document.createElement('canvas');
tintCanvas.width = tintCanvas.height = 12;
const tintCtx = tintCanvas.getContext('2d', { willReadFrequently: true });
let tintTimer = 0;

function startTintLoop() {
  if (tintTimer) return;
  tintTimer = setInterval(updateTint, 1200);
}

function updateTint() {
  const video = (focusedTile ?? localTile ?? [...peers.values()].find((p) => p.tile)?.tile)?.video;
  let rgb = DEFAULT_TINT;
  if (video && video.readyState >= 2 && video.videoWidth) {
    try {
      tintCtx.drawImage(video, 0, 0, 12, 12);
      rgb = vivid(averageColor(tintCtx.getImageData(0, 0, 12, 12).data));
    } catch {}
  }
  document.documentElement.style.setProperty('--tint', `rgb(${rgb.join(',')})`);
}

function averageColor(data) {
  let r = 0, g = 0, b = 0, wsum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const max = Math.max(data[i], data[i + 1], data[i + 2]);
    const min = Math.min(data[i], data[i + 1], data[i + 2]);
    const w = 0.15 + (max - min) / 255;
    r += data[i] * w; g += data[i + 1] * w; b += data[i + 2] * w; wsum += w;
  }
  return [r / wsum, g / wsum, b / wsum];
}

function vivid([r, g, b]) {
  const max = Math.max(r, g, b, 1);
  const min = Math.min(r, g, b);
  if (max - min < 18) return DEFAULT_TINT;
  const scale = 235 / max;
  const mid = (r + g + b) / 3;
  return [r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, (mid + (c - mid) * 1.6) * scale))));
}

(() => {
  const lobby = $('#lobby');
  const hero = lobby.querySelector('.hero-eyes .eyes-in');
  if (!hero) return;
  let idle = 0;
  lobby.addEventListener('pointermove', (ev) => {
    const r = hero.getBoundingClientRect();
    const dx = ev.clientX - (r.left + r.width / 2);
    const dy = ev.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, d / 260);
    hero.classList.add('follow');
    hero.style.transform = `translate(${(dx / d) * 7 * k}px, ${(dy / d) * 5 * k}px)`;
    clearTimeout(idle);
    idle = setTimeout(() => {
      hero.style.transform = '';
      hero.classList.remove('follow');
    }, 2200);
  });
})();

async function setupUpdates() {
  const version = await appVersion();
  if (version) {
    $('#version').textContent = `v${version}`;
    $('#headerVersion').textContent = `v${version}`;
  }
  const update = await checkUpdate();
  if (!update) return;
  const btn = $('#updateBtn');
  const label = $('#updateLabel');
  label.innerHTML = `Atualizar <span class="mono">v${update.version}</span>`;
  btn.hidden = false;
  btn.addEventListener('click', async () => {
    if (screenStream && !confirmLeave()) return;
    btn.disabled = true;
    label.textContent = 'Baixando…';
    try {
      await installUpdate(update, (pct) => (label.textContent = `Baixando ${pct}%`));
    } catch (err) {
      btn.disabled = false;
      label.innerHTML = `Atualizar <span class="mono">v${update.version}</span>`;
      toast(`Não deu pra atualizar: ${err}`);
    }
  }, { once: false });
}

function confirmLeave() {
  toast('Pare de transmitir antes de atualizar.', 3500);
  return false;
}

hardwareCodecPrefs();

let copyRoomTimer = 0;
$('#copyRoom').addEventListener('click', async () => {
  const btn = $('#copyRoom');
  try {
    await navigator.clipboard.writeText(roomName ? inviteLink(roomId, roomName) : roomId);
    btn.classList.add('copied');
    clearTimeout(copyRoomTimer);
    copyRoomTimer = setTimeout(() => btn.classList.remove('copied'), 1600);
    toast(roomName ? 'Convite da sala copiado' : 'Código da sala copiado', 2000);
  } catch {
    toast(`Código da sala: ${roomId}`, 6000);
  }
});

renderFixedRooms();
startRoomPolling();

function setupFun() {
  const pop = $('#funPop');
  const btn = $('#funBtn');
  const tabs = [...pop.querySelectorAll('.fun-tabs button')];
  const show = (name) => {
    for (const tab of tabs) tab.classList.toggle('on', tab.dataset.tab === name);
    for (const pane of pop.querySelectorAll('.fun-pane')) pane.hidden = pane.dataset.pane !== name;
    if (name === 'duel') fillDuel();
  };
  tabs.forEach((tab) => tab.addEventListener('click', () => show(tab.dataset.tab)));
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    pop.hidden = !pop.hidden;
    btn.setAttribute('aria-expanded', String(!pop.hidden));
    if (!pop.hidden && !pop.querySelector('.fun-tabs .on:not([hidden])')) show('poll');
  });
  const close = () => {
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  };
  document.addEventListener('click', (ev) => {
    if (!pop.hidden && !pop.contains(ev.target)) close();
  });

  $('#rouletteBtn').addEventListener('click', () => {
    if (!peers.size) return toast('Precisa de mais gente na sala pra roleta.', 2500);
    send({ t: 'roulette' });
    close();
  });

  $('#pollAdd').addEventListener('click', () => {
    const box = $('#pollOptions');
    if (box.children.length >= 4) return;
    const input = document.createElement('input');
    input.className = 'input';
    input.maxLength = 24;
    input.placeholder = `Opção ${box.children.length + 1}`;
    box.append(input);
    input.focus();
    $('#pollAdd').hidden = box.children.length >= 4;
  });
  $('#pollForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (live.pollActive) return toast('Já tem uma enquete rolando.', 2000);
    const q = $('#pollQ').value.trim();
    const options = [...$('#pollOptions').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
    if (!q || options.length < 2) return toast('Escreve a pergunta e pelo menos 2 opções.', 2500);
    send({ t: 'poll-start', q, options });
    $('#pollQ').value = '';
    for (const input of $('#pollOptions').querySelectorAll('input')) input.value = '';
    close();
  });

  $('#betForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (live.betActive) return toast('Já tem uma aposta aberta.', 2000);
    const q = $('#betQ').value.trim();
    const options = [$('#betA').value.trim(), $('#betB').value.trim()];
    if (!q || options.some((o) => !o)) return toast('Escreve a pergunta e as duas opções.', 2500);
    send({ t: 'bet-open', kind: 'free', q, options });
    $('#betQ').value = '';
    close();
  });

  const people = () => [{ id: myId, name: `${myName} (você)` }, ...[...peers.values()].map((p) => ({ id: p.id, name: p.name }))];
  const fillDuel = () => {
    const list = people();
    for (const [sel, idx] of [[$('#duelA'), 0], [$('#duelB'), 1]]) {
      const keep = sel.value;
      sel.replaceChildren(...list.map((p) => new Option(p.name, p.id)));
      sel.value = list.some((p) => p.id === keep) ? keep : list[Math.min(idx, list.length - 1)]?.id ?? '';
    }
  };
  $('#duelForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (live.betActive) return toast('Já tem uma aposta aberta.', 2000);
    const players = [$('#duelA').value, $('#duelB').value];
    if (!players[0] || players[0] === players[1]) return toast('Escolhe duas pessoas diferentes.', 2500);
    send({ t: 'bet-open', kind: 'duel', players });
    close();
  });
}

function setupPanic() {
  $('#panicBtn').addEventListener('click', () => setPanic(!panic));
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && ev.altKey && !isNative) {
      const key = ev.key.toLowerCase();
      if (key === 'h') setPanic(!panic);
      else if (key === 'c') saveClip(targetTile());
      else if (key === 'r') requestReplay(targetTile());
      else return;
      ev.preventDefault();
    }
  });
  onHotkey((name) => {
    if (!myId) return;
    if (name === 'panic') setPanic(!panic);
    else if (name === 'clip') saveClip(targetTile());
    else if (name === 'replay') requestReplay(targetTile());
  });
}

function setupModeChips() {
  const chips = [...document.querySelectorAll('#modeChips .chip')];
  chips.forEach((chip) => chip.addEventListener('click', () => {
    shareMode = chip.dataset.mode;
    for (const c of chips) c.classList.toggle('selected', c === chip);
    $('#qualitySection').hidden = shareMode === 'radio';
    $('#shareSheet button[type=submit]').textContent = shareMode === 'radio' ? 'Começar rádio' : 'Escolher tela';
  }));
}

async function openClips() {
  if (!clipsAvailable) return;
  const backdrop = $('#clipsBackdrop');
  backdrop.classList.remove('closing');
  backdrop.hidden = false;
  await renderClips();
}

function closeClips() {
  const backdrop = $('#clipsBackdrop');
  const player = $('#clipPlayer');
  player.pause();
  player.removeAttribute('src');
  player.hidden = true;
  backdrop.hidden = true;
}

async function renderClips() {
  let clips = [];
  try {
    clips = await listClips();
  } catch (err) {
    toast(`Não deu pra abrir os clipes: ${err}`, 4000);
  }
  $('#clipsEmpty').hidden = clips.length > 0;
  $('#clipsGrid').replaceChildren(
    ...clips.map((clip) => {
      const card = document.createElement('div');
      card.className = 'clip-card';
      const thumb = document.createElement(clip.thumbUrl ? 'img' : 'div');
      thumb.className = 'clip-thumb';
      if (clip.thumbUrl) thumb.src = clip.thumbUrl;
      const meta = document.createElement('div');
      meta.className = 'clip-meta';
      const when = new Date(clip.created || Date.now());
      const title = document.createElement('strong');
      title.textContent = clip.name.split('-').slice(2).join(' ') || 'Clipe';
      const sub = document.createElement('span');
      sub.textContent = `${when.toLocaleDateString('pt-BR')} ${when.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · ${(clip.size / 1_048_576).toFixed(1)} MB`;
      meta.append(title, sub);
      const del = tileButton(ICONS.trash, 'Apagar clipe', async () => {
        if (!confirm('Apagar esse clipe?')) return;
        await deleteClip(clip.name).catch((err) => toast(String(err), 3000));
        renderClips();
      });
      del.classList.add('clip-del');
      card.append(thumb, meta, del);
      card.addEventListener('click', () => {
        const player = $('#clipPlayer');
        player.hidden = false;
        player.src = clip.url;
        player.play().catch(() => {});
      });
      return card;
    }),
  );
}

function setupClips() {
  if (!clipsAvailable) return;
  $('#clipsBtn').addEventListener('click', openClips);
  $('#lobbyClips').addEventListener('click', openClips);
  $('#clipsClose').addEventListener('click', closeClips);
  $('#clipsFolder').addEventListener('click', () => openClipsFolder().catch((err) => toast(String(err), 3000)));
  $('#clipsBackdrop').addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeClips();
  });
}

function setupWebEntry() {
  if (isNative) return;
  const invite = parseInvite(location.href);
  if (!invite) return;
  if (invite.name) saveFixedRoom(invite);
  $('#roomInput').value = invite.name ? inviteLink(invite.id, invite.name) : invite.id;
  if (!$('#name').value) $('#name').focus();
}

setupFun();
setupPanic();
setupModeChips();
setupClips();
setupWebEntry();
