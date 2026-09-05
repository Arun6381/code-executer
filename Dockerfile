FROM node:20-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3001

# Install compilers and runtimes with headless JDK to reduce image size by ~250MB
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    g++ \
    python3 \
    default-jdk-headless \
    curl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

# Setup application directory and execution scratch space with proper non-root permissions
RUN mkdir -p /tmp/code-runner /app && \
    chown -R node:node /tmp/code-runner /app && \
    chmod 1777 /tmp/code-runner

WORKDIR /app

# Copy dependency specifications first for Docker layer caching
COPY --chown=node:node package*.json ./

# Install production dependencies cleanly
USER node
RUN npm ci --omit=dev

# Copy application source
COPY --chown=node:node server.js openapi.json ./

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:3001/health || exit 1

CMD ["node", "server.js"]

