import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import axios from 'axios';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Nakaturo sa sarili mong Node.js server by default
const TARGET_ORIGIN = process.env.TARGET_ORIGIN || `http://localhost:${PORT}`;

// Hardcoded credentials
const HARDCODED_USERNAME = 'kharslee';
const HARDCODED_PASSWORD = '123456789';

// Mabigat na settings para sa test endpoint at loop
const REQUEST_DELAY_MS = 120;
const LOGIN_WORK_MS = 1800; // 1.8 seconds latency bawat request
const PBKDF2_ITERATIONS = 250_000; // Mabigat na CPU hashing work

// Rate limiter sa /api/login: max 15 requests bawat 10 seconds per IP
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_REQUESTS = 15;
const hitsByIp = new Map();

function simpleRateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = hitsByIp.get(ip) || { count: 0, resetAt: now + RATE_WINDOW_MS };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + RATE_WINDOW_MS;
  }

  entry.count += 1;
  hitsByIp.set(ip, entry);

  if (entry.count > RATE_MAX_REQUESTS) {
    return res.status(429).json({
      success: false,
      error: 'Too many requests — slow down',
    });
  }

  next();
}

const httpClient = axios.create({
  baseURL: TARGET_ORIGIN,
  timeout: 8000,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 4 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 4 }),
  headers: {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
  },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Mabigat na test /api/login endpoint (async delay + CPU work + rate limit)
app.get('/api/login', simpleRateLimit, async (req, res) => {
  const { user, pass } = req.query;

  // 1. Simulated slow network/DB latency
  await new Promise((resolve) => setTimeout(resolve, LOGIN_WORK_MS));

  // 2. Mabigat na CPU work bawat request
  const safePass = typeof pass === 'string' ? pass : '';
  const derivedKey = crypto.pbkdf2Sync(
    safePass,
    'heavy-login-test-salt',
    PBKDF2_ITERATIONS,
    64,
    'sha512'
  );

  if (user === HARDCODED_USERNAME && pass === HARDCODED_PASSWORD && derivedKey.length === 64) {
    return res.json({
      success: true,
      authenticated: true,
      user: HARDCODED_USERNAME,
    });
  }

  return res.status(401).json({
    success: false,
    authenticated: false,
    error: 'Invalid credentials',
  });
});

function buildCookieString(responseHeaders) {
  const setCookieList = responseHeaders?.['set-cookie'];
  if (!Array.isArray(setCookieList) || setCookieList.length === 0) {
    return '';
  }

  return setCookieList
    .map((cookieEntry) => cookieEntry.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function evaluateLoginResult(payload, httpStatus) {
  if (httpStatus < 200 || httpStatus >= 300) {
    return false;
  }

  if (typeof payload === 'boolean') {
    return payload;
  }

  if (typeof payload === 'string') {
    const normalized = payload.toLowerCase();
    const hasFailureWord = [
      'invalid',
      'fail',
      'failed',
      'incorrect',
      'error',
      'unauthorized',
      'denied',
    ].some((word) => normalized.includes(word));

    if (hasFailureWord) {
      return false;
    }

    return ['success', 'ok', 'authenticated', 'logged in', 'welcome'].some((word) =>
      normalized.includes(word)
    );
  }

  if (payload && typeof payload === 'object') {
    if (
      payload.success === false ||
      payload.ok === false ||
      payload.authenticated === false ||
      payload.loggedIn === false ||
      Boolean(payload.error)
    ) {
      return false;
    }

    if (
      payload.success === true ||
      payload.ok === true ||
      payload.authenticated === true ||
      payload.loggedIn === true ||
      Boolean(payload.token)
    ) {
      return true;
    }
  }

  return true;
}

async function requestLogin(username, password) {
  const response = await httpClient.get('/api/login', {
    params: {
      user: username,
      pass: password,
      _t: Date.now(),
    },
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
    },
  });

  return {
    status: response.status,
    data: response.data,
    cookieString: buildCookieString(response.headers),
  };
}

async function fetchRootHtml(cookieString) {
  await httpClient.get('/', {
    params: { _t: Date.now() },
    responseType: 'text',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      ...(cookieString ? { Cookie: cookieString } : {}),
    },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Tuloy-tuloy na background loop state sa server
const loopState = {
  running: false,
  stopRequested: false,
  statusText: 'Idle',
  username: HARDCODED_USERNAME,
  password: HARDCODED_PASSWORD,
  totalAttempts: 0,
  totalSuccess: 0,
  totalFailed: 0,
  lastStatusCode: null,
  lastOutcome: '--',
  startedAt: null,
  finishedAt: null,
  lastError: null,
};

async function runContinuousLoginLoop() {
  loopState.running = true;
  loopState.stopRequested = false;
  loopState.statusText = 'Running';
  loopState.totalAttempts = 0;
  loopState.totalSuccess = 0;
  loopState.totalFailed = 0;
  loopState.lastStatusCode = null;
  loopState.lastOutcome = '--';
  loopState.startedAt = new Date().toISOString();
  loopState.finishedAt = null;
  loopState.lastError = null;

  try {
    while (!loopState.stopRequested) {
      loopState.totalAttempts += 1;

      try {
        const res = await requestLogin(HARDCODED_USERNAME, HARDCODED_PASSWORD);
        const isValid = evaluateLoginResult(res.data, res.status);
        loopState.lastStatusCode = res.status;

        if (isValid) {
          await fetchRootHtml(res.cookieString).catch(() => {});
          loopState.totalSuccess += 1;
          loopState.lastOutcome = 'SUCCESS';
        } else {
          loopState.totalFailed += 1;
          loopState.lastOutcome = 'FAILED';
        }
      } catch (err) {
        loopState.totalFailed += 1;
        loopState.lastOutcome = 'ERROR';
        loopState.lastError = err.message;
      }

      if (loopState.stopRequested) break;
      if (REQUEST_DELAY_MS > 0) {
        await sleep(REQUEST_DELAY_MS);
      }
    }

    loopState.statusText = loopState.stopRequested ? 'Stopped' : 'Idle';
  } catch (err) {
    loopState.lastError = err.message;
    loopState.statusText = 'Error';
  } finally {
    loopState.running = false;
    loopState.stopRequested = false;
    loopState.finishedAt = new Date().toISOString();
  }
}

app.post('/api/start-loop', (req, res) => {
  if (loopState.running) {
    return res.status(409).json({
      ok: false,
      error: 'Tumatakbo na ang login loop sa server.',
      state: loopState,
    });
  }

  runContinuousLoginLoop();

  return res.json({
    ok: true,
    message: 'Nagsimula na ang tuloy-tuloy na login loop.',
    state: loopState,
  });
});

app.post('/api/stop-loop', (req, res) => {
  if (!loopState.running) {
    return res.json({
      ok: true,
      message: 'Walang tumatakbong loop ngayon.',
      state: loopState,
    });
  }

  loopState.stopRequested = true;
  loopState.statusText = 'Stopping...';

  return res.json({
    ok: true,
    message: 'Pinapahinto na ang loop...',
    state: loopState,
  });
});

app.get('/api/status', (req, res) => {
  res.json({ ...loopState });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (target: ${TARGET_ORIGIN})`);
});
