// PostHog project for desktop journey analytics. The project key is public: it can only send events.
// HINTIO_POSTHOG_KEY / HINTIO_POSTHOG_HOST override it for development builds.
const POSTHOG_KEY = 'phc_r9nif6buzF5repk9cPLP3YsRi7YkxXSa7KWBzrKNkUWS';
const POSTHOG_HOST = 'https://us.i.posthog.com';

module.exports = {
    key: process.env.HINTIO_POSTHOG_KEY || POSTHOG_KEY,
    host: process.env.HINTIO_POSTHOG_HOST || POSTHOG_HOST,
};
