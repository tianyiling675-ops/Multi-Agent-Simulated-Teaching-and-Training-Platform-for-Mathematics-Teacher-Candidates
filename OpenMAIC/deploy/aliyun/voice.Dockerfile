ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /voice
# Keep the gateway independent of the application's native build toolchain.
# Version matches pnpm-lock.yaml; ws has no required transitive dependencies.
RUN npm install --omit=dev --ignore-scripts --no-package-lock --registry "$NPM_REGISTRY" ws@8.21.3
COPY scripts/teacher-voice-gateway.mjs scripts/teacher-voice-qwen.mjs scripts/teacher-classroom-voice.mjs ./
USER node
CMD ["node", "teacher-voice-gateway.mjs"]
