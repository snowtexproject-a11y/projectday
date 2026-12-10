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
    npx wrangler r2 bucket create live-broadcast-media
    npm run deploy
    npx wrangler secret put ADMIN_PASSWORD -c worker/wrangler.toml
    npx wrangler secret put SESSION_KEY -c worker/wrangler.toml

To deploy from GitHub: Cloudflare dashboard, Workers Builds, connect the repo,
deploy command `npm run deploy`. R2 may ask for a card to enable it.

## Load test (local only: it goes live, then ends)
    ADMIN_PASSWORD=choose-one node test/load.js
