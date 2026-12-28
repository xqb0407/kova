# syntax=docker/dockerfile:1
#
# Kova 独立 Agent 服务镜像（无 Electron）。
# 构建阶段编译 Linux 版 kova-worker / kova / kova-automation 单文件二进制；
# 运行阶段只带 kova + kova-worker + 常用工具（git/bash/curl/ripgrep/tini）。
#
#   docker build -t kova-server .
#   docker run -d --name kova -p 127.0.0.1:8787:8787 \
#     -v kova-data:/data -v kova-workspace:/workspace \
#     -e ANTHROPIC_API_KEY=... -e KOVA_SERVER_PUBLIC_URL=https://kova.example.com \
#     kova-server
#
# 说明见 docs/docker.md。

ARG BUN_IMAGE=oven/bun:1.4.4
FROM ${BUN_IMAGE} AS builder

WORKDIR /src

# 只拷构建运行时所需的最小 workspace：packages/* + sidecar + electron 版本号。
# 不拷 apps/desktop，避免把 Next.js/Electron 依赖拉进构建上下文。
COPY package.json bun.lock ./
COPY patches ./patches
COPY packages ./packages
COPY apps/sidecar/pi-agent ./apps/sidecar/pi-agent
COPY apps/electron/package.json ./apps/electron/package.json

# --omit=optional 跳过 ssh2 的 cpu-features 原生编译（ssh2 会回退 JS 实现）；
# --production 跳过仅开发/桌面用的依赖；构建产物由 Bun 单文件编译，无需 node_modules。
RUN bun install --frozen-lockfile --ignore-scripts --production --omit=optional \
    && bun run --filter pi-agent-sidecar build

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        git \
        bash \
        curl \
        ripgrep \
        openssh-client \
        tini \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --system --create-home --shell /bin/bash --uid 10001 kova \
    && mkdir -p /data /workspace \
    && chown -R kova:kova /data /workspace

WORKDIR /workspace

COPY --from=builder /src/apps/electron/binaries/kova /app/kova
COPY --from=builder /src/apps/electron/binaries/kova-worker /app/kova-worker
RUN chmod 755 /app/kova /app/kova-worker

ENV HOME=/home/kova \
    KOVA_STANDALONE_DATA_DIR=/data \
    KOVA_SERVER_HOST=0.0.0.0 \
    KOVA_SERVER_PORT=8787

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD-SHELL curl -fsS "http://127.0.0.1:${KOVA_SERVER_PORT:-8787}/healthz" >/dev/null || exit 1

USER kova

ENTRYPOINT ["/usr/bin/tini", "--", "/app/kova"]
CMD ["serve"]
