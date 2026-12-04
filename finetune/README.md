# Qwen2.5-Omni-7B 数学模拟课堂微调工具包

本目录用于在本地低成本构建、质检并打包微调数据集，再上传到 AutoDL（RTX 4090 24GB）使用 `ms-swift` 对原版 `Qwen/Qwen2.5-Omni-7B` 的 Thinker 层进行 QLoRA 微调。

## 本地数据构建三步走

在仓库根目录执行（自动读取 `OpenMAIC/.env.local` 与 `.env.production` 中的模型和百炼 TTS 凭据）：

```powershell
# 1. 先生成 30 条预览样本（确认风格和人设满意后再跑全量，如 --limit 1500）
node finetune/generate-dataset.mjs --limit 30

# 2. 自动质检（零 LaTeX/符号残留校验）+ 去重 + 按子课题防泄漏切分
node finetune/validate-and-split.mjs

# 3. 为 30% 的样本合成教师语音 WAV，产出 ms-swift 混合模态 JSONL
node finetune/synthesize-audio.mjs --ratio 0.3
```

产物位于 `finetune/data/`：
- `train_omni.jsonl`、`val_omni.jsonl`、`test_omni.jsonl`：直接供 `ms-swift` 训练与评测的混合模态文件
- `audios/*.wav`：教师提问音频（相对路径已写入 `audios` 字段）
- `manifest.json`：通过率、学段/模块/行为分布、拦截原因及防泄漏校验报告
- `rejected.jsonl`：被质检拦截的样本及原因

## AutoDL RTX 4090（24GB）训练命令参考（ms-swift）

将 `finetune/data/` 上传到 `/root/autodl-tmp/pedametri-data/` 后，在 AutoDL 终端运行：

```bash
pip install -U ms-swift qwen-omni-utils bitsandbytes peft

# QLoRA 微调原版 Qwen/Qwen2.5-Omni-7B（冻结音视觉编码器与 Talker，只训 Thinker LoRA）
CUDA_VISIBLE_DEVICES=0 swift sft \
  --model Qwen/Qwen2.5-Omni-7B \
  --train_type lora \
  --quant_bits 4 \
  --bnb_4bit_quant_type nf4 \
  --bnb_4bit_compute_dtype bfloat16 \
  --torch_dtype bfloat16 \
  --dataset /root/autodl-tmp/pedametri-data/train_omni.jsonl \
  --val_dataset /root/autodl-tmp/pedametri-data/val_omni.jsonl \
  --target_modules all-linear \
  --freeze_vit true \
  --freeze_aligner true \
  --lora_rank 8 \
  --lora_alpha 16 \
  --num_train_epochs 3 \
  --per_device_train_batch_size 1 \
  --gradient_accumulation_steps 16 \
  --learning_rate 1e-4 \
  --max_length 2048 \
  --gradient_checkpointing true \
  --eval_steps 50 \
  --save_steps 50 \
  --save_total_limit 3 \
  --output_dir /root/autodl-tmp/pedametri-omni-lora
```

训练完成后合并 LoRA 适配器并重新加载到封存测试集 `test_omni.jsonl` 上做基线对比。

## 第六步：低延迟测速、部署与接入 OpenMAIC

### 1. 下次开机后先跑 1 分钟测速（决定用哪种延迟模式）

将 `finetune/benchmark_omni.py` 和 `finetune/omni_server.py` 上传到 AutoDL `/root/autodl-tmp/` 后运行：

```bash
python /root/autodl-tmp/benchmark_omni.py --model /root/autodl-tmp/pedametri-omni-merged
```

- 如果 **原生端到端 `mode=omni`** 热请求耗时在 **2–5 秒内**：直接用 `--mode omni`（100% 自研端到端语音，零外部 TTS 依赖）；
- 如果 **原生端到端仍较慢（>6 秒）**：改用 `--mode thinker_tts`（先装 `pip install edge-tts`，微调 Thinker 0.3s 吐首句 + 异步逐句 TTS，首字发声 TTFA 压到 **1.2–1.8 秒**）。

### 2. 启动 AutoDL 推理服务（通过 AutoDL「自定义服务」映射 6006 端口）

```bash
pip install -U fastapi uvicorn edge-tts
export TEACHER_LOCAL_OMNI_TOKEN="换成你自己的至少32位随机密钥"

# 方式 A：原生端到端模式
python /root/autodl-tmp/omni_server.py \
  --model /root/autodl-tmp/pedametri-omni-merged \
  --mode omni \
  --host 0.0.0.0 \
  --port 6006

# 方式 B：极速流式首句模式（TTFA ~1.2-1.8s）
# python /root/autodl-tmp/omni_server.py \
#   --model /root/autodl-tmp/pedametri-omni-merged \
#   --mode thinker_tts \
#   --host 0.0.0.0 \
#   --port 6006
```

### 3. 在 OpenMAIC 中配置环境变量（开启自建微调模型）

在 `OpenMAIC/.env.local` 或生产 `.env.production` 中添加（确保语音网关 `TEACHER_VOICE_RESPONSE_MODE=sentence`）：

```dotenv
TEACHER_VOICE_RESPONSE_MODE=sentence
TEACHER_LOCAL_OMNI_URL=https://你的AutoDL公网地址/v1/student-speech
TEACHER_LOCAL_OMNI_TOKEN=与AutoDL端一致的随机密钥
TEACHER_LOCAL_OMNI_VOICE=Chelsie
TEACHER_LOCAL_OMNI_MAX_TOKENS=76
TEACHER_LOCAL_OMNI_TIMEOUT_MS=25000
# AutoDL 关机省钱时自动回退到原云端链路（演示强制走自建模型可设为 false）
TEACHER_LOCAL_OMNI_FALLBACK=true
```

