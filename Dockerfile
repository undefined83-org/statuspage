# One immutable Node 22 image: default `web`, or `service` for background work.
# Rollout remains GitOps-owned; BUILD_SHA and registry digest pinning are preserved.
# Build stages: Debian 13. Runtime: distroless Node 22 on Debian 13, no shell, npm
# or apt (status-page#37): their Trivy findings are not shipped.
ARG NODE_IMAGE=node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY core/package.json core/package.json
COPY service/package.json service/package.json
COPY web/package.json web/package.json
COPY admin/package.json admin/package.json
COPY web/vendor ./web/vendor
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM dependencies AS build
COPY core core
COPY service service
COPY web web
COPY public/static public/static
COPY admin admin
COPY db/migrations db/migrations
RUN npm run check --workspace core && npm run check --workspace service
RUN npm run build --workspace web && npm run build --workspace admin
RUN test -f web/build/index-http.js && test -f admin/build/index.html
# A checkout made under a strict umask must still be readable by the runtime user.
RUN chmod -R a+rX core service web/scripts web/build admin/build db public

FROM ${NODE_IMAGE} AS production-dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY core/package.json core/package.json
COPY service/package.json service/package.json
COPY web/package.json web/package.json
COPY admin/package.json admin/package.json
COPY web/vendor ./web/vendor
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# Exists only while some package needs a second version; the runtime stage copies it either way.
RUN mkdir -p web/node_modules

# tini reaps adopted descendants and forwards signals to the Node supervisor; the
# static build needs nothing from the runtime image.
FROM ${NODE_IMAGE} AS tini
RUN apt-get update -qq && apt-get install -y --no-install-recommends tini && cp /usr/bin/tini-static /tini && /tini --version

FROM ${RUNTIME_IMAGE} AS runtime
ARG BUILD_SHA=unknown
LABEL org.opencontainers.image.source="https://github.com/undefined83-org/statuspage"
LABEL org.opencontainers.image.revision="${BUILD_SHA}"
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --from=tini /tini /usr/bin/tini
WORKDIR /app
COPY --from=production-dependencies /app/node_modules node_modules
COPY --from=production-dependencies /app/package.json /app/package-lock.json ./
COPY --from=build /app/core/package.json core/package.json
COPY --from=build /app/core/src core/src
COPY --from=build /app/service/package.json service/package.json
COPY --from=build /app/service/src service/src
COPY --from=build /app/web/package.json web/package.json
COPY --from=production-dependencies /app/web/node_modules web/node_modules
COPY --from=build /app/web/build web/build
COPY --from=build /app/admin/build admin
COPY --from=build /app/db/migrations db/migrations
# The stylesheet and its self-hosted fonts (no third-party font CDN under the CSP).
COPY --from=build /app/public/static/ public/static/
COPY --from=build /app/web/build/embed/status-embed.js public/static/status-embed.js
RUN --mount=type=bind,from=build,source=/app/web/scripts,target=/check ["/nodejs/bin/node", "/check/check-image.mjs", "/app"]
ENV PATH=/nodejs/bin:/usr/local/bin:/usr/bin:/bin NODE_ENV=production HOST=0.0.0.0 PORT=8080 ADMIN_DIR=/app/admin PUBLIC_STATIC_DIR=/app/public/static
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=8s --start-period=30s CMD ["node", "--experimental-strip-types", "service/src/healthcheck.ts"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "--experimental-strip-types", "/app/service/src/entrypoint.ts"]
CMD ["web"]
