# A board on a server: `mu serve` in a container, with everything it keeps on one volume.
#
#   docker build -t muster .
#   docker run -d --name board -p 4100:4100 -v muster-data:/data \
#     -e MUSTER_ALLOW_HOSTS=board.example.com muster
#
# The volume holds the board's database and files (/data/board) and its signing key and config
# (/data/config). Back it up with `docker exec board mu backup /data/backups/<name>.db`.

# Build the package from this checkout and pack it, the way a release is packed.
# The base is named by its digest, so the image is built on what was looked at: Dependabot proposes the next one.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS build
# Node 25 and later ship without corepack: it comes from npm, by its exact version, and gives the pnpm
# the repository pins.
RUN npm install --global corepack@0.37.0 && corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @openmuster/muster... \
 && pnpm --filter @openmuster/muster build \
 && cd packages/muster && pnpm pack --pack-destination /out \
 && mv /out/openmuster-muster-*.tgz /out/muster.tgz

# Run it: Node and the packed CLI, nothing else.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
COPY --from=build /out/muster.tgz /tmp/muster.tgz
RUN npm install --global /tmp/muster.tgz && rm /tmp/muster.tgz \
 && mkdir -p /data && chown node:node /data

USER node
ENV MUSTER_DIR=/data/board \
    MUSTER_CONFIG=/data/config \
    MUSTER_HOST=0.0.0.0 \
    MUSTER_PORT=4100
VOLUME /data
EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.MUSTER_PORT || 4100) + '/api/board/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["mu"]
# No token in the log: make one with `docker exec board mu token create --all`.
CMD ["serve", "--no-token"]
