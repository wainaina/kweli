# Kweli capture worker for rented cloud GPUs (NVIDIA). Not built or tried yet: see worker/README.md.
# COLMAP's own image brings CUDA COLMAP; Brush trains through Vulkan on the NVIDIA driver.
FROM colmap/colmap:latest

ENV DEBIAN_FRONTEND=noninteractive \
    NVIDIA_DRIVER_CAPABILITIES=all \
    COLMAP_GPU=1 \
    WORK_DIR=/work
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg curl ca-certificates xz-utils libvulkan1 \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Brush v0.3.0 (Apache-2.0), checked against its published checksum.
ARG BRUSH=https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/brush-app-x86_64-unknown-linux-gnu.tar.xz
RUN mkdir -p /opt/brush && cd /opt/brush \
    && curl -fsSLO "$BRUSH" && curl -fsSLO "$BRUSH.sha256" \
    && sha256sum -c --ignore-missing "$(basename $BRUSH).sha256" \
    && tar -xJf "$(basename $BRUSH)" --strip-components=1 \
    && ln -s /opt/brush/brush_app /usr/local/bin/brush_app
RUN npm install -g @playcanvas/splat-transform@3.13.1

WORKDIR /app
COPY worker/ /app/worker/
# Env from Kweli when it starts the machine: KWELI_URL, KWELI_WORKER_KEY, WORKER_NAME, EXIT_WHEN_IDLE.
# The worker exits when idle; the machine is then deleted (restart policy NEVER, terminateOnExit).
CMD ["node", "/app/worker/capture-worker.mjs"]
