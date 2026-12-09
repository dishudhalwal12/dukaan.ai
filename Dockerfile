# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Fail-Closed Test & Build Gate
# If ANY typecheck, unit test, security test, stress test, or secret guard fails,
# Docker aborts here and never builds or starts a runtime image.
# ==============================================================================
FROM node:22-slim AS test-gate

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    tini \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY whatsapp/package*.json ./whatsapp/

RUN npm ci && (cd whatsapp && npm ci)

COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY whatsapp ./whatsapp
COPY mcp ./mcp
COPY mcp-app ./mcp-app
COPY api ./api
COPY deploy ./deploy
COPY supabase ./supabase
COPY index.html vite.config.ts tailwind.config.js postcss.config.js tsconfig.json vercel.json README.md metadata.json .env.example ./

# Vite inlines VITE_* at BUILD time, so the browser bundle baked into this
# image needs them as build args (docker-compose passes them through from
# .env). Empty defaults keep the old guest-mode behaviour when unset; the
# anon key is public by design (safe only behind RLS), never a secret here.
ARG VITE_SUPABASE_URL=
ARG VITE_SUPABASE_ANON_KEY=
ARG VITE_API_BASE=
ARG VITE_MCP_URL=
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL \
    VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY \
    VITE_API_BASE=$VITE_API_BASE \
    VITE_MCP_URL=$VITE_MCP_URL

RUN npx tsc --noEmit \
 && npm test \
 && (cd whatsapp && NODE_ENV=test npm test && npm run stress:hermetic) \
 && npm run build

# ==============================================================================
# Stage 2: Minimal Hardened Non-Root Runtime Image (Zero Secrets Inside Image)
# ffmpeg is installed for WhatsApp voice-note handling (audio conversion
# before transcription); without it voice notes cannot be processed.
# ==============================================================================
FROM node:22-slim AS runtime

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    tini \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1001 dukaan \
  && useradd --uid 1001 --gid 1001 --create-home --shell /usr/sbin/nologin dukaan

COPY --from=test-gate /app/package*.json ./
COPY --from=test-gate /app/node_modules ./node_modules
COPY --from=test-gate /app/scripts ./scripts
COPY --from=test-gate /app/dist ./dist
COPY --from=test-gate /app/whatsapp ./whatsapp
COPY --from=test-gate /app/mcp ./mcp
COPY --from=test-gate /app/public ./public
COPY --from=test-gate /app/vercel.json /app/README.md /app/.env.example ./

# Ensure runtime mount targets exist and belong to the non-root user cleanly.
RUN mkdir -p /app/whatsapp/auth_info /app/whatsapp/store /app/.work /app/.secrets \
 && chown -R dukaan:dukaan /app/whatsapp/auth_info /app/whatsapp/store /app/.work

USER dukaan

ENV NODE_ENV=production \
    PORT=5001 \
    ADMIN_IN_DOCKER=1

EXPOSE 5001 5055

HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -sf http://127.0.0.1:5001/api/status >/dev/null \
   && curl -sf -H "Host: 127.0.0.1:5055" http://127.0.0.1:5055/api/admin/ping >/dev/null \
   || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/container-supervisor.mjs"]
