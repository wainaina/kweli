# Kweli capture worker

Turns phone videos of homes into 3D scans (`.sog`) that the walk-through viewer plays. It runs on a
computer with a GPU, never on the Kweli web server, and pulls jobs from Kweli over HTTPS, so it works
behind home or office internet without opening any ports.

Where scans are processed is a switch in the super-admin console (**3D processing**):

- **Own computers only**: a Mac or PC you run this worker on. Free; scans wait until it is on.
- **Also rent cloud GPUs**: Kweli starts a RunPod machine running `worker/Dockerfile` when scans are
  waiting and deletes it when idle. Each machine gets its own key, a hard stop time and is deleted
  when its worker exits.

## On a Mac (Apple silicon)

Tools (all free and open source):

```bash
brew install ffmpeg colmap
```

- Brush (trains the scan on the Mac's GPU): download `brush-app-aarch64-apple-darwin.tar.xz` from
  https://github.com/ArthurBrussee/brush/releases (v0.3.0), check its `.sha256`, put `brush_app` in
  `~/.kweli-worker/bin/`.
- splat-transform (stands the scan up and compresses it):
  `npm install --prefix ~/.kweli-worker @playcanvas/splat-transform@3.13.1`

Then add the computer in the super-admin console (3D processing, Add a computer), and run the command
it shows once:

```bash
KWELI_URL=https://<kweli platform host> KWELI_WORKER_KEY=kw_... node worker/capture-worker.mjs
```

Leave it running; Ctrl-C stops after the current scan. To check a video by hand without Kweli:
`node worker/pipeline.mjs video.mp4 /tmp/scan-work`.

Settings (environment): `WORKER_NAME`, `WORK_DIR` (default: the system temp folder), `SPLAT_STEPS`
(training steps, default 20000; more is sharper and slower), `FFMPEG`, `FFPROBE`, `COLMAP`, `BRUSH`,
`SPLAT_TRANSFORM` (tool paths), `COLMAP_GPU=1` (CUDA COLMAP only), `EXIT_WHEN_IDLE=<seconds>`.

## What it does

1. **Frames:** about 3 a second from the video (120 to 300 in all), long side 1600 px.
2. **Cameras:** COLMAP works out where the phone was for each frame. On a Mac this runs on the CPU
   with 2,500 features a frame and the brute-force matcher: Homebrew's COLMAP 4.2.1 crashes in its
   faster matcher part-way through a video.
3. **Training:** Brush trains a gaussian splat (Metal on a Mac, Vulkan in the cloud).
4. **Tidy:** the scan is stood upright from the camera path, the floor put at 0 and scaled so the
   phone was at chest height (1.45 m), stray "floaters" and far-off splats removed, compressed to
   `.sog`. Starting spots are picked along the walk; staff rename them before publishing.

Scale is an estimate: scans are for looking, not measuring, and Kweli never shows sizes from them.

## Cloud image

`worker/Dockerfile` builds the same worker on COLMAP's CUDA image. Build and push it to a registry
RunPod can pull from, then enter its name in the console:

```bash
docker build -f worker/Dockerfile -t ghcr.io/<you>/kweli-worker:1 .
docker push ghcr.io/<you>/kweli-worker:1
```

The server also needs `RUNPOD_API_KEY` and `KWELI_PUBLIC_URL` (the platform address the machines
call). Until all three are set the cloud option stays off.
