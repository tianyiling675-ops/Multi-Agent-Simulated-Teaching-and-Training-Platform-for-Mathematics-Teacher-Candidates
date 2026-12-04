"""
Pedametri 微调 Qwen2.5-Omni-7B 推理服务（部署于 AutoDL GPU 实例）

支持两种低延迟模式（对 OpenMAIC 暴露完全一致的 NDJSON 协议，单声道 24kHz PCM16）：
  1. --mode omni         : 原生端到端 Thinker + Talker（sdpa + 启动预热 + 控字数 + 断连中止）
  2. --mode thinker_tts  : 极速流式 Thinker（0.3s 吐首句）+ 异步逐句 TTS（首字发声 ~1.2-1.8s）

启动示例（在 AutoDL 终端）：
  export TEACHER_LOCAL_OMNI_TOKEN="换成至少32位随机密钥"
  python omni_server.py \
    --model /root/autodl-tmp/pedametri-omni-merged \
    --mode omni \
    --host 0.0.0.0 \
    --port 6006
"""

import argparse
import asyncio
import base64
import hmac
import io
import json
import os
import queue
import re
import subprocess
import threading
import time
from typing import AsyncIterator, Optional

import numpy as np
import torch
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from transformers import (
    Qwen2_5OmniForConditionalGeneration,
    Qwen2_5OmniProcessor,
    StoppingCriteria,
    StoppingCriteriaList,
    TextIteratorStreamer,
)

# Qwen2.5-Omni Talker 硬性要求：system 必须一字不差地等于官方默认句，否则语音会崩坏复读
OFFICIAL_OMNI_SYSTEM_PROMPT = (
    "You are Qwen, a virtual human developed by the Qwen Team, Alibaba Group, "
    "capable of perceiving auditory and visual inputs, as well as generating text and speech."
)

MAX_PCM_BYTES = 24000 * 2 * 25  # 与 OpenMAIC speech-pcm.ts 保持一致：单句最长 25 秒
SENTENCE_END_RE = re.compile(r"[。！？!?；;]")
COMMA_SPLIT_RE = re.compile(r"[，,、]")


class CancelStoppingCriteria(StoppingCriteria):
    def __init__(self, cancel_event: threading.Event):
        self.cancel_event = cancel_event

    def __call__(self, input_ids, scores, **kwargs) -> bool:
        return self.cancel_event.is_set()


class SpeechRequest(BaseModel):
    system: str = Field(..., min_length=1, max_length=24000)
    purpose: str = Field(default="用学生身份简短回应老师最新的问题或点名。", max_length=2000)
    voice: str = Field(default="Chelsie", max_length=64)
    maxNewTokens: int = Field(default=76, ge=16, le=160)


def float_audio_to_pcm16_bytes(audio_tensor: torch.Tensor) -> bytes:
    arr = audio_tensor.reshape(-1).detach().float().cpu().numpy()
    arr = np.clip(arr, -1.0, 1.0)
    pcm = (arr * 32767.0).astype("<i2").tobytes()
    if len(pcm) > MAX_PCM_BYTES:
        pcm = pcm[:MAX_PCM_BYTES]
    if len(pcm) % 2 == 1:
        pcm = pcm[:-1]
    return pcm


def mp3_bytes_to_pcm24k(mp3_bytes: bytes) -> bytes:
    """使用 ffmpeg 将 edge-tts 输出的 mp3 转成单声道 24kHz PCM16"""
    proc = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "-ac",
            "1",
            "-ar",
            "24000",
            "pipe:1",
        ],
        input=mp3_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    pcm = proc.stdout
    if len(pcm) > MAX_PCM_BYTES:
        pcm = pcm[:MAX_PCM_BYTES]
    if len(pcm) % 2 == 1:
        pcm = pcm[:-1]
    return pcm


async def synthesize_edge_tts_pcm24k(text: str, edge_voice: str) -> bytes:
    import edge_tts

    communicate = edge_tts.Communicate(text, voice=edge_voice)
    buf = io.BytesIO()
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            buf.write(chunk["data"])
    raw = buf.getvalue()
    if not raw:
        raise RuntimeError("edge-tts returned empty audio")
    return await asyncio.to_thread(mp3_bytes_to_pcm24k, raw)


def build_user_prompt(system_context: str, purpose: str) -> str:
    return (
        "【课堂背景与角色约束】\n"
        f"{system_context.strip()}\n\n"
        "【本次发言要求】\n"
        f"{purpose.strip()}\n"
        "请像真实中学生一样用简短自然的中文口语直接回应老师（尽量 1-2 句、不超过 60 字），"
        "严禁输出任何 LaTeX 或数学符号，所有数学公式必须直接用准确自然的中文口语读法表达。"
    )


def build_conversation(system_context: str, purpose: str):
    return [
        {"role": "system", "content": [{"type": "text", "text": OFFICIAL_OMNI_SYSTEM_PROMPT}]},
        {"role": "user", "content": [{"type": "text", "text": build_user_prompt(system_context, purpose)}]},
    ]


class OmniRuntime:
    def __init__(self, model_dir: str, mode: str, edge_voice: str, max_concurrency: int):
        self.model_dir = model_dir
        self.mode = mode
        self.edge_voice = edge_voice
        self.semaphore = asyncio.Semaphore(max_concurrency)
        self.ready = False
        self.busy = 0
        self.processor: Optional[Qwen2_5OmniProcessor] = None
        self.model: Optional[Qwen2_5OmniForConditionalGeneration] = None

    def load_and_warmup(self):
        t0 = time.time()
        print(f"[omni_server] 正在加载模型 ({self.mode}): {self.model_dir}", flush=True)
        self.processor = Qwen2_5OmniProcessor.from_pretrained(self.model_dir)
        self.model = Qwen2_5OmniForConditionalGeneration.from_pretrained(
            self.model_dir,
            dtype=torch.bfloat16,
            device_map="auto",
            attn_implementation="sdpa",
        )
        if self.mode == "thinker_tts":
            # 仅跑微调后的 Thinker，释放 Talker 显存
            self.model.disable_talker()
        self.model.eval()
        print(f"[omni_server] 模型加载完成 ({time.time() - t0:.2f}s)，正在预热 CUDA 内核...", flush=True)

        # 启动预热：彻底消掉首次请求的 Triton/CUDA 编译延迟
        warm_conv = build_conversation(
            "你是高中数学虚拟学生「小林」，基础较好。当前板书：x^2=4。",
            "用一句话简短回应老师：x 平方等于四，x 等于多少？",
        )
        text = self.processor.apply_chat_template(warm_conv, add_generation_prompt=True, tokenize=False)
        inputs = self.processor(text=text, return_tensors="pt", padding=True).to(self.model.device)
        tw = time.time()
        with torch.inference_mode():
            if self.mode == "omni":
                self.model.generate(**inputs, speaker="Chelsie", max_new_tokens=24)
            else:
                self.model.thinker.generate(**inputs, max_new_tokens=24)
        self.ready = True
        print(f"[omni_server] 预热完成 ({time.time() - tw:.2f}s)，服务已就绪！", flush=True)

    def generate_omni_once(
        self, system_context: str, purpose: str, speaker: str, max_new_tokens: int, cancel_event: threading.Event
    ):
        assert self.processor is not None and self.model is not None
        conv = build_conversation(system_context, purpose)
        text = self.processor.apply_chat_template(conv, add_generation_prompt=True, tokenize=False)
        inputs = self.processor(text=text, return_tensors="pt", padding=True).to(self.model.device)
        valid_speaker = speaker if speaker in ("Chelsie", "Ethan") else "Chelsie"
        stopping = StoppingCriteriaList([CancelStoppingCriteria(cancel_event)])
        with torch.inference_mode():
            text_ids, audio = self.model.generate(
                **inputs,
                speaker=valid_speaker,
                max_new_tokens=max_new_tokens,
                stopping_criteria=stopping,
            )
        if cancel_event.is_set():
            return "", b""
        reply = self.processor.batch_decode(
            text_ids[:, inputs.input_ids.shape[1] :], skip_special_tokens=True
        )[0].strip()
        pcm = float_audio_to_pcm16_bytes(audio)
        return reply, pcm

    async def stream_thinker_tts(
        self,
        system_context: str,
        purpose: str,
        max_new_tokens: int,
        cancel_event: threading.Event,
    ) -> AsyncIterator[dict]:
        """流式吐出微调 Thinker 文本，遇句末或较长逗号立即切句并合成 24kHz PCM"""
        assert self.processor is not None and self.model is not None
        conv = build_conversation(system_context, purpose)
        text = self.processor.apply_chat_template(conv, add_generation_prompt=True, tokenize=False)
        inputs = self.processor(text=text, return_tensors="pt", padding=True).to(self.model.device)

        streamer = TextIteratorStreamer(
            self.processor.tokenizer, skip_prompt=True, skip_special_tokens=True
        )
        stopping = StoppingCriteriaList([CancelStoppingCriteria(cancel_event)])
        text_queue: queue.Queue = queue.Queue()

        def run_generate():
            try:
                with torch.inference_mode():
                    self.model.thinker.generate(
                        **inputs,
                        max_new_tokens=max_new_tokens,
                        streamer=streamer,
                        stopping_criteria=stopping,
                    )
            except Exception as exc:
                text_queue.put(("error", exc))

        def pump_streamer():
            try:
                for piece in streamer:
                    if cancel_event.is_set():
                        break
                    text_queue.put(("chunk", piece))
            finally:
                text_queue.put(("end", None))

        gen_thread = threading.Thread(target=run_generate, daemon=True)
        pump_thread = threading.Thread(target=pump_streamer, daemon=True)
        gen_thread.start()
        pump_thread.start()

        buffer = ""
        sent_index = 0
        pending_tasks: list[tuple[int, str, asyncio.Task]] = []

        def pop_ready_sentences(flush: bool = False) -> list[str]:
            nonlocal buffer
            out = []
            while True:
                m = SENTENCE_END_RE.search(buffer)
                if m:
                    seg = buffer[: m.end()].strip()
                    buffer = buffer[m.end() :]
                    if seg:
                        out.append(seg)
                    continue
                # 首句为了极速出声，超过 14 字遇到逗号也立刻切分
                if sent_index == 0 and len(pending_tasks) == 0 and len(buffer) >= 14:
                    cm = COMMA_SPLIT_RE.search(buffer)
                    if cm and cm.end() >= 8:
                        seg = buffer[: cm.end()].strip()
                        buffer = buffer[cm.end() :]
                        if seg:
                            out.append(seg)
                        continue
                break
            if flush and buffer.strip():
                out.append(buffer.strip())
                buffer = ""
            return out

        while True:
            if cancel_event.is_set():
                for _, _, task in pending_tasks:
                    task.cancel()
                return
            try:
                kind, payload = await asyncio.to_thread(text_queue.get, True, 0.05)
            except queue.Empty:
                # 顺便把已经合成好的最前一句立即推送
                while pending_tasks and pending_tasks[0][2].done():
                    idx, seg, task = pending_tasks.pop(0)
                    pcm = await task
                    if pcm and not cancel_event.is_set():
                        yield {
                            "type": "sentence",
                            "index": idx,
                            "displayText": seg,
                            "spokenText": seg,
                            "durationMs": round(len(pcm) / 48),
                            "pcm": base64.b64encode(pcm).decode("ascii"),
                        }
                continue

            if kind == "error":
                raise payload
            if kind == "chunk":
                buffer += payload
                for seg in pop_ready_sentences(False):
                    idx = sent_index
                    sent_index += 1
                    task = asyncio.create_task(synthesize_edge_tts_pcm24k(seg, self.edge_voice))
                    pending_tasks.append((idx, seg, task))
            elif kind == "end":
                for seg in pop_ready_sentences(True):
                    idx = sent_index
                    sent_index += 1
                    task = asyncio.create_task(synthesize_edge_tts_pcm24k(seg, self.edge_voice))
                    pending_tasks.append((idx, seg, task))
                break

        # 按顺序等待并推送剩余句子
        for idx, seg, task in pending_tasks:
            if cancel_event.is_set():
                task.cancel()
                return
            pcm = await task
            if pcm:
                yield {
                    "type": "sentence",
                    "index": idx,
                    "displayText": seg,
                    "spokenText": seg,
                    "durationMs": round(len(pcm) / 48),
                    "pcm": base64.b64encode(pcm).decode("ascii"),
                }

        if sent_index == 0:
            raise RuntimeError("学生没有返回回答。")
        yield {"type": "done", "sentences": sent_index}


def create_app(runtime: OmniRuntime, expected_token: str, queue_timeout: float) -> FastAPI:
    app = FastAPI(title="Pedametri Qwen2.5-Omni Classroom Speech Server")

    @app.get("/health")
    async def health():
        return {
            "ok": runtime.ready,
            "mode": runtime.mode,
            "ready": runtime.ready,
            "busy": runtime.busy,
        }

    @app.post("/v1/student-speech")
    async def student_speech(
        body: SpeechRequest,
        request: Request,
        authorization: Optional[str] = Header(default=None),
    ):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="Missing bearer token")
        provided = authorization[7:].strip()
        if not hmac.compare_digest(provided, expected_token):
            raise HTTPException(status_code=403, detail="Invalid bearer token")
        if not runtime.ready:
            raise HTTPException(status_code=503, detail="Model warming up")

        try:
            await asyncio.wait_for(runtime.semaphore.acquire(), timeout=queue_timeout)
        except asyncio.TimeoutError:
            raise HTTPException(status_code=503, detail="GPU busy, queue timeout")

        runtime.busy += 1
        cancel_event = threading.Event()

        async def watch_disconnect():
            while not cancel_event.is_set():
                if await request.is_disconnected():
                    cancel_event.set()
                    return
                await asyncio.sleep(0.1)

        async def event_stream():
            watcher = asyncio.create_task(watch_disconnect())
            t0 = time.time()
            try:
                if runtime.mode == "omni":
                    reply, pcm = await asyncio.to_thread(
                        runtime.generate_omni_once,
                        body.system,
                        body.purpose,
                        body.voice,
                        body.maxNewTokens,
                        cancel_event,
                    )
                    if cancel_event.is_set():
                        return
                    if not reply or not pcm:
                        yield json.dumps({"type": "error", "message": "学生没有生成有效语音。"}, ensure_ascii=False) + "\n"
                        return
                    packet = {
                        "type": "sentence",
                        "index": 0,
                        "displayText": reply,
                        "spokenText": reply,
                        "durationMs": round(len(pcm) / 48),
                        "pcm": base64.b64encode(pcm).decode("ascii"),
                    }
                    yield json.dumps(packet, ensure_ascii=False) + "\n"
                    yield json.dumps({"type": "done", "sentences": 1}, ensure_ascii=False) + "\n"
                    print(
                        f"[omni] 完成 | 耗时={time.time()-t0:.2f}s | 音频={len(pcm)/48000:.2f}s | 字数={len(reply)}",
                        flush=True,
                    )
                else:
                    first_logged = False
                    async for packet in runtime.stream_thinker_tts(
                        body.system, body.purpose, body.maxNewTokens, cancel_event
                    ):
                        if not first_logged and packet.get("type") == "sentence":
                            first_logged = True
                            print(f"[thinker_tts] 首句到达 TTFA={time.time()-t0:.2f}s", flush=True)
                        yield json.dumps(packet, ensure_ascii=False) + "\n"
                    print(f"[thinker_tts] 整轮完成 总耗时={time.time()-t0:.2f}s", flush=True)
            except Exception as exc:
                if not cancel_event.is_set():
                    print(f"[omni_server] 生成异常: {exc}", flush=True)
                    yield json.dumps({"type": "error", "message": f"GPU 语音生成失败：{exc}"}, ensure_ascii=False) + "\n"
            finally:
                cancel_event.set()
                watcher.cancel()
                runtime.busy -= 1
                runtime.semaphore.release()

        return StreamingResponse(
            event_stream(),
            media_type="application/x-ndjson; charset=utf-8",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    return app


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="合并后的模型目录，如 /root/autodl-tmp/pedametri-omni-merged")
    parser.add_argument("--mode", choices=["omni", "thinker_tts"], default="omni")
    parser.add_argument("--edge-voice", default="zh-CN-XiaoxiaoNeural", help="thinker_tts 模式使用的中文音色")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=6006)
    parser.add_argument("--max-concurrency", type=int, default=1)
    parser.add_argument("--queue-timeout", type=float, default=8.0)
    args = parser.parse_args()

    token = os.environ.get("TEACHER_LOCAL_OMNI_TOKEN", "").strip()
    if len(token) < 16:
        raise SystemExit("安全限制：启动前必须设置环境变量 TEACHER_LOCAL_OMNI_TOKEN（至少 16 个字符）")

    runtime = OmniRuntime(args.model, args.mode, args.edge_voice, args.max_concurrency)
    runtime.load_and_warmup()
    app = create_app(runtime, token, args.queue_timeout)

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
