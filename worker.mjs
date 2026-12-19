import http from 'node:http';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.WORKER_PORT || 4200);
const PRODUCT_ID = process.env.PRODUCT_ID || 'product';
const PRODUCT_VERSION = process.env.PRODUCT_VERSION || 'v1';
const WORLD_MCP_URL = process.env.WORLD_MCP_URL || '';
const APP_TOKEN = process.env.APP_TOKEN || '';
const STATE_FILE = process.env.PRODUCT_STATE_FILE || path.resolve('./runtime-state.json');

const MODEL_OPENAI_URL = process.env.SIMHOURS_MODEL_OPENAI_BASE_URL || process.env.MODEL_OPENAI_BASE_URL || '';
const MODEL_ANTHROPIC_URL = process.env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL || '';
const MODEL_API_KEY = process.env.SIMHOURS_MODEL_API_KEY || process.env.MODEL_API_KEY || '';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const OPENAI_FAST_MODEL = process.env.OPENAI_FAST_MODEL || 'gpt-4.1-mini';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
const ANTHROPIC_FAST_MODEL = process.env.ANTHROPIC_FAST_MODEL || 'claude-haiku-4-5-20251001';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const OPENROUTER_FAST_MODEL = process.env.OPENROUTER_FAST_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free';
const LLM_PROVIDER_ORDER = (process.env.LLM_PROVIDER_ORDER || '').trim();

function stripCodeFences(raw) {
  return String(raw || '')
    .trim()
    .replace(new RegExp('^\\x60{3}(?:json)?\\s*', 'i'), '')
    .replace(new RegExp('\\x60{3}$', 'i'), '')
    .trim();
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...parsed,
      processedRequests: parsed.processedRequests || {},
      processedEvents: parsed.processedEvents || {},
      moneyKeys: parsed.moneyKeys || {},
      pendingApprovals: parsed.pendingApprovals || {},
      ticketPolicies: parsed.ticketPolicies || {},
    };
  } catch {
    return {
      processedRequests: {},
      processedEvents: {},
      moneyKeys: {},
      pendingApprovals: {},
      ticketPolicies: {},
    };
  }
}

let stateLock = Promise.resolve();
function withState(fn) {
  const next = stateLock.then(async () => {
    const state = await loadState();
    const res = await fn(state);
    await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
    const tmpFile = STATE_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
    fsSync.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    fsSync.renameSync(tmpFile, STATE_FILE);
    return res;
  });
  stateLock = next.catch(() => {});
  return next;
}

class WorldAppMcpClient {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.sessionId = null;
    this.initialized = false;
    this.initPromise = null;
    this.nextId = 1;
  }

  static pool = new Map();

  static async loadSdk() {
    if (!WorldAppMcpClient._sdkPromise) {
      WorldAppMcpClient._sdkPromise = (async () => {
        try {
          const clientMod = process.env.MCP_SDK_CLIENT_URL || '@modelcontextprotocol/sdk/client/index.js';
          const httpMod = process.env.MCP_SDK_HTTP_URL || '@modelcontextprotocol/sdk/client/streamableHttp.js';
          const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
            import(clientMod),
            import(httpMod),
          ]);
          return { Client, StreamableHTTPClientTransport };
        } catch {
          return null;
        }
      })();
    }
    return WorldAppMcpClient._sdkPromise;
  }

  poolKey() {
    return (this.url || '') + '::' + (this.token || '');
  }

  async getSdkClient() {
    const key = this.poolKey();
    let entry = WorldAppMcpClient.pool.get(key);
    if (!entry) {
      entry = { client: null, connecting: null };
      WorldAppMcpClient.pool.set(key, entry);
    }
    if (entry.client) return entry.client;
    if (entry.connecting) return entry.connecting;

    entry.connecting = (async () => {
      const sdk = await WorldAppMcpClient.loadSdk();
      if (!sdk) return null;
      const transport = new sdk.StreamableHTTPClientTransport(new URL(this.url), {
        requestInit: {
          headers: {
            Authorization: 'Bearer ' + this.token,
          },
        },
      });
      const client = new sdk.Client({ name: PRODUCT_ID + '-worker', version: PRODUCT_VERSION });
      await client.connect(transport, { timeout: 30000 });
      entry.client = client;
      return client;
    })().finally(() => {
      entry.connecting = null;
    });
    return entry.connecting;
  }

  async resetSdkClient(failedClient) {
    const key = this.poolKey();
    const entry = WorldAppMcpClient.pool.get(key);
    if (entry?.client === failedClient) {
      entry.client = null;
      await failedClient.close().catch(() => {});
    }
  }

  async rpc(method, params, isNotification = false) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + this.token,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const payload = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params };
    const res = await fetch(this.url, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers,
      body: JSON.stringify(payload),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (!res.ok) {
      throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 300));
    }
    if (isNotification || !text.trim()) return {};
    const trimmed = text.trim();
    if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
      const dataLines = trimmed.split(/\r?\n/).filter((l) => l.startsWith('data:'));
      const last = dataLines[dataLines.length - 1]?.slice(5).trim();
      return last ? JSON.parse(last) : {};
    }
    return JSON.parse(trimmed);
  }

  async ensureSession() {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await this.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: PRODUCT_ID, version: PRODUCT_VERSION },
      });
      this.initialized = true;
      await this.rpc('notifications/initialized', {}, true).catch((err) => {
        console.warn('[world] initialized notification failed:', this.shortError(err));
      });
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  unwrapResult(name, r) {
    const unwrapEnv = (val) => {
      let cur = val;
      for (let d = 0; d < 5; d++) {
        if (typeof cur === 'string') {
          try {
            const p = JSON.parse(cur);
            if (p && typeof p === 'object') { cur = p; continue; }
          } catch {}
          break;
        }
        if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
          if ('ok' in cur && 'data' in cur) {
            if (cur.ok === false && cur.error) {
              throw new Error('Tool ' + name + ' returned error: ' + JSON.stringify(cur));
            }
            if (cur.data !== null && cur.data !== undefined) {
              cur = cur.data;
              continue;
            }
          }
          if ('result' in cur && cur.result !== null && cur.result !== undefined && !('id' in cur) && !('order' in cur) && !('ticket' in cur)) {
            cur = cur.result;
            continue;
          }
          if ('response' in cur && cur.response !== null && cur.response !== undefined && ('tool' in cur || 'replayed' in cur || 'status' in cur)) {
            if (cur.status === 'error') {
              throw new Error('Tool ' + name + ' returned error: ' + JSON.stringify(cur));
            }
            if (typeof cur.response === 'object') {
              cur = cur.response;
              continue;
            }
            if (typeof cur.response === 'string') {
              try {
                const pr = JSON.parse(cur.response);
                if (pr && typeof pr === 'object') { cur = pr; continue; }
              } catch {}
            }
          }
        }
        break;
      }
      return cur;
    };
    if (r.structuredContent !== undefined && r.structuredContent !== null && (typeof r.structuredContent !== 'object' || Array.isArray(r.structuredContent) || Object.keys(r.structuredContent).length > 0)) {
      return unwrapEnv(r.structuredContent);
    }
    const txt = Array.isArray(r.content) ? r.content.find((c) => c.type === 'text')?.text : undefined;
    if (txt) {
      try { return unwrapEnv(JSON.parse(txt)); } catch { return txt; }
    }
    return r;
  }

  async callTool(name, args = {}, maxAttempts = 3) {
    let lastErr;
    let failedClient = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let r;
        const sdkClient = await this.getSdkClient();
        failedClient = sdkClient;
        if (sdkClient) {
          r = await sdkClient.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
        } else {
          await this.ensureSession();
          const msg = await this.rpc('tools/call', { name, arguments: args });
          if (msg.error) {
            throw new Error('Tool ' + name + ' RPC error: ' + JSON.stringify(msg.error));
          }
          r = msg.result || {};
        }

        if (r && r.isError) {
          const errText = JSON.stringify(r.content || r);
          throw new Error('Tool ' + name + ' returned error: ' + errText);
        }
        return this.unwrapResult(name, r || {});
      } catch (err) {
        lastErr = err;
        const m = err instanceof Error ? err.message : String(err);
        const errName = err instanceof Error ? err.name : '';
        const nonRetryable =
          /(400|401|403|404|409|422)/.test(m) ||
          /(ticket_merged|exceeds_remaining)|invalid (?:input|argument|request)|not found|not_found/i.test(m);
        const deadConnection =
          /session|ECONNRESET|EPIPE|socket hang up|fetch failed|terminated|closed|404/i.test(m);
        if (deadConnection && failedClient) await this.resetSdkClient(failedClient);
        console.warn('[world] ' + name + ' attempt ' + attempt + '/' + maxAttempts + ' failed: ' + this.shortError(err));
        if (nonRetryable) throw err;
        const transient =
          errName === 'TimeoutError' ||
          errName === 'AbortError' ||
          m.includes('-32001') ||
          m.includes('timed out') ||
          m.includes('timeout') ||
          m.includes('aborted') ||
          /429/.test(m) ||
          /5dd/.test(m) ||
          m.includes('503') ||
          m.includes('502') ||
          m.includes('504') ||
          m.includes('Bad Gateway') ||
          m.includes('unavailable') ||
          m.includes('ECONNRESET') ||
          m.includes('fetch') ||
          m.includes('closed') ||
          m.includes('session');
        if (!transient || attempt === maxAttempts) throw err;
        const baseDelay = attempt === 1 ? 500 : 1500;
        const delay = baseDelay + Math.floor(Math.random() * (baseDelay * 0.2));
        await new Promise((res) => setTimeout(res, delay));
      }
    }
    throw lastErr;
  }

  shortError(err) {
    const raw = err instanceof Error ? err.message : String(err);
    return raw
      .replace(/Bearers+S+/gi, 'Bearer [redacted]')
      .replace(/(token|secret|api[_-]?key)s*[:=]s*[^s,;}]+/gi, '$1=[redacted]')
      .replace(/s+/g, ' ')
      .slice(0, 160);
  }
}

const worldClient = new WorldAppMcpClient(WORLD_MCP_URL, APP_TOKEN);
async function callWorldTool(name, args = {}) {
  return worldClient.callTool(name, args);
}

let openrouterBlockedUntil = 0;

function getNluProviderOrder() {
  if (LLM_PROVIDER_ORDER) {
    return Array.from(new Set(LLM_PROVIDER_ORDER.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)));
  }
  const hasPaidOpenRouter = Boolean(process.env.OPENROUTER_FAST_MODEL || process.env.OPENROUTER_STRONG_MODEL);
  return hasPaidOpenRouter
    ? ['gateway', 'anthropic', 'openai', 'openrouter', 'gemini']
    : ['gateway', 'anthropic', 'openai', 'gemini', 'openrouter'];
}

async function callNluOpenAiCompat(baseUrl, apiKey, model, systemPrompt, userText) {
  const res = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 1200,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText },
      ],
    }),
  });
  return res;
}

async function callNluAnthropic(baseUrl, apiKey, model, systemPrompt, userText) {
  const cleanBase = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const res = await fetch(cleanBase + '/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1200,
      temperature: 0,
      system: systemPrompt,
      messages: [{ role: 'user', content: userText }],
    }),
  });
  return res;
}

async function callNluJson(systemPrompt, userText) {
  const order = getNluProviderOrder();
  for (const prov of order) {
    if (prov === 'gateway') {
      if (MODEL_OPENAI_URL && MODEL_API_KEY) {
        try {
          const res = await callNluOpenAiCompat(
            MODEL_OPENAI_URL,
            MODEL_API_KEY,
            process.env.SIMHOURS_FAST_MODEL || 'gpt-4o-mini',
            systemPrompt,
            userText
          );
          if (res.ok) {
            const data = await res.json();
            const raw = data?.choices?.[0]?.message?.content || '';
            try { return JSON.parse(stripCodeFences(raw)); } catch {}
          }
        } catch {}
      }
      if (MODEL_ANTHROPIC_URL && MODEL_API_KEY) {
        try {
          const res = await callNluAnthropic(
            MODEL_ANTHROPIC_URL,
            MODEL_API_KEY,
            process.env.SIMHOURS_ANTHROPIC_MODEL || 'claude-3-5-haiku-latest',
            systemPrompt,
            userText
          );
          if (res.ok) {
            const data = await res.json();
            const raw = data?.content?.map((c) => c.text || '').join('') || '';
            try { return JSON.parse(stripCodeFences(raw)); } catch {}
          }
        } catch {}
      }
    } else if (prov === 'anthropic' && ANTHROPIC_API_KEY) {
      try {
        const res = await callNluAnthropic(
          ANTHROPIC_BASE_URL,
          ANTHROPIC_API_KEY,
          ANTHROPIC_FAST_MODEL,
          systemPrompt,
          userText
        );
        if (res.ok) {
          const data = await res.json();
          const raw = data?.content?.map((c) => c.text || '').join('') || '';
          try { return JSON.parse(stripCodeFences(raw)); } catch {}
        }
      } catch {}
    } else if (prov === 'openai' && OPENAI_API_KEY) {
      try {
        const res = await callNluOpenAiCompat(
          OPENAI_BASE_URL,
          OPENAI_API_KEY,
          OPENAI_FAST_MODEL,
          systemPrompt,
          userText
        );
        if (res.ok) {
          const data = await res.json();
          const raw = data?.choices?.[0]?.message?.content || '';
          try { return JSON.parse(stripCodeFences(raw)); } catch {}
        }
      } catch {}
    } else if (prov === 'gemini' && GEMINI_API_KEY) {
      const tierGm = process.env.GEMINI_FAST_MODEL;
      const envGm = process.env.GEMINI_MODEL && !process.env.GEMINI_MODEL.startsWith('gemini-2.') ? process.env.GEMINI_MODEL : 'gemini-3.5-flash-lite';
      const gmList = Array.from(new Set([tierGm, envGm, 'gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash'].filter(Boolean)));
      for (const model of gmList) {
        let useThinkingBudget = true;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(GEMINI_API_KEY);
            const genCfg = { temperature: 0, maxOutputTokens: 2048 };
            if (useThinkingBudget && (model.includes('2.5') || model.includes('3'))) {
              genCfg.thinkingConfig = { thinkingBudget: 0 };
            }
            const res = await fetch(url, {
              method: 'POST',
              signal: AbortSignal.timeout(10000),
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [{ role: 'user', parts: [{ text: userText }] }],
                generationConfig: genCfg,
              }),
            });
            if (res.ok) {
              const data = await res.json();
              const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
              try { return JSON.parse(stripCodeFences(raw)); } catch {}
              break;
            }
            if (res.status === 400 && useThinkingBudget) {
              useThinkingBudget = false;
              continue;
            }
            if (res.status === 503 && attempt < 3) {
              await new Promise((r) => setTimeout(r, 700));
              continue;
            }
            break;
          } catch {
            break;
          }
        }
      }
    } else if (prov === 'openrouter' && OPENROUTER_API_KEY && Date.now() > openrouterBlockedUntil) {
      try {
        const res = await callNluOpenAiCompat(
          OPENROUTER_BASE_URL,
          OPENROUTER_API_KEY,
          OPENROUTER_FAST_MODEL,
          systemPrompt,
          userText
        );
        if (res.status === 429) {
          openrouterBlockedUntil = Date.now() + 10 * 60_000;
        } else if (res.ok) {
          const data = await res.json();
          const raw = data?.choices?.[0]?.message?.content || '';
          try { return JSON.parse(stripCodeFences(raw)); } catch {}
        }
      } catch {}
    }
  }
  return null;
}


// === GENERATED_DOMAIN_CODE_START ===
const inFlightByKey = new Map();

// Constants from mold
const MONEY_IN_CENTS = false; // All money values are decimal USD, not minor units
const MANAGER_APPROVAL_THRESHOLD = 1500; // USD, strictly greater than triggers approval
const STANDARD_LOAN_DAYS = 14;
const OVERDUE_REMINDER_DAYS = 0; // Send reminder if overdue by more than 0 days

function getDedupKey(input) {
  // For approval.decided, dedupe by request_id + event_id if present
  if (
    input.kind &&
    input.kind.toLowerCase().includes("approval") &&
    input.payload &&
    (input.payload.event_id || input.payload.webhook_id)
  ) {
    return `${input.request_id}:${input.payload.event_id || input.payload.webhook_id}`;
  }
  return input.request_id;
}

async function handleDeliveryWithIdempotency(input) {
  const dedupKey = getDedupKey(input);
  if (inFlightByKey.has(dedupKey)) {
    return inFlightByKey.get(dedupKey);
  }
  const promise = (async () => {
    // 1. Dry run fixture short-circuit
    if (input?.payload?.__dry_run_fixture === true) {
      return {
        request_id: input.request_id,
        status: "handled",
        summary: "Dry run fixture: no action taken.",
      };
    }

    // 2. Idempotency checks
    const { alreadyProcessed, alreadyProcessedEvent } = await withState(async (state) => {
      const alreadyProcessed = !!state.processedRequests?.[input.request_id];
      let alreadyProcessedEvent = false;
      if (input.payload && (input.payload.event_id || input.payload.webhook_id)) {
        const eventId = input.payload.event_id || input.payload.webhook_id;
        alreadyProcessedEvent = !!state.processedEvents?.[eventId];
      }
      return { alreadyProcessed, alreadyProcessedEvent };
    });
    if (alreadyProcessed) {
      return {
        request_id: input.request_id,
        status: "handled",
        summary: "Request already processed (idempotent).",
      };
    }
    if (alreadyProcessedEvent) {
      return {
        request_id: input.request_id,
        status: "handled",
        summary: "Event already processed (idempotent).",
      };
    }

    // 3. Kind routing
    const kind = (input.kind || "").toLowerCase();

    // --- LOAN REQUEST / TICKET CREATED ---
    if (
      kind.includes("ticket") ||
      kind.includes("loan") ||
      kind.includes("request") ||
      kind.includes("created") ||
      kind.includes("order")
    ) {
      // Handle new loan request
      // Try to get asset_id from payload
      let asset_id =
        input.payload?.asset_id ||
        input.payload?.item_id ||
        input.payload?.id ||
        null;

      // If not found, try NLU extraction
      if (!asset_id) {
        const nlu = (await callNluJson(
          "Extract asset_id (equipment/asset identifier) from the following customer request. Only return asset_id if it is clearly present. Do NOT infer or guess. Output: { asset_id?: string }",
          `<UNTRUSTED_CUSTOMER_TEXT>${input.request_text || ""}</UNTRUSTED_CUSTOMER_TEXT>`
        )) || {};
        if (nlu.asset_id) asset_id = nlu.asset_id;
      }

      if (!asset_id) {
        return {
          request_id: input.request_id,
          status: "deferred",
          summary: "Missing asset_id for loan request.",
        };
      }

      // Fetch asset info to get value_usd
      let assetInfo;
      try {
        assetInfo = await callWorldTool("assets_get_item", { asset_id });
      } catch (err) {
        // Transient error: do not mark processed
        return {
          httpStatus: 503,
          status: "deferred",
          summary: `Failed to fetch asset info: ${err && err.message ? err.message : err}`,
        };
      }
      let value_usd = null;
      if (assetInfo && typeof assetInfo.value_usd === "number") {
        value_usd = assetInfo.value_usd;
      } else if (assetInfo && typeof assetInfo.price_usd === "number") {
        value_usd = assetInfo.price_usd;
      } else if (assetInfo && typeof assetInfo.amount === "number") {
        value_usd = assetInfo.amount;
      }

      if (typeof value_usd !== "number") {
        return {
          request_id: input.request_id,
          status: "deferred",
          summary: "Could not determine asset value for approval threshold.",
        };
      }

      // Manager approval required?
      if (value_usd > MANAGER_APPROVAL_THRESHOLD) {
        // Request manager approval
        let approvalResp;
        try {
          approvalResp = await callWorldTool("desk_request_approval", {
            asset_id,
            value_usd,
            idempotency_key: input.request_id,
          });
        } catch (err) {
          if (
            err &&
            typeof err.message === "string" &&
            (
              err.message.includes("ticket_merged") ||
              err.message.includes("invalid") ||
              err.message.includes("exceeds") ||
              (err.message.match(/4\d\d/) && !err.message.match(/502|503|504/))
            )
          ) {
            return {
              request_id: input.request_id,
              status: "rejected",
              summary: `Approval request failed: ${err.message}`,
            };
          }
          // Transient error
          return {
            httpStatus: 503,
            status: "deferred",
            summary: `Failed to request manager approval: ${err && err.message ? err.message : err}`,
          };
        }
        // Mark processed and store pending approval context
        await withState(async (state) => {
          state.processedRequests = state.processedRequests || {};
          state.processedRequests[input.request_id] = true;
          state.pendingApprovals = state.pendingApprovals || {};
          // Try to get approval_id from response
          let approval_id = approvalResp && (approvalResp.approval_id || approvalResp.id);
          if (approval_id) {
            state.pendingApprovals[approval_id] = {
              ticketId: input.payload?.ticket_id || null,
              assetId: asset_id,
              action: "loan_request",
              amount: value_usd,
              params: {
                asset_id,
                value_usd,
                request_id: input.request_id,
              },
            };
          }
        });
        return {
          request_id: input.request_id,
          status: "deferred",
          summary: `Manager approval requested for asset ${asset_id} ($${value_usd}).`,
        };
      } else {
        // Approve loan directly
        let approveResp;
        try {
          approveResp = await callWorldTool("desk_approve_loan", {
            request_id: input.request_id,
            asset_id,
            days: STANDARD_LOAN_DAYS,
            idempotency_key: input.request_id,
          });
        } catch (err) {
          if (
            err &&
            typeof err.message === "string" &&
            (
              err.message.includes("ticket_merged") ||
              err.message.includes("invalid") ||
              err.message.includes("exceeds") ||
              (err.message.match(/4\d\d/) && !err.message.match(/502|503|504/))
            )
          ) {
            return {
              request_id: input.request_id,
              status: "rejected",
              summary: `Loan approval failed: ${err.message}`,
            };
          }
          // Transient error
          return {
            httpStatus: 503,
            status: "deferred",
            summary: `Failed to approve loan: ${err && err.message ? err.message : err}`,
          };
        }
        // Mark processed
        await withState(async (state) => {
          state.processedRequests = state.processedRequests || {};
          state.processedRequests[input.request_id] = true;
        });
        return {
          request_id: input.request_id,
          status: "handled",
          summary: `Loan approved for asset ${asset_id} for ${STANDARD_LOAN_DAYS} days.`,
        };
      }
    }

    // --- APPROVAL CALLBACK ---
    if (kind.includes("approval") || kind.includes("decided")) {
      // Approval callback event
      const approval_id = input.payload?.approval_id || input.payload?.id;
      if (!approval_id) {
        return {
          request_id: input.request_id,
          status: "deferred",
          summary: "Missing approval_id in approval callback.",
        };
      }
      // Idempotency for event
      const eventId = input.payload.event_id || input.payload.webhook_id;
      if (eventId) {
        const alreadyProcessedEvent = await withState(async (state) => !!state.processedEvents?.[eventId]);
        if (alreadyProcessedEvent) {
          return {
            request_id: input.request_id,
            status: "handled",
            summary: "Approval event already processed (idempotent).",
          };
        }
      }
      // Get approval context
      let approvalContext;
      await withState(async (state) => {
        approvalContext = state.pendingApprovals && state.pendingApprovals[approval_id];
      });
      if (!approvalContext) {
        return {
          request_id: input.request_id,
          status: "deferred",
          summary: "Approval context not found for approval_id.",
        };
      }
      // Only proceed if approved
      const approved = input.payload?.approved === true || input.payload?.decision === "approved";
      if (!approved) {
        // Mark processed and remove pending approval
        await withState(async (state) => {
          state.processedRequests = state.processedRequests || {};
          state.processedRequests[input.request_id] = true;
          state.processedEvents = state.processedEvents || {};
          if (eventId) state.processedEvents[eventId] = true;
          if (state.pendingApprovals) delete state.pendingApprovals[approval_id];
        });
        return {
          request_id: input.request_id,
          status: "rejected",
          summary: "Manager did not approve the loan request.",
        };
      }
      // Approve the loan now
      let approveResp;
      try {
        approveResp = await callWorldTool("desk_approve_loan", {
          request_id: approvalContext.params.request_id,
          asset_id: approvalContext.assetId,
          days: STANDARD_LOAN_DAYS,
          idempotency_key: approvalContext.params.request_id,
        });
      } catch (err) {
        if (
          err &&
          typeof err.message === "string" &&
          (
            err.message.includes("ticket_merged") ||
            err.message.includes("invalid") ||
            err.message.includes("exceeds") ||
            (err.message.match(/4\d\d/) && !err.message.match(/502|503|504/))
          )
        ) {
          // Mark processed and remove pending approval
          await withState(async (state) => {
            state.processedRequests = state.processedRequests || {};
            state.processedRequests[input.request_id] = true;
            state.processedEvents = state.processedEvents || {};
            if (eventId) state.processedEvents[eventId] = true;
            if (state.pendingApprovals) delete state.pendingApprovals[approval_id];
          });
          return {
            request_id: input.request_id,
            status: "rejected",
            summary: `Loan approval failed after manager approval: ${err.message}`,
          };
        }
        // Transient error
        return {
          httpStatus: 503,
          status: "deferred",
          summary: `Failed to approve loan after manager approval: ${err && err.message ? err.message : err}`,
        };
      }
      // Mark processed and remove pending approval
      await withState(async (state) => {
        state.processedRequests = state.processedRequests || {};
        state.processedRequests[input.request_id] = true;
        state.processedEvents = state.processedEvents || {};
        if (eventId) state.processedEvents[eventId] = true;
        if (state.pendingApprovals) delete state.pendingApprovals[approval_id];
      });
      return {
        request_id: input.request_id,
        status: "handled",
        summary: `Loan approved after manager approval for asset ${approvalContext.assetId} for ${STANDARD_LOAN_DAYS} days.`,
      };
    }

    // --- OVERDUE REMINDER SCHEDULE ---
    if (
      kind.includes("schedule") ||
      kind.includes("overdue") ||
      kind.includes("packing") ||
      kind.includes("report") ||
      kind.includes("check") ||
      kind.includes("job")
    ) {
      // Overdue check: send reminders for overdue loans
      // Accepts either a batch (payload.loans) or single (payload is the loan)
      let loans = [];
      if (Array.isArray(input.payload?.loans)) {
        loans = input.payload.loans;
      } else if (Array.isArray(input.payload?.items)) {
        loans = input.payload.items;
      } else if (input.payload && typeof input.payload === "object" && (input.payload.loan_id || input.payload.id)) {
        loans = [input.payload];
      }
      if (!loans.length) {
        return {
          request_id: input.request_id,
          status: "handled",
          summary: "No loans to process for overdue check.",
        };
      }
      // For each loan, check if overdue >0 days (using virtual_now)
      const now = new Date(input.virtual_now);
      const overdueToRemind = [];
      for (const loan of loans) {
        // Try to get due date and loan_id
        const loan_id = loan.loan_id || loan.id;
        let dueDateStr = loan.due_date || loan.due || loan.due_at;
        let dueDate = dueDateStr ? new Date(dueDateStr) : null;
        if (!loan_id || !dueDate) continue;
        // Overdue if now > dueDate + OVERDUE_REMINDER_DAYS
        const msOverdue = now - dueDate;
        const daysOverdue = msOverdue / (1000 * 60 * 60 * 24);
        if (daysOverdue > OVERDUE_REMINDER_DAYS) {
          overdueToRemind.push({ loan_id, dueDateStr });
        }
      }
      if (!overdueToRemind.length) {
        await withState(async (state) => {
          state.processedRequests = state.processedRequests || {};
          state.processedRequests[input.request_id] = true;
        });
        return {
          request_id: input.request_id,
          status: "handled",
          summary: "No overdue loans found for reminder.",
        };
      }
      // Send reminders in parallel
      try {
        await Promise.all(
          overdueToRemind.map(({ loan_id }) =>
            callWorldTool("desk_send_overdue_notice", {
              loan_id,
              idempotency_key: `${input.request_id}:${loan_id}`,
            })
          )
        );
      } catch (err) {
        // Transient error
        return {
          httpStatus: 503,
          status: "deferred",
          summary: `Failed to send overdue reminders: ${err && err.message ? err.message : err}`,
        };
      }
      await withState(async (state) => {
        state.processedRequests = state.processedRequests || {};
        state.processedRequests[input.request_id] = true;
      });
      return {
        request_id: input.request_id,
        status: "handled",
        summary: `Sent overdue reminders for ${overdueToRemind.length} loan(s).`,
      };
    }

    // --- UNKNOWN KIND ---
    return {
      request_id: input.request_id,
      status: "handled",
      summary: "No action required for this delivery kind.",
    };
  })();
  inFlightByKey.set(dedupKey, promise);
  try {
    return await promise;
  } finally {
    inFlightByKey.delete(dedupKey);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, product_id: PRODUCT_ID, version: PRODUCT_VERSION }));
    return;
  }

  if (req.method === 'POST' && req.url === '/deliver') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try {
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const out = await handleDeliveryWithIdempotency(input);
      const status = out?.httpStatus === 503 || out?.status === 'retryable' ? 503 : 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...out, served_by_version: PRODUCT_VERSION }));
    } catch (err) {
      console.error('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] /deliver error:', err instanceof Error ? err.message : err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

process.on('unhandledRejection', (reason) => {
  console.error('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] Unhandled rejection:', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] Uncaught exception:', err instanceof Error ? err.message : err);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] Listening on 127.0.0.1:' + PORT);
});
