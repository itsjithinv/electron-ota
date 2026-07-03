# Build from the monorepo root:  docker build -f apps/cloud-api/Dockerfile .
FROM node:20-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @electron-ota/core --filter @electron-ota/server-contract --filter cloud-api run build
RUN pnpm --filter cloud-api deploy --prod /app

FROM node:20-slim
WORKDIR /app
COPY --from=build /app /app
ENV NODE_ENV=production DATA_DIR=/data
EXPOSE 3000
CMD ["node", "dist/index.js"]
