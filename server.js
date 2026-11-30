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

// Palitan ng TARGET_URL env kung ibang host ang ite-test (hal. https://vision.hmwsinc.com:4200)
const BASE_URL = process.env.TARGET_URL || `http://localhost:${PORT}`;

// Hardcoded credentials
const HARDCODED_USERNAME = 'kharslee';
const HARDCODED_PASSWORD = '123456789';

// Throughput tuning
const CONCURRENCY = Number(process.env.CONCURRENCY) || 10; // Ilang sabay-sabay na workers
const REQUEST_DELAY_MS = Number(process.env.REQUEST_DELAY_MS) || 5; // Maliit na delay per worker cycle
const FETCH_ROOT_ON_SUCCESS = process.env.FETCH_ROOT_ON_SUCCESS === 'true'; // Default false para mas mabilis

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: Math.max(16, CONCURRENCY * 2),
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: Math.max(16, CONCURRENCY * 2),
});

const httpClient = axios.create({
  baseURL: BASE_URL,
  timeout: 8000,
  validateStatus: () => true,
  httpAgent,
  httpsAgent,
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

app.get('/api/login', (req, res) => {
  const { user, pass } = req.query;

  if (user === HARDCODED_USERNAME && pass === HARDCODED_PASSWORD) {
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
      'too many requests',
      'rate limit',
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

const loopState = {
  running: false,
  stopRequested: false,
  statusText: 'Idle',
  targetUrl: BASE_URL,
  concurrency: CONCURRENCY,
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

async function runWorker() {
  while (!loopState.stopRequested) {
    loopState.totalAttempts += 1;

    try {
      const res = await requestLogin(HARDCODED_USERNAME, HARDCODED_PASSWORD);
      const isValid = evaluateLoginResult(res.data, res.status);
      loopState.lastStatusCode = res.status;

      if (isValid) {
        if (FETCH_ROOT_ON_SUCCESS) {
          await fetchRootHtml(res.cookieString).catch(() => {});
        }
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
}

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
    const workers = Array.from({ length: CONCURRENCY }, () => runWorker());
    await Promise.all(workers);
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
    message: `Nagsimula na ang login loop (${CONCURRENCY} workers).`,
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
  console.log(`Server running on http://localhost:${PORT} -> target: ${BASE_URL}`);
});
