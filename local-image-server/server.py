import asyncio
import base64
import gc
import inspect
import io
import logging
import os
import signal
import socket
import threading
import time
from contextlib import asynccontextmanager
from typing import Optional

import torch
import uvicorn
from diffusers import (
    BitsAndBytesConfig as DiffusersBitsAndBytesConfig,
    ChromaPipeline,
    DPMSolverMultistepScheduler,
    PipelineQuantizationConfig,
    StableDiffusionXLPipeline,
)
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from transformers import BitsAndBytesConfig as TransformersBitsAndBytesConfig

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("gembot-local-image")

MODEL_ID = os.environ.get("LOCAL_IMAGE_MODEL", "John6666/big-lust-v16-sdxl")
IS_CHROMA = (
    "chroma" in MODEL_ID.lower()
    or os.environ.get("LOCAL_IMAGE_PIPELINE", "").lower() == "chroma"
)
IS_CHROMA_FLASH = IS_CHROMA and "flash" in MODEL_ID.lower()
QUANT_MODE = os.environ.get("LOCAL_IMAGE_QUANT", "4bit").lower()
HOST = os.environ.get("LOCAL_IMAGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("LOCAL_IMAGE_PORT", "7860"))
SOCKET_PATH = os.environ.get(
    "LOCAL_IMAGE_SOCKET",
    "/home/carmex/.local/share/gembot-local-image/run/server.sock",
)
_default_steps = "12" if IS_CHROMA_FLASH else ("22" if IS_CHROMA else "30")
_default_cfg = "1.0" if IS_CHROMA_FLASH else ("3.5" if IS_CHROMA else "6.5")
_default_dim = "1024" if (IS_CHROMA_FLASH or not IS_CHROMA) else "832"
DEFAULT_STEPS = int(os.environ.get("LOCAL_IMAGE_STEPS", _default_steps))
DEFAULT_GUIDANCE_SCALE = float(
    os.environ.get("LOCAL_IMAGE_GUIDANCE_SCALE", _default_cfg)
)
DEFAULT_WIDTH = int(os.environ.get("LOCAL_IMAGE_WIDTH", _default_dim))
DEFAULT_HEIGHT = int(os.environ.get("LOCAL_IMAGE_HEIGHT", _default_dim))
DEFAULT_NEGATIVE_PROMPT = os.environ.get(
    "LOCAL_IMAGE_NEGATIVE_PROMPT",
    (
        "low quality, ugly, unfinished, out of focus, deformed, disfigured, blurry, smudged, extra limbs, bad anatomy, plastic skin"
        if IS_CHROMA
        else "painting, illustration, drawing, cartoon, anime, 3D render, lowres, bad anatomy, bad hands, extra limbs, malformed hands, deformed eyes, blurry, worst quality, low quality, watermark, text"
    ),
)
IDLE_UNLOAD_SECONDS = int(os.environ.get("LOCAL_IMAGE_IDLE_UNLOAD_SECONDS", "600"))
ALLOW_CPU = os.environ.get("LOCAL_IMAGE_ALLOW_CPU", "false").lower() == "true"


def check_cuda_status() -> tuple[bool, Optional[str], Optional[str]]:
    """Safely probe CUDA availability without crashing on driver mismatches."""
    try:
        available = torch.cuda.is_available()
        if available:
            device_name = torch.cuda.get_device_name(0)
            return True, f"cuda:0 ({device_name})", None
        return False, "cpu", "torch.cuda.is_available() returned False"
    except Exception as exc:
        return False, None, str(exc)


class PipelineManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pipe: Optional[object] = None
        self._last_used: float = 0.0
        self._busy = False
        self._device: Optional[str] = None

    @property
    def is_loaded(self) -> bool:
        return self._pipe is not None

    @property
    def is_busy(self) -> bool:
        return self._busy

    def _build_chroma_quant_config(self) -> Optional[PipelineQuantizationConfig]:
        if QUANT_MODE == "4bit":
            return PipelineQuantizationConfig(
                quant_mapping={
                    "transformer": DiffusersBitsAndBytesConfig(
                        load_in_4bit=True,
                        bnb_4bit_quant_type="nf4",
                        bnb_4bit_use_double_quant=True,
                        bnb_4bit_compute_dtype=torch.bfloat16,
                    ),
                    "text_encoder": TransformersBitsAndBytesConfig(
                        load_in_4bit=True,
                        bnb_4bit_quant_type="nf4",
                        bnb_4bit_use_double_quant=True,
                        bnb_4bit_compute_dtype=torch.bfloat16,
                    ),
                }
            )
        if QUANT_MODE == "8bit":
            return PipelineQuantizationConfig(
                quant_mapping={
                    "transformer": DiffusersBitsAndBytesConfig(load_in_8bit=True),
                    "text_encoder": TransformersBitsAndBytesConfig(load_in_8bit=True),
                }
            )
        return None

    def _load_pipeline(self, device: str):
        logger.info(
            "Loading local image model '%s' on %s (chroma=%s, quant=%s)...",
            MODEL_ID,
            device,
            IS_CHROMA,
            QUANT_MODE,
        )
        start = time.monotonic()
        pipe = None
        try:
            if IS_CHROMA:
                dtype = torch.bfloat16 if device.startswith("cuda") else torch.float32
                load_kwargs = {"torch_dtype": dtype}
                if device.startswith("cuda"):
                    quant_config = self._build_chroma_quant_config()
                    if quant_config is not None:
                        load_kwargs["quantization_config"] = quant_config
                pipe = ChromaPipeline.from_pretrained(MODEL_ID, **load_kwargs)
                if device.startswith("cuda"):
                    pipe.enable_model_cpu_offload()
                else:
                    pipe = pipe.to(device)
                if hasattr(pipe, "vae"):
                    if hasattr(pipe.vae, "enable_slicing"):
                        pipe.vae.enable_slicing()
                    if hasattr(pipe.vae, "enable_tiling"):
                        pipe.vae.enable_tiling()
            else:
                dtype = torch.float16 if device.startswith("cuda") else torch.float32
                kwargs = {
                    "torch_dtype": dtype,
                    "use_safetensors": True,
                }
                if device.startswith("cuda"):
                    try:
                        pipe = StableDiffusionXLPipeline.from_pretrained(
                            MODEL_ID, variant="fp16", **kwargs
                        )
                    except (OSError, ValueError):
                        pipe = StableDiffusionXLPipeline.from_pretrained(
                            MODEL_ID, **kwargs
                        )
                else:
                    pipe = StableDiffusionXLPipeline.from_pretrained(MODEL_ID, **kwargs)
                pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                    pipe.scheduler.config,
                    use_karras_sigmas=True,
                )
                pipe = pipe.to(device)
                if hasattr(pipe, "enable_vae_slicing"):
                    pipe.enable_vae_slicing()
                elif hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_slicing"):
                    pipe.vae.enable_slicing()
                if hasattr(pipe, "enable_attention_slicing"):
                    pipe.enable_attention_slicing()

            logger.info(
                "Model '%s' loaded on %s in %.2fs",
                MODEL_ID,
                device,
                time.monotonic() - start,
            )
            return pipe
        except Exception:
            if pipe is not None:
                del pipe
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            raise

    def unload_if_idle(self) -> bool:
        if IDLE_UNLOAD_SECONDS <= 0:
            return False
        if not self._lock.acquire(blocking=False):
            return False
        try:
            if self._pipe is None:
                return False
            if time.monotonic() - self._last_used < IDLE_UNLOAD_SECONDS:
                return False
            logger.info(
                "Unloading model '%s' after %ds of inactivity to free VRAM.",
                MODEL_ID,
                IDLE_UNLOAD_SECONDS,
            )
            del self._pipe
            self._pipe = None
            self._device = None
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            return True
        finally:
            self._lock.release()

    def unload_now(self) -> None:
        with self._lock:
            if self._pipe is not None:
                del self._pipe
                self._pipe = None
                self._device = None
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()

    def generate(
        self,
        prompt: str,
        negative_prompt: Optional[str],
        steps: int,
        guidance_scale: float,
        width: int,
        height: int,
        seed: Optional[int],
    ) -> dict:
        cuda_ok, device_desc, driver_err = check_cuda_status()
        if not cuda_ok and not ALLOW_CPU:
            raise RuntimeError(
                f"CUDA unavailable on local image server ({driver_err or 'no CUDA device'} — host reboot may be required if NVIDIA driver was updated)"
            )

        target_device = "cuda" if cuda_ok else "cpu"

        with self._lock:
            self._busy = True
            try:
                if self._pipe is None or self._device != target_device:
                    if self._pipe is not None:
                        del self._pipe
                        self._pipe = None
                        gc.collect()
                    self._pipe = self._load_pipeline(target_device)
                    self._device = target_device

                effective_seed = (
                    seed if seed is not None else int.from_bytes(os.urandom(4), "big")
                )
                gen_device = "cpu" if IS_CHROMA else target_device
                generator = torch.Generator(device=gen_device).manual_seed(
                    effective_seed
                )
                effective_negative = (
                    negative_prompt
                    if negative_prompt is not None
                    else DEFAULT_NEGATIVE_PROMPT
                )

                start = time.monotonic()
                pipe_kwargs = {
                    "prompt": prompt,
                    "negative_prompt": effective_negative,
                    "num_inference_steps": steps,
                    "guidance_scale": guidance_scale,
                    "width": width,
                    "height": height,
                    "generator": generator,
                }
                if IS_CHROMA:
                    pipe_kwargs["num_images_per_prompt"] = 1
                result = self._pipe(**pipe_kwargs)
                image = result.images[0]
                buf = io.BytesIO()
                image.save(buf, format="PNG")
                image_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
                elapsed = round(time.monotonic() - start, 2)
                self._last_used = time.monotonic()

                return {
                    "image_base64": image_b64,
                    "model": MODEL_ID,
                    "seed": effective_seed,
                    "elapsed_seconds": elapsed,
                    "device": device_desc or target_device,
                }
            finally:
                self._busy = False


manager = PipelineManager()


class GenerateRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=2000)
    negative_prompt: Optional[str] = None
    steps: int = Field(default=DEFAULT_STEPS, ge=1, le=100)
    guidance_scale: float = Field(default=DEFAULT_GUIDANCE_SCALE, ge=1.0, le=20.0)
    width: int = Field(default=DEFAULT_WIDTH, ge=256, le=1536)
    height: int = Field(default=DEFAULT_HEIGHT, ge=256, le=1536)
    seed: Optional[int] = None


async def idle_watchdog() -> None:
    while True:
        await asyncio.sleep(30)
        try:
            manager.unload_if_idle()
        except Exception as exc:
            logger.warning("Idle unload watchdog error: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(idle_watchdog())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        manager.unload_now()


_fastapi_kwargs = {"title": "GemBot Local Image Server", "lifespan": lifespan}
if "telemetry" in inspect.signature(FastAPI.__init__).parameters:
    _fastapi_kwargs["telemetry"] = {
        "tracing": False,
        "metrics": False,
        "logs": False,
        "operation_spans": False,
    }
app = FastAPI(**_fastapi_kwargs)


@app.get("/health")
async def health():
    cuda_ok, device_desc, driver_err = check_cuda_status()
    return {
        "status": "ok" if (cuda_ok or ALLOW_CPU) else "degraded",
        "model": MODEL_ID,
        "cuda_available": cuda_ok,
        "device": device_desc,
        "driver_error": driver_err,
        "model_loaded": manager.is_loaded,
        "busy": manager.is_busy,
    }


@app.post("/generate")
async def generate(req: GenerateRequest):
    cuda_ok, _, driver_err = check_cuda_status()
    if not cuda_ok and not ALLOW_CPU:
        raise HTTPException(
            status_code=503,
            detail=(
                "CUDA unavailable on local image server "
                f"({driver_err or 'NVIDIA driver/library mismatch — host reboot required'})"
            ),
        )

    try:
        payload = await asyncio.to_thread(
            manager.generate,
            req.prompt,
            req.negative_prompt,
            req.steps,
            req.guidance_scale,
            req.width,
            req.height,
            req.seed,
        )
        return payload
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Image generation failed")
        raise HTTPException(status_code=500, detail=f"Generation failed: {exc}") from exc


def create_sockets() -> tuple[list[socket.socket], Optional[str]]:
    sockets: list[socket.socket] = []

    tcp_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    tcp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    tcp_sock.bind((HOST, PORT))
    tcp_sock.listen(128)
    tcp_sock.setblocking(False)
    sockets.append(tcp_sock)
    logger.info("Listening on TCP http://%s:%d", HOST, PORT)

    unix_path: Optional[str] = SOCKET_PATH.strip() if SOCKET_PATH else None
    if unix_path:
        parent = os.path.dirname(unix_path)
        if parent:
            os.makedirs(parent, mode=0o755, exist_ok=True)
        if os.path.exists(unix_path):
            os.unlink(unix_path)
        unix_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        unix_sock.bind(unix_path)
        os.chmod(unix_path, 0o666)
        unix_sock.listen(128)
        unix_sock.setblocking(False)
        sockets.append(unix_sock)
        logger.info("Listening on Unix socket %s", unix_path)

    return sockets, unix_path


def main() -> None:
    sockets, unix_path = create_sockets()
    uv_config = uvicorn.Config(
        app=app,
        log_level="info",
        access_log=True,
    )
    server = uvicorn.Server(uv_config)

    def handle_signal(signum, frame):
        server.should_exit = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    try:
        asyncio.run(server.serve(sockets=sockets))
    finally:
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
        if unix_path and os.path.exists(unix_path):
            try:
                os.unlink(unix_path)
            except OSError:
                pass


if __name__ == "__main__":
    main()
