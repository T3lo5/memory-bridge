FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    PROJECT_ROOT=/workspace

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /data /workspace && chown -R node:node /data /workspace

USER node
EXPOSE 8787

CMD ["node", "src/server.mjs"]
