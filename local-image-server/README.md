# GemBot Local Image Generation Server

Runs an uncensored, photorealistic SDXL pipeline (`John6666/big-lust-v16-sdxl` fp16 by default, also compatible with `SG161222/RealVisXL_V5.0` and `lodestones/Chroma1-HD` / `Chroma1-Flash`) locally on an RTX 3060 (12GB VRAM) using FastAPI and Hugging Face `diffusers`.

> **Deployment tip:** Deploy `server.py` and `start.sh` into a standalone directory (e.g., `~/.local/share/gembot-local-image/`) outside the working git repository so automated branch switches (such as GemBot's feature-request runner) do not interrupt the running server.

## Endpoints

- `GET /health` — Reports CUDA availability, loaded state, and active model.
- `POST /generate` — Accepts `{ "prompt": "...", "negative_prompt": "...", "steps": 30, "guidance_scale": 6.5, "width": 1024, "height": 1024, "seed": ... }` and returns `{ "image_base64": "...", "model": "...", "seed": ..., "elapsed_seconds": ..., "device": "..." }`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LOCAL_IMAGE_MODEL` | `John6666/big-lust-v16-sdxl` | Hugging Face repo ID or local path |
| `LOCAL_IMAGE_QUANT` | `4bit` | Quantization when running Chroma models (`4bit`, `8bit`, `none`) |
| `LOCAL_IMAGE_HOST` | `127.0.0.1` | TCP bind address |
| `LOCAL_IMAGE_PORT` | `7860` | TCP port |
| `LOCAL_IMAGE_SOCKET` | `/home/carmex/.local/share/gembot-local-image/run/server.sock` | Unix domain socket path (mounted into Docker) |
| `LOCAL_IMAGE_STEPS` | `30` (SDXL) / `22` (`Chroma1-HD`) / `12` (`Chroma1-Flash`) | Default inference steps |
| `LOCAL_IMAGE_GUIDANCE_SCALE` | `6.5` (SDXL) / `3.5` (`Chroma1-HD`) / `1.0` (`Chroma1-Flash`) | Default CFG scale |
| `LOCAL_IMAGE_WIDTH` | `1024` (SDXL / `Chroma1-Flash`) / `832` (`Chroma1-HD`) | Default width |
| `LOCAL_IMAGE_HEIGHT` | `1024` (SDXL / `Chroma1-Flash`) / `832` (`Chroma1-HD`) | Default height |
| `LOCAL_IMAGE_NEGATIVE_PROMPT` | `(anti-illustration + anatomy cleanup)` | Default negative prompt |
| `LOCAL_IMAGE_IDLE_UNLOAD_SECONDS` | `600` | Unload pipeline from VRAM after idle timeout (`0` disables) |
| `LOCAL_IMAGE_ALLOW_CPU` | `false` | Fallback to CPU if CUDA is unavailable (slow) |

## Systemd User Service

```bash
systemctl --user status gembot-local-image.service
journalctl --user -u gembot-local-image.service -f
```

To keep user services running across reboots without an interactive login session for `carmex`:

```bash
sudo loginctl enable-linger carmex
```
