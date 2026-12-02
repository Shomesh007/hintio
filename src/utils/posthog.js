const { randomUUID } = require('node:crypto');
const os = require('node:os');

// Sends the desktop journey (launch, screens, shortcuts, sessions, features, errors, exit) to PostHog.
// Only event names and short labels are sent: never transcripts, screenshots, prompts, answers, keys or file contents.
const namePattern = /^\$?[a-z][a-z0-9_]{0,47}$/;
const keyPattern = /^\$?[a-z][a-z0-9_]{0,39}$/;
const allowedSystemEvents = new Set(['$screen', '$exception']);
const MAX_PROPERTIES = 20;
const MAX_STRING = 80;
const MAX_QUEUE = 200;

function cleanProperties(input) {
    const output = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return output;
    for (const [key, value] of Object.entries(input).slice(0, MAX_PROPERTIES)) {
        if (!keyPattern.test(key)) continue;
        if (typeof value === 'string') output[key] = value.slice(0, MAX_STRING);
        else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) output[key] = value;
    }
    return output;
}

function isValidEventName(name) {
    return typeof name === 'string' && namePattern.test(name) && (!name.startsWith('$') || allowedSystemEvents.has(name));
}

function createPostHog({ apiKey, host = 'https://us.i.posthog.com', isEnabled, getDistinctId, version, distribution, fetchImpl = fetch }) {
    const appSessionId = randomUUID();
    const startedAt = Date.now();
    let queue = [];
    let timer = null;
    let sending = Promise.resolve();
    const base = {
        $lib: 'hintio-desktop',
        $app_version: version,
        $os: { win32: 'Windows', darwin: 'Mac OS X', linux: 'Linux' }[process.platform] || process.platform,
        $os_version: os.release(),
        distribution,
        app_session_id: appSessionId,
    };

    function enabled() {
        try {
            return Boolean(apiKey) && isEnabled();
        } catch {
            return false;
        }
    }

    function capture(event, properties) {
        if (!enabled() || !isValidEventName(event)) return false;
        if (queue.length >= MAX_QUEUE) queue.shift();
        queue.push({
            event,
            properties: { ...cleanProperties(properties), ...base, seconds_since_launch: Math.round((Date.now() - startedAt) / 1000) },
            timestamp: new Date().toISOString(),
            uuid: randomUUID(),
        });
        if (queue.length >= 20) void flush();
        else if (!timer) timer = setTimeout(() => void flush(), 5000);
        return true;
    }

    function flush(timeoutMs = 5000) {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!queue.length) return sending;
        const batch = queue;
        queue = [];
        sending = sending.then(async () => {
            try {
                if (!enabled()) return;
                const distinctId = getDistinctId();
                if (!distinctId) return;
                const response = await fetchImpl(`${host.replace(/\/$/, '')}/batch/`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        api_key: apiKey,
                        historical_migration: false,
                        batch: batch.map(item => ({ ...item, distinct_id: distinctId, properties: { ...item.properties, distinct_id: distinctId } })),
                    }),
                    redirect: 'error',
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (process.env.HINTIO_POSTHOG_DEBUG) console.log('[PostHog] sent', batch.length, 'events:', response?.status);
            } catch (error) {
                // Analytics is best effort and has no offline queue.
                if (process.env.HINTIO_POSTHOG_DEBUG) console.warn('[PostHog] send failed:', error?.message);
            }
        });
        return sending;
    }

    // Records the exit with how long the app was open, then sends what is left (waits at most 4 seconds).
    function shutdown(reason = 'quit') {
        capture('app_closed', { reason, open_seconds: Math.round((Date.now() - startedAt) / 1000) });
        return flush(4000);
    }

    // Drops anything not yet sent, used when the person turns analytics off.
    function discard() {
        if (timer) clearTimeout(timer);
        timer = null;
        queue = [];
    }

    return { capture, flush, shutdown, discard, appSessionId };
}

module.exports = { createPostHog, cleanProperties, isValidEventName };
