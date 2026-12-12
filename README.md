# Live Broadcast

One Worker serves the viewer (`/`), the admin panel (`/admin.html`), the API and the WebSocket.
Cloudflare Pages is not needed (this differs from the design document).

## Run locally
    npm install
    # create worker/.dev.vars containing:
    #   ADMIN_PASSWORD=choose-one
    #   SESSION_KEY=long-random-string
    npm run dev          # http://localhost:8787

## Deploy
    npx wrangler login
    npm run deploy
    npx wrangler secret put ADMIN_PASSWORD -c worker/wrangler.toml
    npx wrangler secret put SESSION_KEY -c worker/wrangler.toml

To deploy from GitHub: Cloudflare dashboard, import the repo with project name
`projectday` (must match `name` in `wrangler.toml`), root directory `worker`, deploy command `npx wrangler deploy`.

## View-only account (optional)
Set a `VIEW_PASSWORD` secret to let a second person watch the panel without being able to change anything:
`npx wrangler secret put VIEW_PASSWORD -c worker/wrangler.toml`

## File storage
Uploads are kept in Durable Objects (free plan: 5 GB per account, with daily
request and row limits). No R2 and no card.

## Load test (local only: it goes live, then ends)
    ADMIN_PASSWORD=choose-one node test/load.js
