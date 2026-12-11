# The image a run starts from: Node, git, mu, and the agent CLI. Everything is installed here, once,
# when the image is built: a run's container has no internet. The one thing a run installs is the
# repository's dependencies, while the Worker lets it read the npm registry and nothing else.
# Named by its digest, so the image is built on what was looked at. `docker buildx imagetools inspect
# node:26-trixie-slim` says the current one.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && apt-get clean

# One release, by its exact version, from npm: an image built twice is the same image, since a version on
# npm is never replaced, and npm checks the tarball against the integrity the registry gives for it.
# "latest" would be whatever was published last. A test keeps this at the package's own version, so a
# release moves it in the same pull request.
ARG MUSTER_VERSION=0.3.1-alpha.20
RUN npm install --global "@openmuster/muster@${MUSTER_VERSION}"

# A `pnpm` that fetches the version a repository pins (the latest without one) while the registry is
# open for its install, and keeps it, so the agent can still run it once the registry is closed. npm is Node's own; yarn comes through corepack or npx.
# Node 25 and later ship without corepack, so it is installed from npm, by its exact version.
RUN npm install --global corepack@0.37.0 && corepack enable pnpm

# The agent you run, at a version you chose: `npm view @anthropic-ai/claude-code version` says the
# current one. Add or swap for yours (for Codex: @openai/codex).
ARG AGENT_PACKAGE=@anthropic-ai/claude-code
ARG AGENT_VERSION
RUN test -n "$AGENT_VERSION" || { echo "pass --build-arg AGENT_VERSION=<version>: an agent CLI installed unpinned is whatever was published last" >&2; exit 1; } \
 && npm install --global "${AGENT_PACKAGE}@${AGENT_VERSION}"

WORKDIR /workspace

# The Worker passes its own entrypoint; this keeps the container up when it is started some other way.
CMD ["sleep", "infinity"]
