# GemBot Local Image Generation Server

Runs an uncensored, photorealistic SDXL pipeline (`SG161222/RealVisXL_V5.0`, fp16) locally on the RTX 3060 (12GB VRAM) via Hugging Face `diffusers` and FastAPI.

## Endpoints

- `GET /health` — Reports CUDA availability, loaded state, and active model.
- `POST /generate` — Accepts `{ "prompt": "...", "negative_prompt": "...", "steps": 30, "guidance_scale": 6.0, "width": 1024, "height": 1024, "seed": ... }` and returns `{ "image_base64": "...", "model": "...", "seed": ..., "elapsed_seconds": ..., "device": "..." }`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LOCAL_IMAGE_MODEL` | `SG161222/RealVisXL_V5.0` | Hugging Face repo ID or local path |
| `LOCAL_IMAGE_HOST` | `127.0.0.1` | TCP bind address |
| `LOCAL_IMAGE_PORT` | `7860` | TCP port |
| `LOCAL_IMAGE_SOCKET` | `/home/carmex/.local/share/gembot-local-image/run/server.sock` | Unix domain socket path (mounted into Docker) |
| `LOCAL_IMAGE_STEPS` | `30` | Default inference steps |
| `LOCAL_IMAGE_GUIDANCE_SCALE` | `6.0` | Default CFG scale |
| `LOCAL_IMAGE_WIDTH` | `1024` | Default width |
| `LOCAL_IMAGE_HEIGHT` | `1024` | Default height |
| `LOCAL_IMAGE_NEGATIVE_PROMPT` | `(anatomy/face cleanup)` | Default negative prompt |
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
