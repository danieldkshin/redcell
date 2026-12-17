FROM redcell-proxy:local
USER root
COPY test/gate/proxy-fixture.ts /app/test/gate/proxy-fixture.ts
USER bun
CMD ["bun", "/app/test/gate/proxy-fixture.ts"]
