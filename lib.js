import * as actionsCore from '@actions/core';
import { randomUUID as nodeRandomUUID } from 'node:crypto';

export const BROADCAST_URL = 'https://api.line.me/v2/bot/message/broadcast';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_ATTEMPTS = 3;
export const INITIAL_BACKOFF_MS = 1_000;

export async function defaultSleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function backoffMs(attempt) {
  return INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
}

export function parseTimeoutMs(raw) {
  if (raw == null || raw === '') {
    return DEFAULT_TIMEOUT_MS;
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Invalid timeout_ms: ${raw}`);
  }
  return Number(raw);
}

export function isRetryableNetworkError(error) {
  if (!error) {
    return false;
  }
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return true;
  }
  if (error.name === 'TypeError') {
    return true;
  }
  return (
    error.code === 'ECONNRESET' ||
    error.code === 'ETIMEDOUT' ||
    error.code === 'ECONNREFUSED' ||
    error.code === 'ENOTFOUND'
  );
}

export function formatLineError({ status, body, requestId }) {
  let message = '';
  let detailsText = '';
  const raw = body ?? '';

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      message = parsed.message ? String(parsed.message) : '';
      if (Array.isArray(parsed.details)) {
        detailsText = parsed.details
          .map((item) => {
            if (!item || typeof item !== 'object') {
              return '';
            }
            const property = item.property ? String(item.property) : '';
            const detailMessage = item.message ? String(item.message) : '';
            if (property && detailMessage) {
              return `${property}: ${detailMessage}`;
            }
            return property || detailMessage;
          })
          .filter(Boolean)
          .join('; ');
      }
    } else {
      message = raw;
    }
  } catch {
    message = raw;
  }

  let result = `LINE API request failed with status ${status}`;
  if (requestId) {
    result += ` (request id: ${requestId})`;
  }
  if (message) {
    result += `: ${message}`;
  }
  if (detailsText) {
    result += `; ${detailsText}`;
  }
  return result;
}

export async function run({
  core = actionsCore,
  fetchFn = (...args) => globalThis.fetch(...args),
  sleepFn = defaultSleep,
  randomUUID = nodeRandomUUID,
} = {}) {
  try {
    const token = core.getInput('channel_access_token', { required: true });
    if (!token) {
      throw new Error('Input required and not supplied: channel_access_token');
    }
    core.setSecret(token);

    const message = core.getInput('message', { required: true });
    if (!message) {
      throw new Error('Input required and not supplied: message');
    }

    const retryKeyInput = core.getInput('retry_key');
    const retryKey = retryKeyInput || randomUUID();
    const timeoutMs = parseTimeoutMs(core.getInput('timeout_ms'));

    const body = JSON.stringify({
      messages: [
        {
          type: 'text',
          text: message,
        },
      ],
    });

    let lastFailure;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const response = await fetchFn(BROADCAST_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Line-Retry-Key': retryKey,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });

        const requestId = response.headers.get('x-line-request-id') || '';
        const acceptedRequestId =
          response.headers.get('x-line-accepted-request-id') || '';
        const responseBody = await response.text();

        if (requestId) {
          core.setOutput('request_id', requestId);
        }
        if (acceptedRequestId) {
          core.setOutput('accepted_request_id', acceptedRequestId);
        }

        if (response.ok) {
          if (requestId) {
            core.info(`LINE broadcast accepted (request id: ${requestId})`);
          }
          return;
        }

        if (response.status === 409) {
          core.info(
            `LINE broadcast already accepted for this retry key (request id: ${requestId}${
              acceptedRequestId
                ? `, accepted request id: ${acceptedRequestId}`
                : ''
            })`,
          );
          return;
        }

        lastFailure = formatLineError({
          status: response.status,
          body: responseBody,
          requestId,
        });

        if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
          core.info(
            `Retrying LINE broadcast after HTTP ${response.status} (attempt ${attempt}/${MAX_ATTEMPTS})`,
          );
          await sleepFn(backoffMs(attempt));
          continue;
        }

        core.error(lastFailure);
        core.setFailed(lastFailure);
        return;
      } catch (error) {
        if (isRetryableNetworkError(error) && attempt < MAX_ATTEMPTS) {
          core.info(
            `Retrying LINE broadcast after ${error.name || 'network error'} (attempt ${attempt}/${MAX_ATTEMPTS})`,
          );
          await sleepFn(backoffMs(attempt));
          continue;
        }

        if (isRetryableNetworkError(error)) {
          core.setFailed(
            `LINE API request failed after ${MAX_ATTEMPTS} attempts: ${error.message}`,
          );
          return;
        }

        throw error;
      }
    }

    if (lastFailure) {
      core.error(lastFailure);
      core.setFailed(lastFailure);
    }
  } catch (error) {
    core.setFailed(error.message);
  }
}
