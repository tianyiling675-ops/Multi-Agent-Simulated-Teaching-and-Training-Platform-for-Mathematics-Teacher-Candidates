ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /voice
# Keep the gateway independent of the application's native build toolchain.
# Uses Debian glibc slim so @livekit/rtc-node's prebuilt linux-x64-gnu FFI binary loads cleanly.
RUN npm install --omit=dev --ignore-scripts --no-package-lock --registry "$NPM_REGISTRY" \
    ws@8.21.3 \
    @livekit/rtc-node@1.2.4
COPY scripts/teacher-voice-gateway.mjs \
     scripts/teacher-voice-qwen.mjs \
     scripts/teacher-classroom-voice.mjs \
     scripts/teacher-voice-livekit.mjs \
     scripts/teacher-voice-livekit-codec.mjs ./
USER node
CMD ["node", "teacher-voice-gateway.mjs"]
