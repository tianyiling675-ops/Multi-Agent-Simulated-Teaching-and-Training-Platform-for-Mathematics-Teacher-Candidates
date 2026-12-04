"""
在 AutoDL 上一键对比两种模式真实延迟（冷启动 vs 热请求 vs 首句 TTFA）：
  1. 原生端到端 Omni (Thinker + Talker, sdpa, max_new_tokens=72)
  2. 极速流式 Thinker (仅 Thinker 吐出首句耗时，用于评估 thinker_tts 模式)

用法：
  python benchmark_omni.py --model /root/autodl-tmp/pedametri-omni-merged
"""

import argparse
import threading
import time
import torch
from transformers import (
    Qwen2_5OmniForConditionalGeneration,
    Qwen2_5OmniProcessor,
    TextIteratorStreamer,
)

OFFICIAL_SYSTEM = (
    "You are Qwen, a virtual human developed by the Qwen Team, Alibaba Group, "
    "capable of perceiving auditory and visual inputs, as well as generating text and speech."
)

USER_PROMPT = (
    "【课堂背景与角色约束】你是高中数学模拟课堂中的虚拟学生「小林」，基础较好，表达积极。"
    "当前课题：导数与极值；板书：f'(x)=x^2-1，判断 x=1 处是否极值。\n"
    "【本次发言要求】用简短自然的中文口语直接回应老师（1-2句、不超过50字），严禁输出任何LaTeX或数学符号。\n"
    "老师提问：小林，令 f 撇 x 等于零解出 x 等于一，这个点一定是极值点吗？还要检查什么？"
)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="/root/autodl-tmp/pedametri-omni-merged")
    parser.add_argument("--max-tokens", type=int, default=72)
    args = parser.parse_args()

    processor = Qwen2_5OmniProcessor.from_pretrained(args.model)
    model = Qwen2_5OmniForConditionalGeneration.from_pretrained(
        args.model, dtype=torch.bfloat16, device_map="auto", attn_implementation="sdpa"
    )
    model.eval()

    conv = [
        {"role": "system", "content": [{"type": "text", "text": OFFICIAL_SYSTEM}]},
        {"role": "user", "content": [{"type": "text", "text": USER_PROMPT}]},
    ]
    text = processor.apply_chat_template(conv, add_generation_prompt=True, tokenize=False)
    inputs = processor(text=text, return_tensors="pt", padding=True).to(model.device)

    print("=== 1) 原生端到端 mode=omni（含 Talker 出声）===")
    for i in range(1, 4):
        t0 = time.time()
        with torch.inference_mode():
            text_ids, audio = model.generate(**inputs, speaker="Chelsie", max_new_tokens=args.max_tokens)
        dt = time.time() - t0
        dur = audio.reshape(-1).shape[0] / 24000
        reply = processor.batch_decode(text_ids[:, inputs.input_ids.shape[1] :], skip_special_tokens=True)[0].strip()
        tag = "冷启动" if i == 1 else "热请求"
        print(f"  第 {i} 次 ({tag}) | 总耗时: {dt:.2f}s | 音频: {dur:.2f}s | 文本: {reply}")

    print("\n=== 2) 极速流式 Thinker（测首句切分耗时，加 TTS 约 +0.5s 即为 TTFA）===")
    for i in range(1, 3):
        streamer = TextIteratorStreamer(processor.tokenizer, skip_prompt=True, skip_special_tokens=True)
        t0 = time.time()
        th = threading.Thread(
            target=lambda: model.thinker.generate(**inputs, max_new_tokens=args.max_tokens, streamer=streamer),
            daemon=True,
        )
        th.start()
        buf = ""
        first_sentence_at = None
        for piece in streamer:
            buf += piece
            if first_sentence_at is None and any(p in buf for p in "。！？!?，,") and len(buf) >= 10:
                first_sentence_at = time.time() - t0
        th.join()
        total = time.time() - t0
        print(
            f"  第 {i} 次 | 首句文本出炉: {first_sentence_at or total:.2f}s | 全部文本结束: {total:.2f}s | 文本: {buf.strip()}"
        )


if __name__ == "__main__":
    main()
