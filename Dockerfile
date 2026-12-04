# Node 22 LTS (Node 18 no longer receives security updates)
FROM node:22-alpine

ENV NODE_ENV=production
# Skip git hooks setup (the "prepare" script) inside the image
ENV HUSKY=0
WORKDIR /app

# Install exact versions from the lockfile (dev dependencies are needed for the swagger build)
COPY package*.json ./
RUN npm ci --include=dev --no-audit --no-fund

# Copy source, owned by the unprivileged "node" user (uid 1000)
COPY --chown=node:node . .

# Build Swagger documentation, then drop dev-only packages from the final image
RUN npm run build:all-swagger \
    && npm prune --omit=dev \
    && npm cache clean --force \
    && mkdir -p /app/uploads /app/logs \
    && chown -R node:node /app/uploads /app/logs

# Never run the app as root
USER node

EXPOSE 5000

# Start node directly (cross-env is a dev dependency and is pruned above)
CMD ["node", "src/server.js"]
