FROM node:22.22.0-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY client ./client
COPY server ./server
COPY scripts ./scripts
RUN npm run build

FROM node:22.22.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production PORT=3000 KEYS_FILE=/run/secrets/access-keys
EXPOSE 3000
CMD ["node", "dist/server/index.js"]
