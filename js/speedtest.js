/**
 * Real Internet Speedtest Engine & Animated Canvas Speedometer
 * Uses Cloudflare Global Edge Speed API (`speed.cloudflare.com`), `ipwho.is` / `ipapi.co`
 * for ISP/IP metadata, and high-DPI 60fps spring-damped Canvas rendering.
 */

import {
  calculatePingStats,
  computeMbps,
  computeSustainedAverageMbps,
  describeCloudflareColo,
  evaluateConnectionQuality,
  parseDeviceTelemetry,
  speedToGaugeRatio,
} from './tools-logic.js?v=113';

const CF_DOWN_URL = 'https://speed.cloudflare.com/__down';
const CF_UP_URL = 'https://speed.cloudflare.com/__up';
const CF_TRACE_URL = 'https://speed.cloudflare.com/cdn-cgi/trace';
const ORIGIN_SPEED_URL = '/api/speedtest';
const DOWNLOAD_STAGE_TIMEOUT_MS = 22_000;
const PING_TIMEOUT_MS = 6_000;
const RETRY_BACKOFF_MS = 220;

export function buildSpeedtestUrl(kind, mode = 'cloudflare', { bytes = 0, nonce = '' } = {}) {
  const tag = nonce || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  if (mode === 'origin') {
    if (kind === 'trace') return `${ORIGIN_SPEED_URL}?mode=trace&t=${tag}`;
    if (kind === 'ping') return `${ORIGIN_SPEED_URL}?mode=ping&t=${tag}`;
    if (kind === 'upload') return `${ORIGIN_SPEED_URL}?mode=upload&t=${tag}`;
    return `${ORIGIN_SPEED_URL}?mode=download&bytes=${bytes}&t=${tag}`;
  }
  if (kind === 'trace') return `${CF_TRACE_URL}?t=${tag}`;
  if (kind === 'ping') return `${CF_DOWN_URL}?bytes=0&measId=p${tag}`;
  if (kind === 'upload') return `${CF_UP_URL}?measId=u${tag}`;
  return `${CF_DOWN_URL}?bytes=${bytes}&measId=d${tag}`;
}

export function formatSpeedtestError(err, phase = '') {
  const raw = String(err?.message || '').trim();
  const lower = raw.toLowerCase();
  const phaseText =
    phase === 'ping'
      ? 'mengukur ping'
      : phase === 'download'
      ? 'mengunduh paket uji'
      : phase === 'upload'
      ? 'mengunggah paket uji'
      : 'menguji koneksi';

  if (
    !raw ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('fetch') ||
    lower.includes('koneksi upload gagal')
  ) {
    return `Koneksi terputus saat ${phaseText}. Server utama & cadangan tidak merespons — periksa jaringan atau matikan pemblokir iklan lalu coba lagi.`;
  }
  if (lower.includes('timeout') || lower.includes('aborted')) {
    return `Waktu habis saat ${phaseText}. Koneksi sedang lambat atau tidak stabil, silakan coba lagi.`;
  }
  if (lower.includes('http 429')) {
    return `Server uji sedang sibuk (HTTP 429). Tunggu beberapa detik lalu ulangi tes.`;
  }
  return raw;
}

function isAbortFromParent(err, parentSignal) {
  return Boolean(parentSignal?.aborted || (err?.name === 'AbortError' && parentSignal?.aborted));
}

function isOriginFallbackAvailable() {
  if (typeof window === 'undefined' || !window.location) return true;
  return window.location.protocol === 'https:' || window.location.protocol === 'http:';
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createLinkedController(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || new DOMException('Aborted', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new DOMException('Stage timeout', 'TimeoutError'));
        }, timeoutMs)
      : null;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export function readClientDeviceTelemetry() {
  if (typeof navigator === 'undefined') {
    return parseDeviceTelemetry({});
  }
  const conn =
    navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
  return parseDeviceTelemetry({
    userAgent: navigator.userAgent,
    userAgentData: navigator.userAgentData,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    screenWidth: typeof screen !== 'undefined' ? screen.width : 0,
    screenHeight: typeof screen !== 'undefined' ? screen.height : 0,
    pixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio : 1,
    connection: conn
      ? {
          type: conn.type,
          effectiveType: conn.effectiveType,
          downlink: conn.downlink,
        }
      : null,
  });
}

export async function fetchSpeedtestEnvironment(signal) {
  let cfTrace = { ip: '', colo: '', loc: '', http: '', tls: '' };
  let ispInfo = {
    ip: '',
    isp: '',
    org: '',
    asn: '',
    city: '',
    region: '',
    country: '',
  };

  const traceTask = (async () => {
    try {
      const res = await fetch(buildSpeedtestUrl('trace', 'cloudflare'), {
        cache: 'no-store',
        signal,
      });
      if (!res.ok) return;
      const text = await res.text();
      for (const line of text.split('\n')) {
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k in cfTrace) cfTrace[k] = v;
      }
    } catch {
      // Optional trace
    }
  })();

  const ispTask = (async () => {
    try {
      const res = await fetch('https://ipwho.is/', { cache: 'no-store', signal });
      if (res.ok) {
        const j = await res.json();
        if (j && j.success !== false) {
          ispInfo = {
            ip: j.ip || '',
            isp: j.connection?.isp || j.connection?.org || '',
            org: j.connection?.org || '',
            asn: j.connection?.asn ? `AS${j.connection.asn}` : '',
            city: j.city || '',
            region: j.region || '',
            country: j.country || '',
          };
          return;
        }
      }
    } catch {
      // Fall through to backup IP provider
    }

    try {
      const res = await fetch('https://ipapi.co/json/', { cache: 'no-store', signal });
      if (res.ok) {
        const j = await res.json();
        if (j && !j.error) {
          ispInfo = {
            ip: j.ip || '',
            isp: j.org || '',
            org: j.org || '',
            asn: j.asn || '',
            city: j.city || '',
            region: j.region || '',
            country: j.country_name || '',
          };
        }
      }
    } catch {
      // Offline / blocked fallback
    }
  })();

  await Promise.all([traceTask, ispTask]);

  // Same-origin Cloudflare trace fallback when external trace/ISP APIs are blocked
  if (isOriginFallbackAvailable() && (!cfTrace.colo || !ispInfo.isp || !cfTrace.ip)) {
    try {
      const res = await fetch(buildSpeedtestUrl('trace', 'origin'), {
        cache: 'no-store',
        signal,
      });
      if (res.ok) {
        const j = await res.json();
        if (j && j.ok !== false) {
          if (!cfTrace.ip && j.ip) cfTrace.ip = j.ip;
          if (!cfTrace.colo && j.colo) cfTrace.colo = j.colo;
          if (!cfTrace.http && j.http) cfTrace.http = j.http;
          if (!cfTrace.tls && j.tls) cfTrace.tls = j.tls;
          if (!ispInfo.ip && j.ip) ispInfo.ip = j.ip;
          if (!ispInfo.isp && j.isp) ispInfo.isp = j.isp;
          if (!ispInfo.asn && j.asn) ispInfo.asn = j.asn;
          if (!ispInfo.city && j.city) ispInfo.city = j.city;
          if (!ispInfo.region && j.region) ispInfo.region = j.region;
          if (!ispInfo.country && j.country) ispInfo.country = j.country;
        }
      }
    } catch {
      // Keep whatever metadata we already have
    }
  }

  return {
    ip: ispInfo.ip || cfTrace.ip || 'Tidak terdeteksi',
    isp: ispInfo.isp || ispInfo.org || 'Jaringan Publik',
    asn: ispInfo.asn || '',
    coloCode: cfTrace.colo || '',
    serverLabel: cfTrace.colo
      ? `Cloudflare Edge · ${describeCloudflareColo(cfTrace.colo)}`
      : 'Cloudflare Speed Edge',
    protocol: [cfTrace.http, cfTrace.tls].filter(Boolean).join(' / ') || 'HTTPS',
    networkCity: [ispInfo.city, ispInfo.region, ispInfo.country].filter(Boolean).join(', '),
  };
}

async function measureSinglePing(url, signal) {
  const linked = createLinkedController(signal, PING_TIMEOUT_MS);
  try {
    const start = performance.now();
    const res = await fetch(url, { cache: 'no-store', signal: linked.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await res.arrayBuffer();
    return performance.now() - start;
  } catch (err) {
    if (linked.didTimeout()) throw new Error('Timeout mengukur ping');
    throw err;
  } finally {
    linked.cleanup();
  }
}

async function runLatencyPhase(signal, onSample) {
  const samples = [];
  let endpointMode = 'cloudflare';
  let usedFallback = false;
  const allowOrigin = isOriginFallbackAvailable();

  // Warmup probe (absorbs initial TLS/DNS handshake)
  try {
    await measureSinglePing(buildSpeedtestUrl('ping', endpointMode, { nonce: `w${Date.now()}` }), signal);
  } catch (err) {
    if (isAbortFromParent(err, signal)) throw err;
    if (allowOrigin) {
      endpointMode = 'origin';
      usedFallback = true;
      try {
        await measureSinglePing(buildSpeedtestUrl('ping', endpointMode, { nonce: `wo${Date.now()}` }), signal);
      } catch (originErr) {
        if (isAbortFromParent(originErr, signal)) throw originErr;
      }
    }
  }

  const probeCount = 8;
  for (let i = 0; i < probeCount; i += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const probeUrl = buildSpeedtestUrl('ping', endpointMode, { nonce: `p${Date.now()}-${i}` });
    try {
      const rtt = await measureSinglePing(probeUrl, signal);
      samples.push(rtt);
      onSample?.(calculatePingStats(samples), rtt, (i + 1) / probeCount);
    } catch (err) {
      if (isAbortFromParent(err, signal)) throw err;
      if (endpointMode === 'cloudflare' && allowOrigin) {
        endpointMode = 'origin';
        usedFallback = true;
        try {
          const fallbackRtt = await measureSinglePing(
            buildSpeedtestUrl('ping', 'origin', { nonce: `pf${Date.now()}-${i}` }),
            signal
          );
          samples.push(fallbackRtt);
          onSample?.(calculatePingStats(samples), fallbackRtt, (i + 1) / probeCount);
        } catch (originErr) {
          if (isAbortFromParent(originErr, signal)) throw originErr;
        }
      }
    }
  }

  if (samples.length === 0) {
    throw new Error('Gagal mengukur ping ke server.');
  }

  return {
    stats: calculatePingStats(samples),
    endpointMode,
    usedFallback,
  };
}

async function streamDownloadStage(bytes, mode, signal, onTick, timeoutMs = DOWNLOAD_STAGE_TIMEOUT_MS) {
  const url = buildSpeedtestUrl('download', mode, { bytes });
  const linked = createLinkedController(signal, timeoutMs);
  const tStart = performance.now();
  let received = 0;
  let lastTickAt = tStart;
  let lastTickBytes = 0;

  try {
    const res = await fetch(url, { cache: 'no-store', signal: linked.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    if (res.body?.getReader) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value?.byteLength || 0;
        const now = performance.now();
        const dtWindow = now - lastTickAt;
        if (dtWindow >= 90) {
          const totalElapsed = now - tStart;
          const instantMbps = computeMbps(received - lastTickBytes, dtWindow);
          const avgStageMbps = computeMbps(received, totalElapsed);
          onTick?.({
            received,
            elapsedMs: totalElapsed,
            mbps: avgStageMbps > 0 ? Number((avgStageMbps * 0.65 + instantMbps * 0.35).toFixed(2)) : instantMbps,
          });
          lastTickAt = now;
          lastTickBytes = received;
        }
      }
    } else {
      const buf = await res.arrayBuffer();
      received = buf.byteLength;
    }

    const totalMs = Math.max(1, performance.now() - tStart);
    return {
      bytes: received,
      durationMs: totalMs,
      mbps: computeMbps(received, totalMs),
      partial: false,
    };
  } catch (err) {
    if (isAbortFromParent(err, signal)) throw err;
    const totalMs = Math.max(1, performance.now() - tStart);
    const wrapped = linked.didTimeout() ? new Error('Timeout mengunduh paket uji') : err;
    if (received >= 100_000 && totalMs >= 200) {
      wrapped.partialResult = {
        bytes: received,
        durationMs: totalMs,
        mbps: computeMbps(received, totalMs),
        partial: true,
      };
    }
    throw wrapped;
  } finally {
    linked.cleanup();
  }
}

async function runDownloadPhase(signal, onProgress, initialMode = 'cloudflare') {
  const stageSizes = [250_000, 1_500_000, 5_000_000, 10_000_000];
  let mode = initialMode;
  let usedFallback = initialMode === 'origin';
  const allowOrigin = isOriginFallbackAvailable();
  const stageResults = [];
  const waveSamples = [];

  for (let i = 0; i < stageSizes.length; i += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const targetBytes = stageSizes[i];
    const stageStartGlobal = i / stageSizes.length;
    let result = null;
    let lastErr = null;

    const handleTick = ({ received, mbps }) => {
      const stageFrac = Math.min(1, received / targetBytes);
      waveSamples.push(mbps);
      if (waveSamples.length > 36) waveSamples.shift();
      onProgress?.({
        mbps,
        progress: stageStartGlobal + stageFrac / stageSizes.length,
        samples: [...waveSamples],
        endpointMode: mode,
      });
    };

    try {
      result = await streamDownloadStage(targetBytes, mode, signal, handleTick);
    } catch (err) {
      if (isAbortFromParent(err, signal)) throw err;
      lastErr = err;

      // Switch to same-origin /api/speedtest fallback immediately on cross-origin failure
      if (mode === 'cloudflare' && allowOrigin) {
        mode = 'origin';
        usedFallback = true;
        try {
          result = await streamDownloadStage(targetBytes, mode, signal, handleTick);
        } catch (originErr) {
          if (isAbortFromParent(originErr, signal)) throw originErr;
          lastErr = originErr;
        }
      } else {
        // Transient retry once on the same origin endpoint
        await sleep(RETRY_BACKOFF_MS, signal);
        try {
          result = await streamDownloadStage(targetBytes, mode, signal, handleTick);
        } catch (retryErr) {
          if (isAbortFromParent(retryErr, signal)) throw retryErr;
          lastErr = retryErr;
        }
      }
    }

    if (!result) {
      // If a later stage drops after earlier stages succeeded, finish gracefully
      // using the valid throughput we already measured instead of failing the test.
      if (lastErr?.partialResult) {
        result = lastErr.partialResult;
      } else if (stageResults.length > 0) {
        break;
      } else {
        throw lastErr || new Error('Gagal mengunduh paket uji.');
      }
    }

    stageResults.push({
      bytes: result.bytes,
      durationMs: result.durationMs,
      mbps: result.mbps,
    });
    waveSamples.push(result.mbps);
    if (waveSamples.length > 36) waveSamples.shift();

    onProgress?.({
      mbps: result.mbps,
      progress: (i + 1) / stageSizes.length,
      samples: [...waveSamples],
      endpointMode: mode,
    });

    if (result.partial) {
      break;
    }

    // Skip final 10MB download if connection is under ~6 Mbps so test stays responsive on slow mobile
    if (i === 1 && result.mbps > 0 && result.mbps < 6) {
      break;
    }
  }

  return {
    mbps: computeSustainedAverageMbps({ stages: stageResults, samples: waveSamples }),
    samples: waveSamples,
    endpointMode: mode,
    usedFallback,
  };
}

function createRandomPayload(byteLength) {
  const arr = new Uint8Array(byteLength);
  // Fill pattern fast (pseudo-random prevents transparent proxy compression without crypto 64KB chunk limit)
  let seed = 0x9e3779b9;
  for (let i = 0; i < arr.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    arr[i] = seed & 0xff;
    if (i + 1 < arr.length) arr[i + 1] = (seed >>> 8) & 0xff;
    if (i + 2 < arr.length) arr[i + 2] = (seed >>> 16) & 0xff;
    if (i + 3 < arr.length) arr[i + 3] = (seed >>> 24) & 0xff;
  }
  return arr;
}

function uploadStageXhr(bytes, mode, signal, onTick) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const payload = createRandomPayload(bytes);
    let tStart = 0;
    let lastTick = 0;
    let lastLoaded = 0;

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // Ignore
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.open('POST', buildSpeedtestUrl('upload', mode), true);
    xhr.timeout = 22000;

    if (xhr.upload) {
      xhr.upload.onprogress = (evt) => {
        if (!tStart) {
          tStart = performance.now();
          lastTick = tStart;
        }
        if (!evt.lengthComputable) return;
        const now = performance.now();
        const dt = now - lastTick;
        if (dt >= 95 && evt.loaded > lastLoaded) {
          const instantMbps = computeMbps(evt.loaded - lastLoaded, dt);
          const avgMbps = computeMbps(evt.loaded, Math.max(1, now - tStart));
          onTick?.({
            loaded: evt.loaded,
            total: evt.total,
            mbps: avgMbps > 0 ? Number((avgMbps * 0.65 + instantMbps * 0.35).toFixed(2)) : instantMbps,
          });
          lastTick = now;
          lastLoaded = evt.loaded;
        }
      };
    }

    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      const totalMs = Math.max(1, performance.now() - (tStart || performance.now() - 10));
      if (xhr.status >= 200 && xhr.status < 400) {
        resolve({
          bytes,
          durationMs: totalMs,
          mbps: computeMbps(bytes, totalMs),
        });
      } else {
        reject(new Error(`Upload HTTP ${xhr.status}`));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Koneksi upload gagal'));
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Timeout pengukuran upload'));
    };

    tStart = performance.now();
    lastTick = tStart;
    xhr.send(payload);
  });
}

async function runUploadPhase(signal, onProgress, initialMode = 'cloudflare') {
  const stageSizes = [250_000, 1_000_000, 2_500_000];
  let mode = initialMode;
  let usedFallback = initialMode === 'origin';
  const allowOrigin = isOriginFallbackAvailable();
  const stageResults = [];
  const waveSamples = [];

  for (let i = 0; i < stageSizes.length; i += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const targetBytes = stageSizes[i];
    const baseProgress = i / stageSizes.length;
    let result = null;
    let lastErr = null;

    const handleTick = ({ loaded, total, mbps }) => {
      const frac = total > 0 ? Math.min(1, loaded / total) : 0;
      waveSamples.push(mbps);
      if (waveSamples.length > 36) waveSamples.shift();
      onProgress?.({
        mbps,
        progress: baseProgress + frac / stageSizes.length,
        samples: [...waveSamples],
        endpointMode: mode,
      });
    };

    try {
      result = await uploadStageXhr(targetBytes, mode, signal, handleTick);
    } catch (err) {
      if (isAbortFromParent(err, signal)) throw err;
      lastErr = err;

      if (mode === 'cloudflare' && allowOrigin) {
        mode = 'origin';
        usedFallback = true;
        try {
          result = await uploadStageXhr(targetBytes, mode, signal, handleTick);
        } catch (originErr) {
          if (isAbortFromParent(originErr, signal)) throw originErr;
          lastErr = originErr;
        }
      } else {
        await sleep(RETRY_BACKOFF_MS, signal);
        try {
          result = await uploadStageXhr(targetBytes, mode, signal, handleTick);
        } catch (retryErr) {
          if (isAbortFromParent(retryErr, signal)) throw retryErr;
          lastErr = retryErr;
        }
      }
    }

    if (!result) {
      if (stageResults.length > 0) {
        break;
      }
      throw lastErr || new Error('Koneksi upload gagal');
    }

    stageResults.push({
      bytes: result.bytes,
      durationMs: result.durationMs,
      mbps: result.mbps,
    });
    waveSamples.push(result.mbps);
    if (waveSamples.length > 36) waveSamples.shift();

    onProgress?.({
      mbps: result.mbps,
      progress: (i + 1) / stageSizes.length,
      samples: [...waveSamples],
      endpointMode: mode,
    });

    if (i === 1 && result.mbps > 0 && result.mbps < 5) {
      break;
    }
  }

  return {
    mbps: computeSustainedAverageMbps({ stages: stageResults, samples: waveSamples }),
    samples: waveSamples,
    endpointMode: mode,
    usedFallback,
  };
}

export async function runInternetSpeedtest({ signal, onUpdate }) {
  const envPromise = fetchSpeedtestEnvironment(signal);
  let activePhase = 'ping';

  try {
    onUpdate?.({ phase: 'ping', phaseLabel: 'Mengukur Ping & Jitter...', liveMbps: 0, progress: 0.05 });
    const latency = await runLatencyPhase(signal, (stats, latestRtt, pct) => {
      onUpdate?.({
        phase: 'ping',
        phaseLabel: `Mengukur Ping (${stats.sampleCount}/8)...`,
        pingMs: stats.avgMs,
        minPingMs: stats.minMs,
        jitterMs: stats.jitterMs,
        liveMbps: Math.round(latestRtt),
        progress: 0.05 + pct * 0.15,
      });
    });

    activePhase = 'download';
    onUpdate?.({
      phase: 'download',
      phaseLabel: 'Mengukur Kecepatan Download...',
      pingMs: latency.stats.avgMs,
      minPingMs: latency.stats.minMs,
      jitterMs: latency.stats.jitterMs,
      liveMbps: 0,
      progress: 0.22,
      samples: [],
    });

    let dlTail = [];
    const download = await runDownloadPhase(
      signal,
      ({ mbps, progress, samples, endpointMode }) => {
        dlTail = samples.slice(-16);
        onUpdate?.({
          phase: 'download',
          phaseLabel:
            endpointMode === 'origin'
              ? 'Mengukur Download (Jalur Cadangan)...'
              : 'Mengukur Kecepatan Download...',
          pingMs: latency.stats.avgMs,
          minPingMs: latency.stats.minMs,
          jitterMs: latency.stats.jitterMs,
          downloadMbps: mbps,
          liveMbps: mbps,
          progress: 0.22 + progress * 0.42,
          samples,
        });
      },
      latency.endpointMode
    );

    // Measure loaded latency right after heavy download using the active healthy endpoint
    let loadedLatencyMs = latency.stats.avgMs;
    try {
      const loadedRtt = await measureSinglePing(
        buildSpeedtestUrl('ping', download.endpointMode, { nonce: `l${Date.now()}` }),
        signal
      );
      loadedLatencyMs = Math.round(loadedRtt);
    } catch {
      // Keep idle ping
    }

    activePhase = 'upload';
    onUpdate?.({
      phase: 'upload',
      phaseLabel: 'Mengukur Kecepatan Upload...',
      pingMs: latency.stats.avgMs,
      minPingMs: latency.stats.minMs,
      loadedLatencyMs,
      jitterMs: latency.stats.jitterMs,
      downloadMbps: download.mbps,
      liveMbps: 0,
      progress: 0.66,
      samples: dlTail,
    });

    const upload = await runUploadPhase(
      signal,
      ({ mbps, progress, samples, endpointMode }) => {
        onUpdate?.({
          phase: 'upload',
          phaseLabel:
            endpointMode === 'origin'
              ? 'Mengukur Upload (Jalur Cadangan)...'
              : 'Mengukur Kecepatan Upload...',
          pingMs: latency.stats.avgMs,
          minPingMs: latency.stats.minMs,
          loadedLatencyMs,
          jitterMs: latency.stats.jitterMs,
          downloadMbps: download.mbps,
          uploadMbps: mbps,
          liveMbps: mbps,
          progress: 0.66 + progress * 0.32,
          samples: [...dlTail, ...samples].slice(-28),
        });
      },
      download.endpointMode
    );

    const env = await envPromise;
    const usedFallback = Boolean(latency.usedFallback || download.usedFallback || upload.usedFallback);
    const quality = evaluateConnectionQuality({
      downloadMbps: download.mbps,
      uploadMbps: upload.mbps,
      pingMs: latency.stats.avgMs,
      jitterMs: latency.stats.jitterMs,
    });

    return {
      phase: 'done',
      phaseLabel: 'Pengujian Selesai',
      pingMs: latency.stats.avgMs,
      minPingMs: latency.stats.minMs,
      loadedLatencyMs,
      jitterMs: latency.stats.jitterMs,
      downloadMbps: download.mbps,
      uploadMbps: upload.mbps,
      liveMbps: download.mbps,
      progress: 1,
      endpointMode: upload.endpointMode,
      usedFallback,
      env: usedFallback && !env.coloCode
        ? { ...env, serverLabel: 'Manifestudio Edge (Jalur Cadangan)' }
        : env,
      quality,
      completedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (isAbortFromParent(err, signal)) throw err;
    throw new Error(formatSpeedtestError(err, activePhase));
  }
}

/**
 * Animated 240-degree High-DPI Speedometer Canvas Gauge
 */
export function createSpeedometerGauge(canvas) {
  const ctx = canvas.getContext('2d');
  let targetValue = 0;
  let currentValue = 0;
  let currentMode = 'idle'; // 'idle' | 'ping' | 'download' | 'upload' | 'done'
  let rafId = null;
  let destroyed = false;

  const START_ANGLE = Math.PI * 0.78;
  const END_ANGLE = Math.PI * 2.22;
  const SWEEP = END_ANGLE - START_ANGLE;
  const TICKS = [0, 5, 10, 25, 50, 100, 250, 500, 1000];

  function getPalette() {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const accentColor =
      currentMode === 'upload'
        ? '#10B981'
        : currentMode === 'ping'
        ? '#F59E0B'
        : '#38BDF8';
    const accentGlow =
      currentMode === 'upload'
        ? 'rgba(16, 185, 129, 0.34)'
        : currentMode === 'ping'
        ? 'rgba(245, 158, 11, 0.34)'
        : 'rgba(56, 189, 248, 0.34)';

    return {
      isLight,
      track: isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(248, 250, 252, 0.09)',
      tick: isLight ? 'rgba(15, 23, 42, 0.35)' : 'rgba(226, 232, 240, 0.35)',
      label: isLight ? '#475569' : '#94A3B8',
      valueInk: isLight ? '#0F172A' : '#F8FAFC',
      unitInk: isLight ? '#64748B' : '#94A3B8',
      needle: isLight ? '#0F172A' : '#F8FAFC',
      centerCap: isLight ? '#E2E8F0' : '#1E293B',
      accent: accentColor,
      accentGlow,
    };
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(240, Math.round(rect.width || 300));
    const h = Math.max(195, Math.round(rect.height || 235));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function draw() {
    if (destroyed) return;
    const { w, h } = resize();
    const pal = getPalette();
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h * 0.56;
    const radius = Math.min(w * 0.41, h * 0.48);

    // Ratio: ping animates softly between 0..150ms -> 0..0.45 so user sees motion cleanly
    const ratio =
      currentMode === 'ping'
        ? Math.min(0.6, Math.max(0.06, currentValue / 140))
        : speedToGaugeRatio(currentValue);

    // Outer muted track
    ctx.beginPath();
    ctx.arc(cx, cy, radius, START_ANGLE, END_ANGLE);
    ctx.strokeStyle = pal.track;
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Active glowing progress arc
    if (ratio > 0.002) {
      const valAngle = START_ANGLE + SWEEP * ratio;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, START_ANGLE, valAngle);
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 14;
      ctx.lineCap = 'round';
      ctx.shadowColor = pal.accentGlow;
      ctx.shadowBlur = 14;
      ctx.stroke();
      ctx.restore();
    }

    // Scale ticks + labels
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const segments = TICKS.length - 1;
    for (let i = 0; i < TICKS.length; i += 1) {
      const angle = START_ANGLE + (SWEEP * i) / segments;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      const rInner = radius - 17;
      const rOuter = radius - 11;
      ctx.beginPath();
      ctx.moveTo(cx + cos * rInner, cy + sin * rInner);
      ctx.lineTo(cx + cos * rOuter, cy + sin * rOuter);
      ctx.strokeStyle = pal.tick;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      const rLabel = radius - 29;
      ctx.fillStyle = pal.label;
      ctx.fillText(String(TICKS[i]), cx + cos * rLabel, cy + sin * rLabel);
    }

    // Spring needle
    const needleAngle = START_ANGLE + SWEEP * ratio;
    const tipR = radius - 16;
    const tailR = 12;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx - Math.cos(needleAngle) * tailR, cy - Math.sin(needleAngle) * tailR);
    ctx.lineTo(cx + Math.cos(needleAngle) * tipR, cy + Math.sin(needleAngle) * tipR);
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Hub cap
    ctx.beginPath();
    ctx.arc(cx, cy, 8, 0, Math.PI * 2);
    ctx.fillStyle = pal.centerCap;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = pal.accent;
    ctx.stroke();
    ctx.restore();

    // Primary digital readout inside lower-center cavity
    const formatted =
      currentMode === 'ping'
        ? String(Math.round(currentValue))
        : currentValue >= 100
        ? currentValue.toFixed(0)
        : currentValue.toFixed(1);
    const unit = currentMode === 'ping' ? 'ms (Ping)' : 'Mbps';

    ctx.fillStyle = pal.valueInk;
    ctx.font = '800 32px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(formatted, cx, cy + radius * 0.42);

    ctx.fillStyle = pal.unitInk;
    ctx.font = '600 12px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(unit, cx, cy + radius * 0.66);
  }

  function step() {
    if (destroyed) return;
    const diff = targetValue - currentValue;
    if (Math.abs(diff) > 0.08) {
      currentValue += diff * 0.18;
      draw();
      rafId = requestAnimationFrame(step);
    } else {
      currentValue = targetValue;
      draw();
      rafId = null;
    }
  }

  function ensureAnim() {
    if (!rafId && !destroyed) {
      rafId = requestAnimationFrame(step);
    }
  }

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => draw()) : null;
  ro?.observe(canvas);
  draw();

  return {
    setValue(val, mode = currentMode) {
      targetValue = Math.max(0, Number(val) || 0);
      currentMode = mode;
      ensureAnim();
    },
    redraw() {
      draw();
    },
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      ro?.disconnect();
    },
  };
}
