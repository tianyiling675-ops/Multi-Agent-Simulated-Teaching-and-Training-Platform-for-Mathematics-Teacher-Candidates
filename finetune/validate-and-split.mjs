/**
 * 对 finetune/data/raw.jsonl 执行自动质检、去重、按子课题防泄漏切分，
 * 输出可供 ms-swift 直接训练的 train/val/test.jsonl 及统计报告 manifest.json。
 *
 * 用法：
 *   node finetune/validate-and-split.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleFingerprint, splitByGroup, validateSample } from './quality-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const RAW_FILE = path.join(DATA_DIR, 'raw.jsonl');

function writeJsonl(filePath, items) {
  const content = items.map((item) => JSON.stringify(item)).join('\n');
  fs.writeFileSync(filePath, content ? content + '\n' : '', 'utf8');
}

function stripToSwift(item) {
  return { messages: item.messages };
}

function countBy(items, fn) {
  const map = {};
  for (const item of items) {
    const key = fn(item) || 'unknown';
    map[key] = (map[key] || 0) + 1;
  }
  return map;
}

function main() {
  if (!fs.existsSync(RAW_FILE)) {
    console.error(`未找到原始数据文件：${RAW_FILE}，请先运行 node finetune/generate-dataset.mjs`);
    process.exit(1);
  }

  const rawLines = fs.readFileSync(RAW_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const passed = [];
  const rejected = [];
  const seen = new Set();
  const rejectReasonCounts = {};

  for (let i = 0; i < rawLines.length; i++) {
    let item;
    try {
      item = JSON.parse(rawLines[i]);
    } catch {
      rejected.push({ line: i + 1, reasons: ['invalid_json'] });
      rejectReasonCounts.invalid_json = (rejectReasonCounts.invalid_json || 0) + 1;
      continue;
    }

    const fp = sampleFingerprint(item);
    if (seen.has(fp)) {
      rejected.push({ ...item, rejectReasons: ['duplicate'] });
      rejectReasonCounts.duplicate = (rejectReasonCounts.duplicate || 0) + 1;
      continue;
    }

    const check = validateSample(item);
    if (!check.ok) {
      rejected.push({ ...item, rejectReasons: check.reasons });
      for (const r of check.reasons) {
        rejectReasonCounts[r] = (rejectReasonCounts[r] || 0) + 1;
      }
      continue;
    }

    seen.add(fp);
    passed.push(item);
  }

  const { train, val, test, groupAssignments } = splitByGroup(passed, {
    valRatio: 0.1,
    testRatio: 0.1,
  });

  // 验证无 groupId 跨集合泄漏
  const trainGroups = new Set(train.map((x) => x.meta?.groupId));
  const valGroups = new Set(val.map((x) => x.meta?.groupId));
  const testGroups = new Set(test.map((x) => x.meta?.groupId));
  const overlapTrainVal = [...trainGroups].filter((g) => valGroups.has(g));
  const overlapTrainTest = [...trainGroups].filter((g) => testGroups.has(g));
  const overlapValTest = [...valGroups].filter((g) => testGroups.has(g));
  if (overlapTrainVal.length || overlapTrainTest.length || overlapValTest.length) {
    throw new Error('检测到子课题分组泄漏，切分中止！');
  }

  // 写出纯 ms-swift 格式（可直接训练）与带 meta 格式（供音频合成脚本使用）
  writeJsonl(path.join(DATA_DIR, 'train.jsonl'), train.map(stripToSwift));
  writeJsonl(path.join(DATA_DIR, 'val.jsonl'), val.map(stripToSwift));
  writeJsonl(path.join(DATA_DIR, 'test.jsonl'), test.map(stripToSwift));

  writeJsonl(path.join(DATA_DIR, 'train_meta.jsonl'), train);
  writeJsonl(path.join(DATA_DIR, 'val_meta.jsonl'), val);
  writeJsonl(path.join(DATA_DIR, 'test_meta.jsonl'), test);
  writeJsonl(path.join(DATA_DIR, 'rejected.jsonl'), rejected);

  const manifest = {
    generatedAt: new Date().toISOString(),
    rawTotal: rawLines.length,
    passedTotal: passed.length,
    rejectedTotal: rejected.length,
    passRate: rawLines.length ? Number(((passed.length / rawLines.length) * 100).toFixed(2)) : 0,
    splits: {
      train: train.length,
      val: val.length,
      test: test.length,
    },
    leakageCheck: 'passed_zero_group_overlap',
    byStage: countBy(passed, (x) => x.meta?.stage),
    byModule: countBy(passed, (x) => x.meta?.moduleTitle),
    byBehavior: countBy(passed, (x) => x.meta?.behavior),
    rejectReasonCounts,
    groupAssignments,
  };

  fs.writeFileSync(path.join(DATA_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  console.log('=== 质检与切分完成 ===');
  console.log(`原始样本: ${manifest.rawTotal} | 通过: ${manifest.passedTotal} (${manifest.passRate}%) | 拦截: ${manifest.rejectedTotal}`);
  console.log(`切分结果: train=${train.length}, val=${val.length}, test=${test.length} (零分组泄漏)`);
  if (Object.keys(rejectReasonCounts).length) {
    console.log('拦截原因统计:', rejectReasonCounts);
  }
  console.log(`统计报告已保存至: ${path.join(DATA_DIR, 'manifest.json')}`);
}

main();
