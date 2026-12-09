FROM node:20-bookworm-slim

WORKDIR /app

# 安装构建与运行 better-sqlite3 / sharp 所需最小系统库（优先走预编译二进制，兜底可编译）
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

COPY . .

RUN mkdir -p /data/photos /data/thumbs /data/tessdata

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "server.js"]
