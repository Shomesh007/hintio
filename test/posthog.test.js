const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostHog, cleanProperties, isValidEventName } = require('../src/utils/posthog');

function setup({ enabled = true, apiKey = 'phc_test' } = {}) {
    const sent = [];
    const state = { enabled };
    const posthog = createPostHog({
        apiKey,
        host: 'https://ph.example.invalid/',
        isEnabled: () => state.enabled,
        getDistinctId: () => 'install_abc',
        version: '1.0.13',
        distribution: 'installer',
        fetchImpl: async (url, init) => {
            sent.push({ url, body: JSON.parse(init.body) });
            return { ok: true };
        },
    });
    return { posthog, sent, state };
}

test('events are batched to PostHog with the install as the person and app context on every event', async () => {
    const { posthog, sent } = setup();
    posthog.capture('app_opened', { first_launch: true });
    posthog.capture('$screen', { $screen_name: 'assistant' });
    await posthog.flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://ph.example.invalid/batch/');
    assert.equal(sent[0].body.api_key, 'phc_test');
    const [opened, screen] = sent[0].body.batch;
    assert.equal(opened.event, 'app_opened');
    assert.equal(opened.distinct_id, 'install_abc');
    assert.equal(opened.properties.first_launch, true);
    assert.equal(opened.properties.$app_version, '1.0.13');
    assert.equal(opened.properties.app_session_id, screen.properties.app_session_id);
    assert.equal(screen.properties.$screen_name, 'assistant');
});

test('exit is recorded with how long the app was open and flushed immediately', async () => {
    const { posthog, sent } = setup();
    await posthog.shutdown('quit');
    const closed = sent[0].body.batch[0];
    assert.equal(closed.event, 'app_closed');
    assert.equal(closed.properties.reason, 'quit');
    assert.equal(typeof closed.properties.open_seconds, 'number');
});

test('nothing is sent when analytics is off or no project key is configured', async () => {
    for (const options of [{ enabled: false }, { apiKey: '' }]) {
        const { posthog, sent } = setup(options);
        assert.equal(posthog.capture('app_opened'), false);
        await posthog.shutdown();
        assert.equal(sent.length, 0);
    }
});

test('turning analytics off drops events that were queued but not sent', async () => {
    const { posthog, sent, state } = setup();
    posthog.capture('shortcut_used', { shortcut: 'ctrl+enter' });
    posthog.discard();
    state.enabled = false;
    await posthog.flush();
    assert.equal(sent.length, 0);
});

test('only short labels and numbers are kept; long text, objects and bad names are dropped', () => {
    const props = cleanProperties({
        shortcut: 'ctrl+enter',
        answers: 3,
        ok: true,
        transcript: 'x'.repeat(500),
        nested: { secret: 'value' },
        'Bad Key': 'no',
        nan: Number.NaN,
    });
    assert.deepEqual(Object.keys(props).sort(), ['answers', 'ok', 'shortcut', 'transcript']);
    assert.equal(props.transcript.length, 80);
    assert.equal(isValidEventName('session_summary'), true);
    assert.equal(isValidEventName('$screen'), true);
    assert.equal(isValidEventName('$identify'), false);
    assert.equal(isValidEventName('Answer: the full text'), false);
});
