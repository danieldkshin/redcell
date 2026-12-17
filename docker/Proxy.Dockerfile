FROM oven/bun:1.3.11-slim
WORKDIR /app
COPY src/proxy.ts /app/src/proxy.ts
COPY bin/redcell-proxy.ts /app/bin/redcell-proxy.ts
USER bun
CMD ["bun", "/app/bin/redcell-proxy.ts"]
