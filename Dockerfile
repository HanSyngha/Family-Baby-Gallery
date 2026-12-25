# 화면(client)과 서버(server)를 따로 빌드한다. 한쪽만 바뀌면 그쪽만 다시 빌드하고, 둘 다 바뀌면 동시에 돈다.
# 문서·테스트만 바뀐 배포는 빌드 단계가 전부 캐시에서 나온다.
# 소스는 COPY 대신 bind mount로 읽는다: 레이어를 만들지 않고, 캐시가 그 경로의 내용만 본다.
# (RUN --mount는 BuildKit 기능이다. NAS의 docker compose build는 BuildKit으로 돈다.)
FROM node:20-alpine AS deps

RUN apk add --no-cache python3 make g++

WORKDIR /app
COPY package*.json ./
# 내려받은 패키지를 빌드 사이에 남겨 둔다(package.json이 바뀐 배포가 빨라진다).
# sharing=locked: 아래 실행용 npm ci와 동시에 돌지 않게 해서 NAS 부하를 낮춘다.
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci

# ---

FROM deps AS client

RUN --mount=type=bind,source=src,target=/app/src \
    --mount=type=bind,source=public,target=/app/public \
    --mount=type=bind,source=index.html,target=/app/index.html \
    --mount=type=bind,source=vite.config.ts,target=/app/vite.config.ts \
    --mount=type=bind,source=tsconfig.json,target=/app/tsconfig.json \
    npm run build:client

# ---

FROM deps AS server

RUN --mount=type=bind,source=server,target=/app/server \
    --mount=type=bind,source=scripts/build-server.ts,target=/app/scripts/build-server.ts \
    --mount=type=bind,source=tsconfig.json,target=/app/tsconfig.json \
    npm run build:server

# ---

FROM node:20-alpine

RUN apk add --no-cache ffmpeg intel-media-driver

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --omit=dev

# 덜 바뀌는 것부터 놓는다(화면이 가장 자주 바뀐다).
COPY --from=server /app/dist/server ./dist/server
COPY --from=client /app/dist/public ./dist/public
COPY 땅땅로고.png 땅땅로고.ico ./dist/public/

EXPOSE 2280
CMD ["node", "dist/server/index.js"]
