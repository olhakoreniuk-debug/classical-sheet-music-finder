# One production image: Express API + built React app on one origin.
# Secrets (DATABASE_URL, GOOGLE_*) are platform variables at runtime, never build args.

# 1. Build the React app (type check + Vite).
FROM node:24.17.0-bookworm-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# 2. Backend production dependencies only.
FROM node:24.17.0-bookworm-slim AS backend-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 3. Runtime.
FROM node:24.17.0-bookworm-slim
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    TRUST_PROXY=1 \
    FRONTEND_DIST_DIR=/app/frontend/dist
WORKDIR /app
COPY --from=backend-deps /app/node_modules ./node_modules
COPY package.json openapi.yaml ./
COPY src ./src
COPY scripts ./scripts
COPY db ./db
COPY --from=frontend /app/frontend/dist ./frontend/dist
USER node
EXPOSE 3000
# node directly (not npm) as PID 1: less memory, receives SIGTERM for a clean shutdown.
CMD ["node", "scripts/serve-api.js"]
