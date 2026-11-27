// Public configuration of the pushtotalk GitHub App — nothing secret lives here.
// clientId/slug are written by scripts/register-app.mjs; authUrl is the token-exchange Worker (auth/worker.js).
// Read by the web client, the CLI and the Worker (which only accepts these callback URLs).
export const GITHUB_APP = {
  clientId: 'Iv23liwEbFpJcUQ0O3rw',
  slug: 'commitradio',
  authUrl: 'https://pushtotalk-auth.matt-b7d.workers.dev',
  callbackUrls: [
    'https://mattrushka.github.io/pushtotalk/web/',
    'http://127.0.0.1:5173/web/',
    'http://localhost:5173/web/',
  ],
};

export const appConfigured = (app = GITHUB_APP) => !!(app.clientId && app.slug && app.authUrl);
export const installUrl = (app = GITHUB_APP) => `https://github.com/apps/${app.slug}/installations/new`;
