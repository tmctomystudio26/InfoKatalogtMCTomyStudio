/**
 * Manifest Drop — Real WebRTC P2P Transfer & Screen Preview Engine
 *
 * - Direct browser-to-browser transfer over DTLS/SRTP encrypted RTCDataChannel
 * - Chunked 64 KiB file streaming with bufferedAmount backpressure (multi-GB safe)
 * - Live screen share (`getDisplayMedia`) & mobile camera share (`getUserMedia`)
 * - Bidirectional virtual laser pointer over DataChannel
 * - Supports both Room/QR fast signaling (`/api/lan-signal`) AND 0-server Offline codes
 */

import {
  LANDROP_CONSTANTS,
  buildFileOfferFrame,
  computeSasCode,
  decodeCompactSignal,
  detectDeviceSummary,
  encodeCompactSignal,
  formatEta,
  formatTransferSpeed,
  generateFriendlyAlias,
  generateRoomCode,
  normalizeRoomCode,
  parseControlFrame,
  preferOpusStereoSdp,
  sanitizeDisplayFileName,
} from './landrop-logic.js?v=163';

const SIGNAL_API = '/api/lan-signal';
const POLL_INTERVAL_MS = 550;
const MAX_POLL_RETRIES = 4;
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
  iceCandidatePoolSize: 4,
};

function makeId(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function postSignal(payload) {
  const res = await fetch(SIGNAL_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [LANDROP_CONSTANTS.csrfHeaderName]: LANDROP_CONSTANTS.csrfHeaderValue,
    },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Signaling HTTP ${res.status}`);
  }
  return data;
}

function waitForIceGatheringComplete(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export function createLanDropEngine(callbacks = {}) {
  const deviceSummary = detectDeviceSummary();
  const alias = generateFriendlyAlias();
  const localLabel = `${alias.name} ${alias.tag} · ${deviceSummary}`;
  let pc = null;
  let dataChannel = null;
  let pollTimer = null;
  let pollErrors = 0;
  let sendSeq = 0;
  let pollSinceSeq = 0;
  let roomCode = '';
  let token = '';
  let role = ''; // 'host' | 'guest'
  let localSdp = '';
  let remoteSdp = '';
  let sasCode = '';
  let peerLabel = 'Perangkat Lain';
  let connectionMode = ''; // 'signal' | 'offline'
  let roomCleanedUp = false;
  let localScreenStream = null;
  let localShareKind = ''; // '' | 'screen' | 'camera'
  let localAudioMuted = false;
  let remoteMediaStream = null;
  let destroyed = false;

  // Outgoing & incoming file transfer registries
  const outgoingFiles = new Map(); // id -> { file, meta, cancelled, sentBytes, startedAt }
  const incomingFiles = new Map(); // id -> { meta, chunks, receivedBytes, startedAt, accepted, active }
  let activeIncomingId = '';
  let pendingIceQueue = [];
  let isNegotiating = false;
  let renegotiateQueued = false;

  const emit = (name, detail) => {
    try {
      callbacks[name]?.(detail);
    } catch {
      // Keep engine resilient to UI callback errors
    }
  };

  function sendControl(obj) {
    if (!dataChannel || dataChannel.readyState !== 'open') return false;
    try {
      dataChannel.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function updateSas() {
    if (localSdp && remoteSdp) {
      sasCode = computeSasCode(localSdp, remoteSdp);
      emit('onSasCode', sasCode);
    }
  }

  async function cleanupSignalRoom() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (connectionMode === 'signal' && roomCode && token && !roomCleanedUp) {
      roomCleanedUp = true;
      try {
        await postSignal({ action: 'leave', roomCode, token });
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  function nextSendSeq() {
    sendSeq += 1;
    return sendSeq;
  }

  function stopLocalShare({ notify = true } = {}) {
    if (localScreenStream) {
      for (const track of localScreenStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      localScreenStream = null;
    }
    if (pc) {
      for (const sender of pc.getSenders()) {
        if (sender.track && (sender.track.kind === 'video' || sender.track.kind === 'audio')) {
          try {
            pc.removeTrack(sender);
          } catch {
            // Ignore
          }
        }
      }
    }
    const prevKind = localShareKind;
    localShareKind = '';
    localAudioMuted = false;
    if (notify && prevKind) {
      sendControl({ type: 'screen-stop' });
    }
    emit('onLocalStream', { stream: null, kind: '', hasAudio: false });
  }

  function setLocalAudioMuted(muted) {
    localAudioMuted = Boolean(muted);
    if (localScreenStream) {
      for (const t of localScreenStream.getAudioTracks()) {
        t.enabled = !localAudioMuted;
      }
      sendControl({
        type: 'audio-state',
        hasAudio: localScreenStream.getAudioTracks().length > 0,
        muted: localAudioMuted,
      });
    }
    return localAudioMuted;
  }

  function teardownPeer() {
    stopLocalShare({ notify: false });
    if (remoteMediaStream) {
      remoteMediaStream = null;
      emit('onRemoteStream', { stream: null, kind: '' });
    }
    if (dataChannel) {
      try {
        dataChannel.close();
      } catch {
        // Ignore
      }
      dataChannel = null;
    }
    if (pc) {
      try {
        pc.close();
      } catch {
        // Ignore
      }
      pc = null;
    }
    localSdp = '';
    remoteSdp = '';
    sasCode = '';
    pendingIceQueue = [];
    activeIncomingId = '';
    outgoingFiles.clear();
    incomingFiles.clear();
  }

  async function disconnect({ notifyPeer = true } = {}) {
    if (notifyPeer) {
      sendControl({ type: 'bye' });
    }
    await cleanupSignalRoom();
    teardownPeer();
    roomCode = '';
    token = '';
    role = '';
    connectionMode = '';
    roomCleanedUp = false;
    pollErrors = 0;
    sendSeq = 0;
    pollSinceSeq = 0;
    emit('onState', { state: 'idle', message: '' });
  }

  async function flushPendingIce() {
    if (!pc || !pc.remoteDescription) return;
    while (pendingIceQueue.length > 0) {
      const candidate = pendingIceQueue.shift();
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  function attachDataChannel(channel) {
    dataChannel = channel;
    dataChannel.binaryType = 'arraybuffer';
    dataChannel.bufferedAmountLowThreshold = LANDROP_CONSTANTS.lowWaterMarkBytes;

    dataChannel.onopen = () => {
      emit('onState', {
        state: 'connected',
        roomCode,
        peerLabel,
        sasCode,
        connectionMode,
      });
      sendControl({ type: 'hello', label: localLabel });
      // Wipe signaling room once direct P2P DataChannel is open
      cleanupSignalRoom();
    };

    dataChannel.onclose = () => {
      if (!destroyed && pc) {
        emit('onState', { state: 'disconnected', message: 'Koneksi dengan perangkat tujuan ditutup.' });
      }
    };

    dataChannel.onerror = () => {
      emit('onError', 'Terjadi gangguan pada kanal transfer P2P.');
    };

    dataChannel.onmessage = (evt) => {
      if (typeof evt.data === 'string') {
        handleControlMessage(evt.data);
      } else if (evt.data instanceof ArrayBuffer) {
        handleIncomingBinary(evt.data);
      }
    };
  }

  function handleControlMessage(raw) {
    const msg = parseControlFrame(raw);
    if (!msg) return;

    if (msg.type === 'hello') {
      peerLabel = String(msg.label || peerLabel).slice(0, 48);
      emit('onPeerInfo', { peerLabel, sasCode });
      return;
    }

    if (msg.type === 'text') {
      const text = String(msg.text || '').slice(0, LANDROP_CONSTANTS.maxTextChars);
      if (text) {
        emit('onTextMessage', {
          id: makeId('txt'),
          from: 'peer',
          peerLabel,
          text,
          at: Date.now(),
        });
      }
      return;
    }

    if (msg.type === 'file-offer') {
      const entry = {
        meta: {
          id: String(msg.id || makeId('file')),
          name: sanitizeDisplayFileName(msg.name),
          size: Math.max(0, Number(msg.size) || 0),
          mimeType: String(msg.mimeType || 'application/octet-stream'),
          riskLevel: msg.riskLevel === 'risk' ? 'risk' : 'safe',
        },
        chunks: [],
        receivedBytes: 0,
        startedAt: 0,
        accepted: false,
        active: false,
      };
      incomingFiles.set(entry.meta.id, entry);
      emit('onTransferUpdate', {
        id: entry.meta.id,
        direction: 'in',
        name: entry.meta.name,
        size: entry.meta.size,
        mimeType: entry.meta.mimeType,
        riskLevel: entry.meta.riskLevel,
        status: 'pending',
        progress: 0,
        speedText: '',
        etaText: '',
      });
      return;
    }

    if (msg.type === 'file-accept') {
      const id = String(msg.id || '');
      const out = outgoingFiles.get(id);
      if (out && !out.cancelled) {
        streamOutgoingFile(id);
      }
      return;
    }

    if (msg.type === 'file-reject') {
      const id = String(msg.id || '');
      const out = outgoingFiles.get(id);
      if (out) {
        out.cancelled = true;
        outgoingFiles.delete(id);
        emit('onTransferUpdate', {
          id,
          direction: 'out',
          name: out.meta.name,
          size: out.meta.size,
          status: 'rejected',
          progress: 0,
        });
      }
      return;
    }

    if (msg.type === 'file-cancel') {
      const id = String(msg.id || '');
      const out = outgoingFiles.get(id);
      if (out) {
        out.cancelled = true;
        outgoingFiles.delete(id);
        emit('onTransferUpdate', {
          id,
          direction: 'out',
          name: out.meta.name,
          size: out.meta.size,
          status: 'cancelled',
        });
      }
      const inc = incomingFiles.get(id);
      if (inc) {
        incomingFiles.delete(id);
        if (activeIncomingId === id) activeIncomingId = '';
        emit('onTransferUpdate', {
          id,
          direction: 'in',
          name: inc.meta.name,
          size: inc.meta.size,
          status: 'cancelled',
        });
      }
      return;
    }

    if (msg.type === 'file-done') {
      const id = String(msg.id || '');
      finalizeIncomingFile(id);
      return;
    }

    if (msg.type === 'screen-start') {
      const kind = msg.kind === 'camera' ? 'camera' : 'screen';
      emit('onRemoteShareState', { active: true, kind, hasAudio: Boolean(msg.hasAudio) });
      return;
    }

    if (msg.type === 'audio-state') {
      emit('onRemoteAudioState', { hasAudio: Boolean(msg.hasAudio), muted: Boolean(msg.muted) });
      return;
    }

    if (msg.type === 'screen-stop') {
      remoteMediaStream = null;
      emit('onRemoteStream', { stream: null, kind: '', hasAudio: false });
      emit('onRemoteShareState', { active: false, kind: '', hasAudio: false });
      return;
    }

    if (msg.type === 'rtc-offer' && pc && typeof msg.sdp === 'string') {
      handleInBandOffer(msg.sdp);
      return;
    }

    if (msg.type === 'rtc-answer' && pc && typeof msg.sdp === 'string') {
      pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp })
        .then(() => flushPendingIce())
        .catch(() => {});
      return;
    }

    if (msg.type === 'rtc-ice' && pc && msg.candidate) {
      const cand = new RTCIceCandidate(msg.candidate);
      if (pc.remoteDescription) {
        pc.addIceCandidate(cand).catch(() => {});
      } else {
        pendingIceQueue.push(cand);
      }
      return;
    }

    if (msg.type === 'laser') {
      const x = Math.max(0, Math.min(1, Number(msg.x) || 0));
      const y = Math.max(0, Math.min(1, Number(msg.y) || 0));
      emit('onLaserPointer', { x, y, active: Boolean(msg.active) });
      return;
    }

    if (msg.type === 'bye') {
      teardownPeer();
      emit('onState', { state: 'disconnected', message: `${peerLabel} memutus koneksi.` });
    }
  }

  function handleIncomingBinary(buffer) {
    const inc = incomingFiles.get(activeIncomingId);
    if (!inc || !inc.accepted) return;
    if (!inc.startedAt) inc.startedAt = performance.now();
    inc.chunks.push(buffer);
    inc.receivedBytes += buffer.byteLength;

    const elapsedSec = Math.max(0.05, (performance.now() - inc.startedAt) / 1000);
    const speedBps = inc.receivedBytes / elapsedSec;
    const remainingBytes = Math.max(0, inc.meta.size - inc.receivedBytes);
    const progress = inc.meta.size > 0 ? Math.min(0.99, inc.receivedBytes / inc.meta.size) : 0.99;

    emit('onTransferUpdate', {
      id: inc.meta.id,
      direction: 'in',
      name: inc.meta.name,
      size: inc.meta.size,
      mimeType: inc.meta.mimeType,
      riskLevel: inc.meta.riskLevel,
      status: 'transferring',
      receivedBytes: inc.receivedBytes,
      progress,
      speedText: formatTransferSpeed(speedBps),
      etaText: formatEta(speedBps > 0 ? remainingBytes / speedBps : 0),
    });
  }

  function finalizeIncomingFile(id) {
    const inc = incomingFiles.get(id);
    if (!inc) return;
    if (activeIncomingId === id) activeIncomingId = '';
    const blob = new Blob(inc.chunks, { type: inc.meta.mimeType || 'application/octet-stream' });
    const objectUrl = URL.createObjectURL(blob);
    incomingFiles.delete(id);

    emit('onTransferUpdate', {
      id: inc.meta.id,
      direction: 'in',
      name: inc.meta.name,
      size: blob.size || inc.meta.size,
      mimeType: inc.meta.mimeType,
      riskLevel: inc.meta.riskLevel,
      status: 'done',
      progress: 1,
      speedText: 'Selesai',
      etaText: '',
      objectUrl,
    });
  }

  async function waitForBufferDrain() {
    if (!dataChannel || dataChannel.bufferedAmount <= LANDROP_CONSTANTS.highWaterMarkBytes) {
      return;
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dataChannel?.removeEventListener('bufferedamountlow', finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 300);
      dataChannel?.addEventListener('bufferedamountlow', finish, { once: true });
    });
  }

  async function streamOutgoingFile(id) {
    const out = outgoingFiles.get(id);
    if (!out || !dataChannel || dataChannel.readyState !== 'open') return;
    const { file, meta } = out;
    const chunkSize = LANDROP_CONSTANTS.chunkBytes;
    const startedAt = performance.now();
    let offset = 0;

    emit('onTransferUpdate', {
      id,
      direction: 'out',
      name: meta.name,
      size: meta.size,
      riskLevel: meta.riskLevel,
      status: 'transferring',
      progress: 0,
      speedText: 'Memulai...',
      etaText: '',
    });

    try {
      while (offset < file.size) {
        if (out.cancelled || !dataChannel || dataChannel.readyState !== 'open') {
          return;
        }
        await waitForBufferDrain();
        const end = Math.min(file.size, offset + chunkSize);
        const buf = await file.slice(offset, end).arrayBuffer();
        dataChannel.send(buf);
        offset = end;

        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const speedBps = offset / elapsedSec;
        const remaining = Math.max(0, file.size - offset);
        const progress = file.size > 0 ? Math.min(0.99, offset / file.size) : 1;

        emit('onTransferUpdate', {
          id,
          direction: 'out',
          name: meta.name,
          size: meta.size,
          riskLevel: meta.riskLevel,
          status: 'transferring',
          progress,
          speedText: formatTransferSpeed(speedBps),
          etaText: formatEta(speedBps > 0 ? remaining / speedBps : 0),
        });
      }

      sendControl({ type: 'file-done', id });
      outgoingFiles.delete(id);
      emit('onTransferUpdate', {
        id,
        direction: 'out',
        name: meta.name,
        size: meta.size,
        riskLevel: meta.riskLevel,
        status: 'done',
        progress: 1,
        speedText: 'Terkirim',
        etaText: '',
      });
    } catch {
      outgoingFiles.delete(id);
      emit('onTransferUpdate', {
        id,
        direction: 'out',
        name: meta.name,
        size: meta.size,
        riskLevel: meta.riskLevel,
        status: 'error',
        progress: 0,
      });
    }
  }

  async function handleInBandOffer(sdp) {
    if (!pc) return;
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await flushPendingIce();
      const answer = await pc.createAnswer();
      const tunedSdp = preferOpusStereoSdp(answer.sdp);
      await pc.setLocalDescription({ type: 'answer', sdp: tunedSdp }).catch(() => pc.setLocalDescription(answer));
      sendControl({ type: 'rtc-answer', sdp: pc.localDescription?.sdp || '' });
    } catch {
      // Ignore renegotiation race
    }
  }

  async function renegotiateInBand() {
    if (!pc || !dataChannel || dataChannel.readyState !== 'open') return;
    if (isNegotiating) {
      renegotiateQueued = true;
      return;
    }
    if (pc.signalingState !== 'stable') {
      renegotiateQueued = true;
      return;
    }
    isNegotiating = true;
    renegotiateQueued = false;
    try {
      const offer = await pc.createOffer();
      const tunedSdp = preferOpusStereoSdp(offer.sdp);
      await pc.setLocalDescription({ type: 'offer', sdp: tunedSdp }).catch(() => pc.setLocalDescription(offer));
      sendControl({ type: 'rtc-offer', sdp: pc.localDescription?.sdp || '' });
    } catch {
      // Ignore negotiation hiccup
    } finally {
      isNegotiating = false;
      if (renegotiateQueued && pc?.signalingState === 'stable') {
        renegotiateQueued = false;
        setTimeout(renegotiateInBand, 40);
      }
    }
  }

  function createPeerConnection(isHost) {
    teardownPeer();
    pc = new RTCPeerConnection(RTC_CONFIG);

    pc.onicecandidate = (evt) => {
      if (!evt.candidate) return;
      const candPayload = {
        candidate: evt.candidate.candidate,
        sdpMid: evt.candidate.sdpMid,
        sdpMLineIndex: evt.candidate.sdpMLineIndex,
      };
      if (dataChannel && dataChannel.readyState === 'open') {
        sendControl({ type: 'rtc-ice', candidate: candPayload });
        return;
      }
      if (connectionMode !== 'signal' || !roomCode || !token || roomCleanedUp) return;
      postSignal({
        action: 'send',
        roomCode,
        token,
        seq: nextSendSeq(),
        signal: {
          type: 'ice',
          candidate: candPayload,
        },
      }).catch(() => {});
    };

    pc.ontrack = (evt) => {
      // Combine separate video & audio ontrack events cleanly into one remote MediaStream
      const incoming = evt.streams?.[0];
      if (incoming) {
        if (!remoteMediaStream || remoteMediaStream.id !== incoming.id) {
          remoteMediaStream = incoming;
        } else if (!remoteMediaStream.getTracks().some((t) => t.id === evt.track.id)) {
          remoteMediaStream.addTrack(evt.track);
        }
      } else {
        if (!remoteMediaStream) remoteMediaStream = new MediaStream();
        if (!remoteMediaStream.getTracks().some((t) => t.id === evt.track.id)) {
          remoteMediaStream.addTrack(evt.track);
        }
      }
      const streamRef = remoteMediaStream;
      const hasAudio = streamRef.getAudioTracks().some((t) => t.readyState === 'live');
      emit('onRemoteStream', { stream: streamRef, kind: 'screen', hasAudio });
      evt.track.onended = () => {
        if (!remoteMediaStream) return;
        const liveVideo = remoteMediaStream.getVideoTracks().some((t) => t.readyState === 'live');
        if (!liveVideo) {
          remoteMediaStream = null;
          emit('onRemoteStream', { stream: null, kind: '', hasAudio: false });
        } else {
          emit('onRemoteStream', {
            stream: remoteMediaStream,
            kind: 'screen',
            hasAudio: remoteMediaStream.getAudioTracks().some((t) => t.readyState === 'live'),
          });
        }
      };
    };

    // Renegotiation when either peer starts/stops screen share or camera over active P2P link
    pc.onnegotiationneeded = () => {
      if (!dataChannel || dataChannel.readyState !== 'open') return;
      renegotiateInBand();
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        emit('onState', {
          state: 'connected',
          roomCode,
          peerLabel,
          sasCode,
          connectionMode,
        });
        cleanupSignalRoom();
      } else if (st === 'failed') {
        emit('onState', {
          state: 'failed',
          message:
            'Koneksi P2P gagal menembus jaringan. Pastikan kedua perangkat berada di Wi-Fi / hotspot yang sama, lalu coba lagi.',
        });
      } else if (st === 'disconnected') {
        emit('onState', { state: 'disconnected', message: 'Koneksi P2P terputus.' });
      }
    };

    if (isHost) {
      const ch = pc.createDataChannel('manifest-drop', { ordered: true });
      attachDataChannel(ch);
    } else {
      pc.ondatachannel = (evt) => attachDataChannel(evt.channel);
    }

    return pc;
  }

  async function processIncomingSignal(signal) {
    if (!pc || !signal) return;
    if (signal.type === 'offer') {
      remoteSdp = signal.sdp;
      await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      await flushPendingIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      localSdp = pc.localDescription?.sdp || '';
      updateSas();
      if (connectionMode === 'signal' && roomCode && token) {
        await postSignal({
          action: 'send',
          roomCode,
          token,
          seq: nextSendSeq(),
          signal: { type: 'answer', sdp: localSdp },
        });
      }
    } else if (signal.type === 'answer') {
      remoteSdp = signal.sdp;
      await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
      await flushPendingIce();
      updateSas();
    } else if (signal.type === 'ice' && signal.candidate) {
      const cand = new RTCIceCandidate(signal.candidate);
      if (pc.remoteDescription) {
        try {
          await pc.addIceCandidate(cand);
        } catch {
          // Ignore invalid candidate
        }
      } else {
        pendingIceQueue.push(cand);
      }
    } else if (signal.type === 'reject' || signal.type === 'bye') {
      await disconnect({ notifyPeer: false });
      emit('onState', { state: 'idle', message: 'Permintaan pairing ditolak oleh perangkat tujuan.' });
    }
  }

  function schedulePoll(delayMs = POLL_INTERVAL_MS) {
    if (destroyed || roomCleanedUp || connectionMode !== 'signal' || !roomCode || !token) return;
    pollTimer = setTimeout(async () => {
      try {
        const res = await postSignal({
          action: 'poll',
          roomCode,
          token,
          sinceSeq: pollSinceSeq,
        });
        pollErrors = 0;
        if (Number.isFinite(res.lastSeq) && res.lastSeq > pollSinceSeq) {
          pollSinceSeq = res.lastSeq;
        }
        if (res.peerLabel) peerLabel = res.peerLabel;

        // Host creates WebRTC offer as soon as guest joins the room
        if (role === 'host' && res.peerJoined && pc && !localSdp) {
          emit('onState', { state: 'connecting', roomCode, peerLabel, message: `${peerLabel} bergabung, menyambungkan P2P...` });
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          localSdp = pc.localDescription?.sdp || '';
          await postSignal({
            action: 'send',
            roomCode,
            token,
            seq: nextSendSeq(),
            signal: { type: 'offer', sdp: localSdp },
          });
        }

        if (Array.isArray(res.messages)) {
          for (const item of res.messages) {
            if (Number.isFinite(item.id) && item.id > pollSinceSeq) {
              pollSinceSeq = item.id;
            }
            await processIncomingSignal(item.signal);
          }
        }
      } catch (err) {
        if (!roomCleanedUp) {
          pollErrors += 1;
          if (pollErrors < MAX_POLL_RETRIES) {
            // Brief edge-routing hiccup retry before giving up
            schedulePoll(700 * pollErrors);
            return;
          }
          emit(
            'onError',
            err?.message || 'Room tidak terjangkau di jaringan ini. Coba buat room baru atau gunakan mode Offline 0-Server.'
          );
          await disconnect({ notifyPeer: false });
          return;
        }
      }
      schedulePoll(POLL_INTERVAL_MS);
    }, delayMs);
  }

  async function hostRoom(preferredCode = '') {
    await disconnect({ notifyPeer: false });
    connectionMode = 'signal';
    role = 'host';
    roomCleanedUp = false;
    pollErrors = 0;
    sendSeq = 0;
    pollSinceSeq = 0;
    roomCode = normalizeRoomCode(preferredCode) || generateRoomCode(6);

    emit('onState', { state: 'creating', roomCode, message: 'Membuat room pairing...' });
    const created = await postSignal({ action: 'create', roomCode, label: localLabel });
    token = created.token;
    createPeerConnection(true);
    emit('onState', {
      state: 'waiting',
      roomCode,
      expiresAt: created.expiresAt,
      message: 'Menunggu perangkat lain memindai QR atau memasukkan kode...',
    });
    schedulePoll();
    return { roomCode, expiresAt: created.expiresAt };
  }

  async function joinRoom(rawCode) {
    const clean = normalizeRoomCode(rawCode);
    if (!clean) throw new Error('Masukkan kode room terlebih dahulu.');
    await disconnect({ notifyPeer: false });
    connectionMode = 'signal';
    role = 'guest';
    roomCleanedUp = false;
    pollErrors = 0;
    sendSeq = 0;
    pollSinceSeq = 0;
    roomCode = clean;

    emit('onState', { state: 'connecting', roomCode, message: `Menghubungi room ${clean}...` });
    let joined = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        joined = await postSignal({ action: 'join', roomCode, label: localLabel });
        break;
      } catch (err) {
        lastErr = err;
        if (!/404|tidak ditemukan|kedaluwarsa/i.test(String(err?.message || '')) || attempt === 2) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }
    }
    if (!joined) throw lastErr || new Error('Gagal bergabung ke room.');
    token = joined.token;
    peerLabel = joined.peerLabel || 'Host';
    createPeerConnection(false);
    schedulePoll();
    return { roomCode, peerLabel };
  }

  // --- 0-Server Offline Pairing (Compact Offer / Answer Codes) ---
  async function createOfflineOffer() {
    await disconnect({ notifyPeer: false });
    connectionMode = 'offline';
    role = 'host';
    createPeerConnection(true);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGatheringComplete(pc, 4000);
    localSdp = pc.localDescription?.sdp || '';
    const code = encodeCompactSignal({ type: 'offer', sdp: localSdp, label: localLabel });
    emit('onState', { state: 'offline-wait-answer', message: 'Kode penawaran siap. Tempel di perangkat tujuan.' });
    return code;
  }

  async function acceptOfflineOffer(offerCode) {
    const decoded = decodeCompactSignal(offerCode);
    if (decoded.type !== 'offer') throw new Error('Kode ini bukan Kode Penawaran (Offer).');
    await disconnect({ notifyPeer: false });
    connectionMode = 'offline';
    role = 'guest';
    peerLabel = decoded.label || 'Host';
    createPeerConnection(false);
    remoteSdp = decoded.sdp;
    await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGatheringComplete(pc, 4000);
    localSdp = pc.localDescription?.sdp || '';
    updateSas();
    const answerCode = encodeCompactSignal({ type: 'answer', sdp: localSdp, label: localLabel });
    emit('onState', { state: 'offline-wait-host', message: 'Kirim Kode Balasan ini kembali ke perangkat pengirim.' });
    return answerCode;
  }

  async function completeOfflineAnswer(answerCode) {
    const decoded = decodeCompactSignal(answerCode);
    if (decoded.type !== 'answer') throw new Error('Kode ini bukan Kode Balasan (Answer).');
    if (!pc || role !== 'host') throw new Error('Buat Kode Penawaran terlebih dahulu.');
    peerLabel = decoded.label || 'Tamu';
    remoteSdp = decoded.sdp;
    await pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
    updateSas();
    emit('onState', { state: 'connecting', message: 'Menyelesaikan koneksi langsung P2P...' });
  }

  // --- File Transfer, Text & Screen Share ---
  function sendFiles(fileList) {
    if (!dataChannel || dataChannel.readyState !== 'open') {
      throw new Error('Belum terhubung ke perangkat tujuan.');
    }
    const files = Array.from(fileList || []).filter(Boolean);
    for (const file of files) {
      const id = makeId('file');
      const meta = buildFileOfferFrame({
        id,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
      });
      outgoingFiles.set(id, { file, meta, cancelled: false });
      sendControl(meta);
      emit('onTransferUpdate', {
        id,
        direction: 'out',
        name: meta.name,
        size: meta.size,
        mimeType: meta.mimeType,
        riskLevel: meta.riskLevel,
        status: 'pending',
        progress: 0,
        speedText: 'Menunggu persetujuan...',
        etaText: '',
      });
    }
  }

  function acceptIncomingFile(id) {
    const inc = incomingFiles.get(id);
    if (!inc) return;
    if (activeIncomingId && activeIncomingId !== id) {
      emit('onError', 'Tunggu file yang sedang diunduh selesai terlebih dahulu.');
      return;
    }
    inc.accepted = true;
    activeIncomingId = id;
    sendControl({ type: 'file-accept', id });
    emit('onTransferUpdate', {
      id,
      direction: 'in',
      name: inc.meta.name,
      size: inc.meta.size,
      riskLevel: inc.meta.riskLevel,
      status: 'transferring',
      progress: 0,
      speedText: 'Menghubungkan...',
      etaText: '',
    });
  }

  function rejectIncomingFile(id) {
    const inc = incomingFiles.get(id);
    if (!inc) return;
    incomingFiles.delete(id);
    if (activeIncomingId === id) activeIncomingId = '';
    sendControl({ type: 'file-reject', id });
    emit('onTransferUpdate', {
      id,
      direction: 'in',
      name: inc.meta.name,
      size: inc.meta.size,
      status: 'rejected',
      progress: 0,
    });
  }

  function cancelTransfer(id) {
    const out = outgoingFiles.get(id);
    if (out) {
      out.cancelled = true;
      outgoingFiles.delete(id);
    }
    const inc = incomingFiles.get(id);
    if (inc) {
      incomingFiles.delete(id);
      if (activeIncomingId === id) activeIncomingId = '';
    }
    sendControl({ type: 'file-cancel', id });
    emit('onTransferUpdate', { id, status: 'cancelled' });
  }

  function sendText(rawText) {
    const text = String(rawText || '').trim().slice(0, LANDROP_CONSTANTS.maxTextChars);
    if (!text) return null;
    if (!sendControl({ type: 'text', text })) {
      throw new Error('Belum terhubung ke perangkat tujuan.');
    }
    const entry = { id: makeId('txt'), from: 'self', peerLabel: 'Anda', text, at: Date.now() };
    emit('onTextMessage', entry);
    return entry;
  }

  async function startMediaShare(kind = 'screen', { withAudio = true } = {}) {
    if (!pc || !dataChannel || dataChannel.readyState !== 'open') {
      throw new Error('Hubungkan dua perangkat terlebih dahulu sebelum membagikan layar.');
    }
    stopLocalShare({ notify: false });
    let stream;
    if (kind === 'camera') {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: withAudio
          ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
          : false,
      });
    } else if (withAudio) {
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 60 } },
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            suppressLocalAudioPlayback: false,
          },
          systemAudio: 'include',
          selfBrowserSurface: 'exclude',
        });
      } catch (err) {
        if (err?.name === 'NotAllowedError') throw err;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        } catch (err2) {
          if (err2?.name === 'NotAllowedError') throw err2;
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        }
      }
    } else {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: false,
      });
    }

    localScreenStream = stream;
    localShareKind = kind;
    localAudioMuted = false;
    const videoTrack = stream.getVideoTracks()[0];
    const audioTracks = stream.getAudioTracks();
    const hasAudio = audioTracks.length > 0;

    if (videoTrack) {
      videoTrack.onended = () => stopLocalShare({ notify: true });
    }
    sendControl({ type: 'screen-start', kind, hasAudio });

    // Attach ALL captured tracks (video + tab/system audio) so receiver hears video/music live
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }

    // Explicitly trigger renegotiation even if browser skips onnegotiationneeded
    setTimeout(() => {
      if (localScreenStream === stream && pc?.signalingState === 'stable') {
        renegotiateInBand();
      }
    }, 80);

    emit('onLocalStream', { stream, kind, hasAudio });
    return { stream, hasAudio };
  }

  function sendLaser(x, y, active = true) {
    sendControl({ type: 'laser', x, y, active });
  }

  return {
    localLabel,
    alias,
    deviceSummary,
    hostRoom,
    joinRoom,
    createOfflineOffer,
    acceptOfflineOffer,
    completeOfflineAnswer,
    sendFiles,
    acceptIncomingFile,
    rejectIncomingFile,
    cancelTransfer,
    sendText,
    startMediaShare,
    setLocalAudioMuted,
    stopLocalShare,
    sendLaser,
    disconnect,
    destroy() {
      destroyed = true;
      disconnect({ notifyPeer: true });
    },
  };
}
