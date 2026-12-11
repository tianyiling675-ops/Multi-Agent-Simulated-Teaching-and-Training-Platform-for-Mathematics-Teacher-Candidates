import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { qwenVoiceAdapter } from './teacher-voice-qwen.mjs';

const MAX_BUFFER = 512 * 1024;
const iso = () => new Date().toISOString();
const send = (socket, message) => {
  if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFER) return false;
  socket.send(JSON.stringify(message));
  return true;
};
function closeProvider(socket) {
  socket?.close();
  socket?.terminate?.();
}

// Reserve the entire roster plus one authoritative ASR connection, across rooms.
export function createUpstreamBudget(max = 64) {
  let used = 0;
  return {
    reserve(count) {
      if (used + count > max) throw new Error('实时语音并发额度不足，无法让全班加入。');
      used += count;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          used -= count;
        }
      };
    },
    get used() {
      return used;
    },
  };
}
export function verifiedSegmentProbe(report) {
  return (
    report?.schemaVersion === 2 &&
    report.strictCodewordPrefix === true &&
    report.model === 'qwen3.5-omni-flash-realtime' &&
    report.configured === true &&
    report.overlapObserved === true &&
    report.commitDuringGeneration === true &&
    report.firstCodewordMatched === true &&
    report.secondCodewordMatched === true &&
    Array.isArray(report.errors) &&
    report.errors.length === 0
  );
}
const QUESTION_ENDING_RE =
  /([？?]\s*$|(吗|呢|为什么|怎么|多少|哪[个些里位]|对不对|是不是|可以吗|行不行|请.{0,12}[回答说讲]|大家想一想|谁来[说答讲])[？?。！!]?\s*$)/;

function floorDelayMs(input) {
  const targetMs = QUESTION_ENDING_RE.test(input?.confirmed ?? '') ? 250 : 750;
  const elapsed = Date.now() - (input?.stoppedAt ?? 0);
  return Math.max(targetMs === 250 ? 120 : 150, targetMs - elapsed);
}

function logTurnLatency(active) {
  const m = active?.metrics;
  if (!m) return;
  const now = Date.now();
  console.info(
    JSON.stringify({
      event: 'classroom-turn-latency',
      trigger: m.trigger,
      mode: active.sentenceMode ? 'sentence' : 'omni',
      ...(m.startedAt ? { totalToFirstAudioMs: now - m.startedAt } : {}),
      ...(m.startedAt && m.plannedAt ? { planMs: m.plannedAt - m.startedAt } : {}),
      ...(m.plannedAt && m.configuredAt ? { configMs: m.configuredAt - m.plannedAt } : {}),
      ...(m.configuredAt && m.firstAudioAt
        ? { modelFirstAudioMs: m.firstAudioAt - m.configuredAt }
        : {}),
      ...(m.firstAudioAt ? { authCheckMs: now - m.firstAudioAt } : {}),
    }),
  );
}

const defaultBudget = createUpstreamBudget();

export function connectClassroomVoiceClient(
  client,
  {
    origin,
    bridge,
    connectProvider,
    voice = 'Tina',
    adapter = qwenVoiceAdapter,
    budget = defaultBudget,
    transcriptionDrainMs = 3000,
    heartbeatMs = 2000,
    segmentedInput = false,
    interventionTimeoutMs = 2400,
    streamResponse,
  },
) {
  let ticket, snapshot, listener, authorization, finishPromise, releaseBudget;
  let claimed = false,
    ready = false,
    draining = false,
    ending = false,
    saveFailed = false;
  let writes = Promise.resolve(),
    controls = Promise.resolve(),
    playbackWrites = Promise.resolve(),
    syncTask,
    planController;
  let currentInput, currentOutput, wakeDrain, wakePlayback, plannedInput, intervention;
  let pendingCallOn, queuedCallOnStudentId;
  let draftInFlight = false;
  let supportsHold = false;
  let supportsSentences = false;
  let lastQuestionHands;
  const inputs = new Map(),
    workers = new Map(),
    outputs = new Map();
  const preRoll = [];
  const textOperations = new Map();
  let preRollBytes = 0;
  let syncFailures = 0;
  let heartbeatPending = false;
  let displayPending = false,
    displaySequence = 0;
  let retainedDisplayOutput;
  const setup = setTimeout(() => fail('全班语音连接超时。'), 12000);
  // The room follows the classroom lifecycle. Heartbeats revoke ended/replaced rooms;
  // an unrelated 30-minute timer must not hang up a still-running lesson.
  const heartbeat = setInterval(() => {
    if (!claimed || draining || heartbeatPending) return;
    heartbeatPending = true;
    void synchronize()
      .then(() => {
        if (syncFailures && !draining)
          send(client, { type: 'notice', message: '课堂状态同步已恢复，麦克风持续收听。' });
        syncFailures = 0;
      })
      .catch((cause) => {
        if (draining) return;
        // A timeout or temporary server failure does not revoke the room.
        // Explicit authorization/state rejections must still close it immediately.
        const temporary =
          !cause?.status || cause.status === 408 || cause.status === 429 || cause.status >= 500;
        if (!temporary || ++syncFailures >= 3) fail('课堂连接已失效。', cause);
        else
          send(client, {
            type: 'notice',
            message: '课堂状态同步暂时失败，正在重试；麦克风仍在收听。',
          });
      })
      .finally(() => {
        heartbeatPending = false;
      });
  }, heartbeatMs);
  const api = (action, body = {}, signal) => bridge({ action, ticket, ...body }, signal);
  const control = (action, body) => {
    const task = controls.then(() => api(action, body));
    controls = task.catch(() => {});
    return task;
  };
  const playbackControl = (action, body) => {
    const task = playbackWrites.then(() => api(action, body));
    playbackWrites = task.catch(() => {});
    return task;
  };
  const identity = (active) => ({
    id: active.id,
    studentId: active.studentId,
    epoch: active.epoch,
    transportEpoch: snapshot.transportEpoch,
  });
  function publishQuestionHands(state) {
    const next = state.questionHands;
    if (
      !next ||
      (lastQuestionHands &&
        (next.revision < lastQuestionHands.revision ||
          (next.revision === lastQuestionHands.revision &&
            next.sampledAt <= lastQuestionHands.sampledAt)))
    )
      return;
    const changed = next.students.join('\0') !== lastQuestionHands?.students.join('\0');
    lastQuestionHands = next;
    if (changed)
      send(client, {
        type: 'question-hands',
        transportEpoch: snapshot.transportEpoch,
        students: next.students,
      });
  }
  function roster() {
    send(client, {
      type: 'roster',
      transportEpoch: snapshot.transportEpoch,
      students: [...workers.values()].map((w) => ({ id: w.id, phase: w.phase })),
    });
  }
  function status(worker, phase, heardSeq) {
    worker.phase = phase;
    roster();
    const task = (worker.statusWrite ?? Promise.resolve()).then(() =>
      api('room-status', {
        studentId: worker.id,
        phase,
        ...(heardSeq !== undefined ? { heardSeq } : {}),
      }),
    );
    worker.statusWrite = task;
    void task.catch((cause) => {
      if (!draining) fail('学生状态未能保存。', cause);
    });
  }
  function record(event) {
    const precedingControls = controls;
    const task = writes.then(() => precedingControls).then(() => api('room-record', { event }));
    writes = task.then(
      () => {
        send(client, { type: 'saved' });
      },
      (cause) => {
        saveFailed = true;
        if (!draining) fail('课堂语音记录未能保存。', cause);
      },
    );
    return task;
  }
  function cancelPlan() {
    planController?.abort();
    planController = undefined;
    if (pendingCallOn?.stage === 'planning') pendingCallOn = undefined;
  }
  function cut(active = currentOutput, rebuild = true) {
    if (!active || active.cut) return;
    active.cut = true;
    active.controller?.abort();
    active.resumeWake?.();
    active.sentenceWake?.();
    clearTimeout(active.timeout);
    active.queued = [];
    send(client, { type: 'cut', ...identity(active) });
    if (currentOutput === active) currentOutput = undefined;
    const worker = workers.get(active.studentId);
    if (worker?.output === active && rebuild && !draining && !active.sentenceMode) {
      // Qwen history truncation is not assumed. Rebuild only the interrupted child.
      const config = snapshot.students.find((s) => s.id === worker.id);
      openWorker(config);
    }
  }
  function revoke() {
    queuedCallOnStudentId = undefined;
    if (intervention) {
      clearTimeout(intervention.timer);
      intervention.controller?.abort();
      intervention = undefined;
    }
    cancelPlan();
    cut();
    for (const worker of workers.values()) {
      if (worker.request) {
        worker.request = undefined;
        if (!draining) openWorker(snapshot.students.find((s) => s.id === worker.id));
      }
    }
  }
  function workerFailed(worker, message) {
    if (workers.get(worker.id) !== worker || worker.failed || draining) return;
    worker.failed = true;
    worker.resolveReady?.();
    clearTimeout(worker.timeout);
    clearTimeout(worker.requestTimeout);
    closeProvider(worker.socket);
    if (worker.output) cut(worker.output, false);
    worker.request = undefined;
    status(worker, 'error');
    send(client, {
      type: 'notice',
      message: `${worker.name || '一名学生'}连接中断，其他学生继续听讲；可重试该学生。`,
    });
    if (message) {
      worker.error = message;
      // No transcripts, instructions, tickets, or provider response bodies.
      console.warn(
        JSON.stringify({
          event: 'classroom-student-failed',
          studentId: worker.id,
          reason: message,
        }),
      );
    }
    checkReady();
  }
  function configure(worker, config) {
    if (!worker.ready || worker.failed) return;
    worker.configQueue ??= [];
    if (worker.configQueue.length === 0 && worker.appliedInstructions === config.instructions) {
      if (config.seq !== undefined) status(worker, worker.phase, config.seq);
      if (config.request && worker.request === config.request) {
        config.request.configured = true;
        if (config.request.metrics) config.request.metrics.configuredAt = Date.now();
        generate(worker);
      }
      return;
    }
    // Coalesce non-urgent background sync updates, but pipeline urgent answer configs immediately
    // so call-on / response generation never waits behind an in-flight background session.update RTT.
    if (worker.configQueue.length > 0 && !config.request) {
      worker.nextConfig = config;
      return;
    }
    if (config.request && worker.nextConfig && !worker.nextConfig.request) {
      worker.nextConfig = undefined;
    }
    worker.configQueue.push(config);
    if (
      !send(worker.socket, {
        type: 'session.update',
        session: { instructions: config.instructions },
      })
    )
      workerFailed(worker, '配置发送失败');
  }
  function generate(worker) {
    const request = worker.request;
    if (
      !request ||
      !request.configured ||
      (!request.textInput && worker.committed !== request.inputId) ||
      (!request.textInput && (worker.committedSerial ?? 0) < (request.commitSerial ?? 0)) ||
      worker.generating ||
      worker.failed ||
      draining ||
      currentInput?.id !== request.inputId
    )
      return;
    if (request.textInput && !request.textCommitted) {
      if (!request.textSent) {
        request.textSent = true;
        if (!send(worker.socket, adapter.text(request.text)))
          workerFailed(worker, '文字输入发送失败');
      }
      return;
    }
    worker.generating = true;
    if (!send(worker.socket, adapter.generate())) workerFailed(worker, '生成发送失败');
  }
  function openWorker(config) {
    const old = workers.get(config.id);
    if (old) {
      old.failed = true;
      old.resolveReady?.();
      clearTimeout(old.timeout);
      clearTimeout(old.requestTimeout);
      closeProvider(old.socket);
    }
    const worker = {
      id: config.id,
      phase: 'connecting',
      ready: false,
      failed: false,
      committed: undefined,
      commits: [],
      audioBytes: 0,
      config,
    };
    worker.whenReady = new Promise((resolve) => {
      worker.resolveReady = resolve;
    });
    workers.set(worker.id, worker);
    status(worker, 'connecting');
    worker.timeout = setTimeout(() => workerFailed(worker, '连接超时'), 10000);
    try {
      worker.socket = connectProvider({ role: 'student', studentId: worker.id });
    } catch {
      workerFailed(worker, '连接失败');
      return;
    }
    worker.socket.once('open', () =>
      send(worker.socket, adapter.configure(config.instructions, voice, 'manual')),
    );
    worker.socket.on('error', () => workerFailed(worker, '上游连接错误'));
    worker.socket.once('close', () => workerFailed(worker, '上游连接关闭'));
    worker.socket.on('message', (data) => {
      if (ending || worker.failed || workers.get(worker.id) !== worker) return;
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (event.type === 'session.updated') {
        if (!worker.ready) {
          worker.ready = true;
          worker.appliedInstructions = config.instructions;
          worker.resolveReady();
          clearTimeout(worker.timeout);
          status(worker, 'listening', snapshot.seq);
          // A replacement child catches up only with the current teacher utterance.
          if (currentInput && !currentInput.overflow) {
            for (const frame of currentInput.frames) appendWorker(worker, frame);
            if (currentInput.stopped) commitWorker(worker, currentInput);
          }
          const latest = snapshot.students.find((student) => student.id === worker.id);
          if (latest?.instructions && latest.instructions !== config.instructions)
            configure(worker, { instructions: latest.instructions, seq: snapshot.seq });
          if (snapshot.participation === 'proactive' && currentInput?.pendingDraft && !draining)
            enqueueObservation(worker, currentInput, currentInput.pendingDraft.revision);
          checkReady();
        } else if (worker.configQueue?.length) {
          const config = worker.configQueue.shift();
          worker.appliedInstructions = config.instructions;
          if (config.seq !== undefined) status(worker, worker.phase, config.seq);
          if (config.request && worker.request === config.request) {
            config.request.configured = true;
            if (config.request.metrics) config.request.metrics.configuredAt = Date.now();
            generate(worker);
          }
          if (worker.configQueue.length === 0 && worker.nextConfig) {
            const next = worker.nextConfig;
            worker.nextConfig = undefined;
            configure(worker, next);
          }
        }
        return;
      }
      if (event.type === 'input_audio_buffer.committed') {
        const commit = worker.commits.shift();
        worker.committed = commit?.inputId;
        worker.committedSerial = commit?.serial ?? 0;
        generate(worker);
        return;
      }
      if (event.type === 'conversation.item.created' && worker.request?.textInput) {
        // This endpoint assigns its own item IDs, even when the client supplied one.
        // A revoked request replaces its worker, so only this pending text can match.
        if (
          worker.request.textSent &&
          event.item?.role === 'user' &&
          event.item.content?.some(
            (part) => part.type === 'input_text' && part.text === worker.request.text,
          )
        ) {
          worker.request.textCommitted = true;
          generate(worker);
        }
        return;
      }
      if (event.type === 'response.created') {
        if (!worker.generating || !worker.request || draining) {
          send(worker.socket, adapter.cancel());
          return;
        }
        const request = worker.request;
        worker.request = undefined;
        worker.generating = false;
        clearTimeout(worker.requestTimeout);
        const active = {
          ...request.output,
          providerId: event.response?.id,
          text: '',
          bytes: 0,
          queued: [],
          queuedBytes: 0,
          cut: false,
          done: false,
          authorized: false,
          checking: false,
          inputId: request.inputId,
          ...(request.metrics ? { metrics: request.metrics } : {}),
        };
        if (
          typeof active.providerId !== 'string' ||
          currentOutput ||
          currentInput?.id !== request.inputId
        ) {
          send(worker.socket, adapter.cancel());
          return;
        }
        if (outputs.size >= 16) return fail('等待播放确认的回答过多。');
        outputs.set(active.id, active);
        currentOutput = active;
        worker.output = active;
        active.timeout = setTimeout(
          () => {
            if (!active.cut && !active.recorded) {
              cut(active);
              send(client, { type: 'notice', message: '学生发言授权已到期，继续听讲。' });
            }
          },
          Math.max(1, active.expiresAt - Date.now()),
        );
        return;
      }
      const active = worker.output;
      if (
        [
          'response.audio.delta',
          'response.audio_transcript.delta',
          'response.audio_transcript.done',
        ].includes(event.type)
      ) {
        if (
          !active ||
          active.cut ||
          active.done ||
          event.response_id !== active.providerId ||
          draining
        )
          return;
        let packet;
        if (event.type === 'response.audio.delta') {
          if (typeof event.delta !== 'string') return;
          const bytes = Buffer.from(event.delta, 'base64').length;
          if (!bytes || bytes % 2) return;
          if (!active.bytes && active.metrics && !active.metrics.firstAudioAt)
            active.metrics.firstAudioAt = Date.now();
          active.bytes += bytes;
          packet = { type: 'audio', ...identity(active), data: event.delta };
        } else {
          active.text = (
            event.type.endsWith('.done')
              ? String(event.transcript ?? active.text)
              : active.text + String(event.delta ?? '')
          ).slice(0, 10000);
          packet = { type: 'student-caption', ...identity(active), text: active.text };
        }
        if (active.authorized && !active.held) {
          if (!send(client, packet)) fail('课堂音频播放拥堵。');
        } else {
          active.queued.push(packet);
          active.queuedBytes += JSON.stringify(packet).length;
          if (active.queuedBytes > MAX_BUFFER) return workerFailed(worker, '音频缓冲过多');
          if (!active.authorized && active.bytes && !active.checking)
            void authorizeOutput(active, worker);
        }
        return;
      }
      if (event.type === 'response.done' && active && event.response?.id === active.providerId) {
        active.done = true;
        if (event.response.status !== 'completed' || !active.bytes) {
          cut(active);
          return;
        }
        if (currentInput?.stopped) commitWorker(worker, currentInput);
        if (active.authorized && !active.cut && !active.held)
          send(client, { type: 'response-end', ...identity(active) });
      }
      if (
        event.type === 'error' &&
        !['response_cancel_not_active', 'response_not_active'].includes(event.error?.code)
      )
        workerFailed(
          worker,
          `模型错误（${String(event.error?.code ?? 'unknown')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 80)}）`,
        );
    });
  }
  async function authorizeOutput(active, worker) {
    if (displayPending) {
      cut(active);
      return;
    }
    active.checking = true;
    try {
      await api('room-check-output', { responseId: active.id, epoch: active.epoch });
      if (active.cut || active.held || draining || currentOutput !== active) {
        active.checking = false;
        return;
      }
      active.authorized = true;
      logTurnLatency(active);
      status(worker, 'speaking');
      send(client, { type: 'response', ...identity(active) });
      for (const packet of active.queued)
        if (!send(client, packet)) return fail('课堂音频播放拥堵。');
      active.queued = [];
      if (active.done) send(client, { type: 'response-end', ...identity(active) });
    } catch {
      cut(active);
    }
  }
  function appendWorker(worker, data) {
    if (!worker.ready || worker.failed) return;
    if (!send(worker.socket, adapter.append(data))) {
      workerFailed(worker, '音频发送拥堵');
      return;
    }
    worker.audioBytes += data.length;
  }
  function commitWorker(worker, input, segment = false) {
    if (
      !worker.ready ||
      worker.failed ||
      (!segment && worker.lastCommit === input.id) ||
      !worker.audioBytes ||
      (!segmentedInput &&
        (worker.generating ||
          (worker.output &&
            !worker.output.sentenceMode &&
            !worker.output.done &&
            !worker.output.cut)))
    )
      return;
    if (!segment) worker.lastCommit = input.id;
    worker.audioBytes = 0;
    worker.segmentSerial = (worker.segmentSerial ?? 0) + 1;
    worker.commits.push({ inputId: input.id, serial: worker.segmentSerial });
    if (!send(worker.socket, adapter.commit())) workerFailed(worker, '音频提交失败');
  }
  function checkReady() {
    if (!ready && listener?.configured && [...workers.values()].every((w) => w.ready || w.failed)) {
      ready = true;
      clearTimeout(setup);
      send(client, { type: 'ready', transportEpoch: snapshot.transportEpoch });
      roster();
    }
  }
  function mergeSnapshot(next) {
    if (!snapshot) {
      snapshot = next;
      return;
    }
    const prevById = new Map((snapshot.students ?? []).map((s) => [s.id, s]));
    snapshot = {
      ...next,
      students: (next.students ?? []).map((student) =>
        student.instructions !== undefined
          ? student
          : { ...student, instructions: prevById.get(student.id)?.instructions },
      ),
    };
  }
  async function synchronize(options = {}) {
    if (syncTask) return syncTask;
    const skipWorkerConfigure = options.skipWorkerConfigure === true;
    syncTask = (async () => {
      const next = await api('room-sync');
      if (draining) return;
      if (
        snapshot &&
        (next.floorEpoch < snapshot.floorEpoch || next.contentVersion < snapshot.contentVersion)
      )
        return;
      if (
        snapshot &&
        (next.floorEpoch !== snapshot.floorEpoch || next.contentVersion !== snapshot.contentVersion)
      ) {
        if (currentOutput && next.outputId !== currentOutput.id) cut();
        if (!skipWorkerConfigure && next.contentVersion !== snapshot.contentVersion) {
          for (const config of next.students) {
            const worker = workers.get(config.id);
            if (worker?.request && worker.request.output.id !== next.outputId) {
              worker.request = undefined;
              openWorker(config);
            } else if (
              worker?.ready &&
              !worker.request &&
              !worker.output &&
              config.instructions &&
              config.instructions !== worker.appliedInstructions
            )
              configure(worker, { instructions: config.instructions, seq: next.seq });
          }
        }
      }
      if (!skipWorkerConfigure) {
        for (const config of next.students) {
          const worker = workers.get(config.id);
          if (
            snapshot?.studentRevisions?.[config.id] !== next.studentRevisions?.[config.id] &&
            worker?.ready &&
            !worker.request &&
            !worker.output &&
            config.instructions &&
            config.instructions !== worker.appliedInstructions
          )
            configure(worker, { instructions: config.instructions, seq: next.seq });
        }
      }
      mergeSnapshot(next);
      send(client, { type: 'hands', students: next.hands ?? [] });
      publishQuestionHands(next);
    })().finally(() => {
      syncTask = undefined;
    });
    return syncTask;
  }
  const observations = new Map();
  let draftTimer, floorTimer;
  function flushDraft(input) {
    if (draftInFlight || draining || currentInput !== input) return;
    const body = input.pendingDraft;
    if (!body || input.flushedDraftRevision === body.revision) return;
    const revision = body.revision;
    input.flushedDraftRevision = revision;
    draftInFlight = true;
    void control('room-draft', body)
      .then((result) => {
        if (!result.accepted || draining || currentInput !== input) return;
        send(client, { type: 'hands', students: result.hands ?? [] });
        if (
          (currentOutput?.draftRevision !== undefined &&
            !currentOutput.overlap &&
            currentOutput.draftRevision !== revision) ||
          [...workers.values()].some(
            (w) =>
              w.request?.output.draftRevision !== undefined &&
              w.request.output.draftRevision !== revision,
          )
        )
          if (!intervention) revoke();
        for (const worker of workers.values()) {
          if (!worker.ready || worker.failed) continue;
          enqueueObservation(worker, input, revision);
        }
      })
      .catch(() => fail('课堂讲话快照未能同步。'))
      .finally(() => {
        draftInFlight = false;
        if (
          !draining &&
          currentInput === input &&
          input.pendingDraft &&
          input.pendingDraft.revision > revision &&
          !draftTimer
        ) {
          flushDraft(input);
        }
      });
  }
  function publishPreview(input, force = false) {
    if (snapshot?.participation !== 'proactive' || draining || currentInput !== input) return;
    const signature = JSON.stringify([input.confirmed ?? '', input.tentative ?? '', input.stopped]);
    if (!force && input.previewSignature === signature) return;
    input.previewSignature = signature;
    clearTimeout(floorTimer);
    if (
      (currentOutput?.draftRevision !== undefined && !currentOutput.overlap) ||
      [...workers.values()].some((w) => w.request?.output.draftRevision !== undefined)
    )
      if (!intervention) revoke();
    input.revision = (input.revision ?? 0) + 1;
    input.pendingDraft = {
      inputId: input.id,
      revision: input.revision,
      confirmed: input.confirmed ?? '',
      tentative: input.tentative ?? '',
      stopped: input.stopped,
      final: input.final,
    };
    if (input.stopped && draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    if (draftTimer) return;
    // Throttle rather than debounce: continuous speech must not starve observation.
    // Coalesce partial ASR without repeatedly aborting a model that is still reasoning.
    draftTimer = setTimeout(
      () => {
        draftTimer = undefined;
        flushDraft(input);
      },
      input.stopped ? 0 : 250,
    );
  }
  function enqueueObservation(worker, input, revision) {
    let job = observations.get(worker.id);
    if (!job) {
      job = { running: false };
      observations.set(worker.id, job);
    }
    job.latest = { input, revision };
    void drainObservation(worker.id, job);
  }
  function shouldReportUnderstandingUnavailable(input, failureReason) {
    if (failureReason === 'llm_config') return true;
    const activeIds = [...workers.values()]
      .filter((worker) => worker.ready && !worker.failed)
      .map((worker) => worker.id);
    if (activeIds.length <= 1) return true;
    return activeIds.every((id) => input.observationStatus?.get(id) === 'failed');
  }
  async function drainObservation(studentId, job) {
    if (job.running) return;
    job.running = true;
    try {
      while (job.latest && !draining) {
        const next = job.latest;
        job.latest = undefined;
        if (next.input !== currentInput) continue;
        const controller = new AbortController();
        job.controller = controller;
        const deadline = setTimeout(() => controller.abort(), 12000);
        try {
          const result = await api(
            'room-observe',
            { studentId, inputId: next.input.id, revision: next.revision },
            controller.signal,
          );
          if (!draining) publishQuestionHands(result);
          next.input.observationStatus ??= new Map();
          // A slow/failed model must remain visible even if ASR has advanced,
          // without flipping the whole class unavailable on a single student's hiccup.
          if (!draining && currentInput === next.input && result.failed) {
            next.input.observationStatus.set(studentId, 'failed');
            console.warn(
              JSON.stringify({
                event: 'classroom-observe-failed',
                studentId,
                revision: next.revision,
                reason: String(result.failureReason ?? 'unknown')
                  .replace(/[^a-zA-Z0-9_-]/g, '')
                  .slice(0, 60),
              }),
            );
            if (shouldReportUnderstandingUnavailable(next.input, result.failureReason)) {
              send(client, { type: 'understanding', state: 'unavailable' });
              if (!next.input.understandingFailureNoticed) {
                next.input.understandingFailureNoticed = true;
                send(client, {
                  type: 'notice',
                  message: '学生主动提问判断失败，请检查后台对话模型配置；点名仍可使用。',
                });
              }
            }
          } else if (!draining && currentInput === next.input && result.accepted) {
            next.input.observationStatus.set(studentId, 'ok');
            send(client, { type: 'understanding', state: 'ready' });
          }
          if (draining || currentInput !== next.input || next.revision !== next.input.revision)
            continue;
          send(client, { type: 'hands', students: result.hands ?? [] });
          if (result.accepted && currentOutput?.overlap && result.outputId !== currentOutput.id)
            revoke();
          if (result.accepted && (next.input.stopped || segmentedInput)) {
            clearTimeout(floorTimer);
            floorTimer = setTimeout(
              () => {
                floorTimer = undefined;
                if (
                  !draining &&
                  currentInput === next.input &&
                  (next.input.stopped || segmentedInput)
                )
                  void plan(next.input, true);
              },
              next.input.stopped ? floorDelayMs(next.input) : 150,
            );
          }
        } catch (error) {
          if (!draining && currentInput === next.input) {
            next.input.observationStatus ??= new Map();
            next.input.observationStatus.set(studentId, 'failed');
            console.warn(
              JSON.stringify({
                event: 'classroom-observe-transport-failed',
                studentId,
                revision: next.revision,
                reason: String(error?.code ?? error?.name ?? 'unknown')
                  .replace(/[^a-zA-Z0-9_-]/g, '')
                  .slice(0, 60),
              }),
            );
            if (shouldReportUnderstandingUnavailable(next.input)) {
              send(client, { type: 'understanding', state: 'unavailable' });
              if (!next.input.understandingFailureNoticed) {
                next.input.understandingFailureNoticed = true;
                send(client, {
                  type: 'notice',
                  message: '本次实时理解超时或失败，学生继续收听。',
                });
              }
            }
          }
        } finally {
          clearTimeout(deadline);
        }
      }
    } finally {
      job.running = false;
    }
  }
  function startNativeOmni(worker, proposal, input, metrics) {
    if (proposal.output.overlap)
      for (const child of workers.values()) commitWorker(child, input, true);
    const request = {
      output: proposal.output,
      inputId: input.id,
      textInput: input.textInput === true,
      ...(input.textInput ? { text: input.confirmed } : {}),
      configured: false,
      commitSerial: worker.segmentSerial ?? 0,
      ...(metrics ? { metrics } : {}),
    };
    worker.request = request;
    snapshot.calledStudentId = null;
    snapshot.floorEpoch = proposal.output.epoch;
    snapshot.outputId = proposal.output.id;
    configure(worker, { instructions: proposal.instructions, request });
    worker.requestTimeout = setTimeout(() => {
      if (worker.request === request && !draining) workerFailed(worker, '生成未开始');
    }, 20000);
  }
  function launchProposal(proposal, input, metrics) {
    const worker = workers.get(proposal.output.studentId);
    if (!worker?.ready || worker.failed) {
      void api('room-finish-output', {
        responseId: proposal.output.id,
        epoch: proposal.output.epoch,
      }).catch(() => {});
      send(client, {
        type: 'notice',
        message: '该学生语音连接尚未就绪，请稍后重试。',
      });
      send(client, { type: 'ready' });
      return false;
    }
    // room-plan / room-select already recorded phase='thinking' on the server; update UI immediately
    // without firing a competing room-status PG write lock right before generation starts.
    worker.phase = 'thinking';
    roster();
    if (streamResponse && supportsSentences) {
      const active = {
        ...proposal.output,
        text: '',
        bytes: 0,
        queued: [],
        queuedBytes: 0,
        cut: false,
        done: false,
        authorized: false,
        checking: false,
        inputId: input.id,
        sentenceMode: true,
        sentences: new Map(),
        heardMs: 0,
        controller: new AbortController(),
        ...(metrics ? { metrics } : {}),
      };
      if (currentOutput || outputs.size >= 16) throw new Error('旧回答尚未结束。');
      active.expiresAt = Date.now() + 120000;
      currentOutput = active;
      outputs.set(active.id, active);
      worker.output = active;
      active.timeout = setTimeout(() => cut(active), 120000);
      snapshot.calledStudentId = null;
      snapshot.floorEpoch = active.epoch;
      snapshot.outputId = active.id;
      void speakSentences(active, worker, proposal, input);
      return true;
    }
    startNativeOmni(worker, proposal, input, metrics);
    return true;
  }
  async function plan(input, streaming = false) {
    if (displayPending) return;
    const planKey = streaming ? `${input.id}:${input.revision}` : input;
    // Selecting a student and saving ASR can both wake this same input.
    // Keep the in-flight plan instead of aborting it after it acquired a lease.
    if (plannedInput === planKey && planController && !planController.signal.aborted) return;
    cancelPlan();
    plannedInput = planKey;
    const controller = new AbortController();
    planController = controller;
    const startedAt = input.stoppedAt || Date.now();
    const trigger = input.textInput ? 'text' : streaming ? 'proactive' : 'call_on';
    try {
      await writes;
      await controls;
      const targetStudentId =
        snapshot.calledStudentId ??
        (snapshot.participation === 'reactive' ? snapshot.selectedStudentId : undefined);
      const selected = targetStudentId ? workers.get(targetStudentId) : undefined;
      if (selected && !selected.ready && !selected.failed) await selected.whenReady;
      if (controller.signal.aborted || draining || displayPending || currentInput !== input) return;
      if (selected && selected.failed) {
        send(client, {
          type: 'notice',
          message: '这位学生语音连接刚中断，请稍后重试或点击重试该学生。',
        });
        send(client, { type: 'ready' });
        return;
      }
      await (selected
        ? selected.statusWrite
        : Promise.all([...workers.values()].map((w) => w.statusWrite)));
      if (controller.signal.aborted || draining || displayPending || currentInput !== input) return;
      const proposal = await api(
        'room-plan',
        { inputId: input.id, responseId: randomUUID(), ...(streaming ? { streaming: true } : {}) },
        controller.signal,
      );
      if (controller.signal.aborted || draining || currentInput !== input) return;
      if (streaming && proposal.output && proposal.output.draftRevision !== input.revision) return;
      if (!proposal.output) {
        if (streaming && plannedInput === planKey) plannedInput = undefined;
        send(client, { type: 'ready' });
        return;
      }
      launchProposal(proposal, input, {
        trigger,
        startedAt,
        plannedAt: Date.now(),
      });
    } catch (error) {
      if (!controller.signal.aborted && !draining) {
        console.warn(
          JSON.stringify({
            event: 'classroom-plan-failed',
            reason: error?.code ?? error?.name ?? 'unknown',
          }),
        );
        send(client, { type: 'notice', message: '本次参与判断未完成，学生继续听讲。' });
        send(client, { type: 'ready' });
      }
    } finally {
      if (planController === controller && pendingCallOn?.stage === 'planning') {
        pendingCallOn = undefined;
      }
    }
  }
  async function speakSentences(active, worker, proposal, input) {
    try {
      for await (const packet of streamResponse(
        { ticket, responseId: active.id, epoch: active.epoch },
        active.controller.signal,
      )) {
        if (active.cut || draining || (displayPending && active.id !== retainedDisplayOutput))
          return;
        while (active.held && !active.cut && !draining)
          await new Promise((resolve) => {
            active.resumeWake = resolve;
          });
        if (active.cut || draining) return;
        if (packet.type === 'fallback' && packet.target === 'omni') {
          if (
            active.sentences.size > 0 ||
            active.authorized ||
            !worker.ready ||
            worker.failed ||
            currentInput !== input
          )
            throw new Error('无法切换至原生语音模型。');
          clearTimeout(active.timeout);
          active.timeout = undefined;
          if (currentOutput === active) currentOutput = undefined;
          outputs.delete(active.id);
          if (worker.output === active) worker.output = undefined;
          startNativeOmni(worker, proposal, input);
          return;
        }
        if (packet.type === 'error') throw new Error(packet.message || '学生逐句语音生成失败。');
        if (packet.type === 'done') {
          active.done = true;
          break;
        }
        if (
          packet.type !== 'sentence' ||
          packet.index !== active.sentences.size ||
          typeof packet.displayText !== 'string' ||
          typeof packet.spokenText !== 'string' ||
          typeof packet.pcm !== 'string'
        )
          throw new Error('逐句语音顺序无效。');
        const pcm = Buffer.from(packet.pcm, 'base64');
        if (!pcm.length || pcm.length % 2 || pcm.length > 1440000)
          throw new Error('逐句音频格式无效。');
        while (!active.authorized && !active.cut && !draining) {
          while (active.held && !active.cut && !draining)
            await new Promise((resolve) => {
              active.resumeWake = resolve;
            });
          if (!active.cut && !draining) await authorizeOutput(active, worker);
        }
        while (
          (active.bytes + pcm.length) / 48 - active.heardMs > 28000 &&
          !active.cut &&
          !draining
        )
          await new Promise((resolve) => {
            active.sentenceWake = resolve;
          });
        if (active.cut || draining) return;
        // A single logical response owns all sentence buffers. Starting another
        // response for each sentence would cancel the preceding sentence.
        active.text += packet.displayText;
        active.bytes += pcm.length;
        active.sentences.set(packet.index, {
          text: packet.displayText,
          endMs: Math.round(active.bytes / 48),
          durationMs: Math.round(pcm.length / 48),
          recorded: false,
        });
        send(client, { type: 'student-caption', ...identity(active), text: active.text });
        for (let offset = 0; offset < pcm.length; offset += 6400) {
          if (active.cut || draining) return;
          await new Promise((resolve, reject) => {
            if (client.readyState !== WebSocket.OPEN) return reject(new Error('课堂连接已关闭。'));
            client.send(
              JSON.stringify({
                type: 'audio',
                ...identity(active),
                data: pcm.subarray(offset, offset + 6400).toString('base64'),
              }),
              (error) => (error ? reject(error) : resolve()),
            );
          });
        }
        send(client, {
          type: 'sentence-end',
          ...identity(active),
          index: packet.index,
          // Pronunciation projection contains only the student's public sentence.
          spokenText: packet.spokenText,
        });
      }
      if (!active.done && !active.cut) throw new Error('逐句语音流未完成。');
      if (!active.cut && !draining) send(client, { type: 'response-end', ...identity(active) });
    } catch (cause) {
      if (!active.cut && !draining) {
        cut(active, false);
        send(client, {
          type: 'notice',
          message: cause.message || '本次学生语音未完成，麦克风继续收听。',
        });
        if (!active.authorized) {
          outputs.delete(active.id);
          worker.output = undefined;
          status(worker, 'listening');
          void api('room-finish-output', { responseId: active.id, epoch: active.epoch }).catch(
            () => {},
          );
          send(client, { type: 'ready' });
        }
      }
    }
  }

  function sentencePlayed(message) {
    const active = outputs.get(message.id);
    const sentence = active?.sentences?.get(message.index);
    if (
      !supportsSentences ||
      !sentence ||
      sentence.recorded ||
      message.studentId !== active.studentId ||
      message.epoch !== active.epoch
    )
      return;
    if (message.index > 0 && !active.sentences.get(message.index - 1)?.recorded) return;
    sentence.recorded = true;
    active.heardMs = sentence.endMs;
    active.sentenceWake?.();
    active.sentenceWake = undefined;
    void record({
      kind: 'student',
      eventId: `${active.id}_s${message.index}`,
      responseId: active.id,
      sentenceIndex: message.index,
      studentId: active.studentId,
      text: sentence.text,
      playedMs: sentence.durationMs,
      endedAt: iso(),
    }).catch(() => {});
  }
  function startIntervention(input, active) {
    if (intervention) {
      clearTimeout(intervention.timer);
      intervention.controller?.abort();
    }
    const d = { id: randomUUID(), input, active, revision: 0, running: false };
    intervention = d;
    active.held = true;
    send(client, { type: 'hold', ...identity(active), decisionId: d.id });
    d.timer = setTimeout(() => {
      if (intervention !== d || draining) return;
      revoke();
      void control('room-input', { inputId: input.id }).catch(() => fail('教师介入状态未保存。'));
    }, interventionTimeoutMs);
    d.registration = control('room-speech', {
      inputId: input.id,
      decisionId: d.id,
      responseId: active.id,
      epoch: active.epoch,
    }).then((result) => {
      if (intervention !== d || draining) return;
      if (!result.held) {
        revoke();
        return control('room-input', { inputId: input.id });
      }
    });
    void d.registration.catch(() => {
      if (intervention === d) revoke();
    });
  }
  function judgeIntervention(input, text, final) {
    const d = intervention;
    if (!d || d.input !== input || draining || d.active.cut) return;
    d.latest = { text: text.slice(0, 1000), final };
    if (d.running) return;
    d.running = true;
    void (async () => {
      try {
        await d.registration;
        while (intervention === d && d.latest && !draining) {
          const value = d.latest;
          d.latest = undefined;
          const revision = ++d.revision;
          d.controller = new AbortController();
          const result = await api(
            'room-judge',
            { decisionId: d.id, revision, ...value },
            d.controller.signal,
          );
          if (intervention !== d || draining || d.latest) continue;
          if (!result.accepted || result.status === 'pending') continue;
          if (result.status !== 'acknowledgement') {
            if (result.fallback)
              send(client, {
                type: 'notice',
                message: '介入语义判断暂不可用，已优先让老师发言。请检查后台对话模型配置。',
              });
            revoke();
            return;
          }
          await api('room-check-output', { responseId: d.active.id, epoch: d.active.epoch });
          if (intervention !== d || draining || d.active.cut || d.latest) continue;
          clearTimeout(d.timer);
          d.active.held = false;
          d.active.resumeWake?.();
          d.active.resumeWake = undefined;
          send(client, { type: 'resume', ...identity(d.active), decisionId: d.id });
          for (const packet of d.active.queued)
            if (!send(client, packet)) return fail('恢复播放时网络拥堵。');
          d.active.queued = [];
          d.active.queuedBytes = 0;
          if (d.active.done) send(client, { type: 'response-end', ...identity(d.active) });
        }
      } catch {
        if (intervention === d && !draining) {
          revoke();
          void control('room-input', { inputId: input.id }).catch(() => {});
        }
      } finally {
        d.running = false;
      }
    })();
  }
  function listenerMessage(data) {
    if (ending) return;
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (event.type === 'session.updated') {
      listener.configured = true;
      checkReady();
      return;
    }
    if (event.type === 'response.created') {
      send(listener, adapter.cancel());
      return;
    }
    if (event.type === 'input_audio_buffer.speech_started' && !draining) {
      if (inputs.has(event.item_id)) return;
      const held =
        supportsHold && currentOutput?.authorized && !currentOutput.cut ? currentOutput : undefined;
      if (!held) revoke();
      clearTimeout(draftTimer);
      draftTimer = undefined;
      clearTimeout(floorTimer);
      for (const job of observations.values()) {
        job.latest = undefined;
        job.controller?.abort();
      }
      send(client, { type: 'hands', students: [] });
      if (currentInput) currentInput.frames = [];
      const input = {
        id: randomUUID(),
        nativeId: event.item_id,
        startedAt: iso(),
        final: false,
        stopped: false,
        frames: preRoll.slice(),
        bytes: preRollBytes,
      };
      currentInput = input;
      inputs.set(event.item_id, input);
      if (inputs.size > 32) {
        const [key, old] = inputs.entries().next().value;
        if (!old.final) return fail('教师转写积压。');
        inputs.delete(key);
      }
      if (held) startIntervention(input, held);
      else
        void control('room-input', { inputId: input.id }).catch(() =>
          fail('课堂输入状态无法保存。'),
        );
      send(client, { type: 'listening' });
      return;
    }
    if (event.type === 'input_audio_buffer.speech_stopped' && !draining) {
      const input = inputs.get(event.item_id);
      if (input && !input.stopped) {
        input.stopped = true;
        input.stoppedAt = Date.now();
        publishPreview(input);
        input.endedAt = iso();
        for (const worker of workers.values()) commitWorker(worker, input);
        if (currentInput === input) send(client, { type: 'thinking' });
      }
      return;
    }
    if (event.type === 'conversation.item.input_audio_transcription.delta' && !draining) {
      if (event.item_id === currentInput?.nativeId) {
        currentInput.confirmed = String(event.text ?? '').slice(0, 10000);
        currentInput.tentative = String(event.stash ?? '').slice(
          0,
          10000 - currentInput.confirmed.length,
        );
        publishPreview(currentInput);
        if (currentInput.confirmed.trim())
          judgeIntervention(currentInput, currentInput.confirmed, false);
        send(client, {
          type: 'teacher-caption',
          text: currentInput.confirmed + currentInput.tentative,
        });
      }
    }
    if (
      [
        'conversation.item.input_audio_transcription.completed',
        'conversation.item.input_audio_transcription.failed',
      ].includes(event.type)
    ) {
      const input = inputs.get(event.item_id);
      if (!input || input.final) return;
      input.final = true;
      if (event.type.endsWith('.failed')) {
        saveFailed = true;
        if (!draining)
          send(client, {
            type: 'notice',
            message: '这句话未能完成识别，请再说一遍；麦克风仍在收听，未识别内容尚未保存。',
          });
        if (currentInput === input && !draining && !currentOutput)
          send(client, { type: input.stopped ? 'ready' : 'listening' });
      }
      const text =
        typeof event.transcript === 'string' ? event.transcript.trim().slice(0, 10000) : '';
      if (text)
        void record({
          kind: 'teacher',
          eventId: input.id,
          text,
          startedAt: input.startedAt,
          endedAt: input.endedAt ?? iso(),
        })
          .then(async (saved) => {
            if (draining || currentInput !== input) return;
            await synchronize({ skipWorkerConfigure: true });
            if (!draining && currentInput === input) {
              if (snapshot.participation === 'proactive' && !snapshot.calledStudentId) {
                const draftStillValid =
                  saved?.draftMatched === true &&
                  input.stopped &&
                  input.flushedDraftRevision !== undefined &&
                  input.flushedDraftRevision === input.revision;
                input.confirmed = text;
                input.tentative = '';
                if (!draftStillValid) {
                  publishPreview(input, true);
                } else if (!floorTimer && !currentOutput && (snapshot.hands?.length ?? 0) > 0) {
                  floorTimer = setTimeout(() => {
                    floorTimer = undefined;
                    if (!draining && currentInput === input && input.stopped)
                      void plan(input, true);
                  }, floorDelayMs(input));
                }
              } else void plan(input);
            }
          })
          .catch(() => {});
      for (const receipt of input.playbackReceipts ?? []) void record(receipt).catch(() => {});
      input.playbackReceipts = [];
      if (currentInput === input && !draining) judgeIntervention(input, text, true);
      if (currentInput === input && !draining) send(client, { type: 'teacher-final', text });
      wakeDrain?.();
    }
    if (
      event.type === 'error' &&
      !['response_cancel_not_active', 'response_not_active'].includes(event.error?.code)
    )
      fail('教师语音转写通道不可用。');
  }
  function playback(message) {
    const active = outputs.get(message.id);
    if (
      !active ||
      active.recorded ||
      !Number.isInteger(message.playedMs) ||
      message.playedMs < 0 ||
      message.studentId !== active.studentId ||
      message.epoch !== active.epoch
    )
      return;
    const playedMs = Math.min(message.playedMs, Math.round(active.bytes / 48));
    const completeSentences =
      active.sentenceMode &&
      supportsSentences &&
      message.interrupted === false &&
      active.done &&
      !active.cut &&
      playedMs > 0 &&
      playedMs >= Math.floor(active.bytes / 48) &&
      [...active.sentences.values()].every((sentence) => sentence.recorded);
    let event;
    if (message.interrupted === true && playedMs > (active.heardMs ?? 0))
      event = {
        kind: 'interrupted',
        studentId: active.studentId,
        playedMs: playedMs - (active.heardMs ?? 0),
      };
    else if (
      message.interrupted === false &&
      active.done &&
      !active.cut &&
      active.text.trim() &&
      playedMs >= Math.floor(active.bytes / 48) &&
      playedMs > 0
    )
      event =
        active.sentenceMode && supportsSentences
          ? undefined
          : { kind: 'student', studentId: active.studentId, text: active.text, playedMs };
    if (!event && !active.cut && !active.done && message.interrupted !== true) return;
    // A browser stop receipt can arrive before its call-on/interrupt command.
    // Reset the old provider while its response is still attached to the worker.
    if ((message.interrupted === true || (!event && !completeSentences)) && !active.cut)
      cut(active);
    active.recorded = true;
    if (intervention?.active === active) {
      clearTimeout(intervention.timer);
      intervention.controller?.abort();
      intervention = undefined;
    }
    clearTimeout(active.timeout);
    outputs.delete(active.id);
    if (currentOutput === active) currentOutput = undefined;
    const worker = workers.get(active.studentId);
    if (worker?.output === active) {
      worker.output = undefined;
      if (!worker.failed) status(worker, 'listening');
    }
    if (event) {
      const receipt = { ...event, eventId: active.id, endedAt: iso() };
      const input = [...inputs.values()].find((input) => input.id === active.inputId);
      if (input && !input.final) {
        input.playbackReceipts ??= [];
        input.playbackReceipts.push(receipt);
      } else
        void record(receipt)
          .then(() => {
            if (!draining) return synchronize();
          })
          .catch(() => {});
    }
    if (active.sentenceMode)
      void writes
        .then(() => api('room-finish-output', { responseId: active.id, epoch: active.epoch }))
        .catch(() => {});
    wakePlayback?.();
  }
  async function authorize(message) {
    if (message.type !== 'start' || typeof message.ticket !== 'string')
      return fail('课堂连接凭证无效。');
    ticket = message.ticket;
    try {
      supportsHold = message.recoverablePlayback === true;
      supportsSentences = message.sentencePlayback === true;
      snapshot = await api('room-claim', {
        origin,
        capabilities: { recoverablePlayback: supportsHold, segmentedInput },
      });
      claimed = true;
      publishQuestionHands(snapshot);
      if (supportsHold || snapshot.participation === 'proactive') {
        send(client, { type: 'understanding', state: 'checking' });
        void api('room-warm')
          .then((result) => {
            if (!draining)
              send(client, {
                type: 'understanding',
                state: result.ready ? 'ready' : 'unavailable',
              });
            if (!result.ready && !draining)
              send(client, {
                type: 'notice',
                message: '后台语义判断服务暂不可用，老师仍可随时收回发言。',
              });
          })
          .catch(() => {
            if (!draining) {
              send(client, { type: 'understanding', state: 'unavailable' });
              send(client, {
                type: 'notice',
                message: '学生主动提问判断服务连接失败，请检查后台模型配置。',
              });
            }
          });
      }
      if (draining) return;
      releaseBudget = budget.reserve(snapshot.students.length + 1);
      for (const config of snapshot.students) openWorker(config);
      listener = connectProvider({ role: 'teacher-asr' });
      listener.on('message', listenerMessage);
      listener.once('open', () =>
        send(listener, adapter.configure('只收听并转写真人教师语音，不需要回答。', voice)),
      );
      listener.on('error', () => {
        if (!draining) fail('教师转写通道连接失败。');
      });
      listener.once('close', () => {
        if (!draining) fail('教师转写通道已断开。');
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : '课堂连接失败。');
    }
  }
  function finish() {
    if (finishPromise) return finishPromise;
    draining = true;
    if (intervention) {
      clearTimeout(intervention.timer);
      intervention.controller?.abort();
      intervention = undefined;
    }
    clearTimeout(draftTimer);
    clearTimeout(floorTimer);
    for (const job of observations.values()) job.controller?.abort();
    cancelPlan();
    clearTimeout(setup);
    clearInterval(heartbeat);
    for (const active of outputs.values()) cut(active, false);
    if (claimed)
      void control('room-yield').catch(() => {
        saveFailed = true;
      });
    finishPromise = Promise.resolve(authorization)
      .catch(() => {})
      .then(async () => {
        if ([...inputs.values()].some((i) => !i.final))
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              saveFailed = true;
              resolve();
            }, transcriptionDrainMs);
            wakeDrain = () => {
              if ([...inputs.values()].every((i) => i.final)) {
                clearTimeout(timer);
                resolve();
              }
            };
            wakeDrain();
          });
        const pendingPlayback = () =>
          [...outputs.values()].some((output) => output.authorized && !output.recorded);
        if (pendingPlayback())
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              saveFailed = true;
              resolve();
            }, 1000);
            wakePlayback = () => {
              if (!pendingPlayback()) {
                clearTimeout(timer);
                resolve();
              }
            };
            wakePlayback();
          });
        const textResults = await Promise.allSettled(
          [...textOperations.values()].map((operation) => operation.task),
        );
        if (textResults.some((result) => result.status === 'rejected')) saveFailed = true;
        ending = true;
        closeProvider(listener);
        for (const worker of workers.values()) {
          worker.resolveReady?.();
          clearTimeout(worker.timeout);
          clearTimeout(worker.requestTimeout);
          closeProvider(worker.socket);
        }
        for (const output of outputs.values()) clearTimeout(output.timeout);
        await writes;
        await controls;
        await playbackWrites;
        await Promise.allSettled([...workers.values()].map((worker) => worker.statusWrite));
        if (claimed)
          await api('room-close').catch(() => {
            saveFailed = true;
          });
        releaseBudget?.();
        send(client, { type: 'closed', saved: !saveFailed });
        client.close(1000);
      });
    return finishPromise;
  }
  function fail(message, cause) {
    if (draining) return;
    // Record only transport metadata, never speech, tickets or provider bodies.
    const safe = (value) =>
      String(value ?? '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 80);
    console.warn(
      JSON.stringify({
        event: 'classroom-call-failed',
        reason: message,
        action: safe(cause?.action),
        code: safe(cause?.code ?? cause?.name),
        ...(Number.isInteger(cause?.status) ? { status: cause.status } : {}),
      }),
    );
    send(client, { type: 'error', message });
    void finish();
  }
  function teacherText(message) {
    if (
      typeof message.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(message.id) ||
      typeof message.text !== 'string' ||
      !message.text.trim() ||
      message.text.length > 10000 ||
      !['explain', 'question', 'check'].includes(message.intent) ||
      (message.intentSource !== undefined && !['teacher', 'default'].includes(message.intentSource))
    )
      return;
    const previous = textOperations.get(message.id);
    if (previous) {
      if (
        previous.text === message.text &&
        previous.intent === message.intent &&
        previous.intentSource === (message.intentSource ?? 'teacher')
      )
        void previous.task
          .then(() => send(client, { type: 'teacher-text-saved', id: message.id }))
          .catch(() => {});
      return;
    }
    const input = {
      id: message.id,
      nativeId: message.id,
      startedAt: iso(),
      endedAt: iso(),
      stoppedAt: Date.now(),
      stopped: true,
      final: true,
      textInput: true,
      frames: [],
      bytes: 0,
      confirmed: message.text.trim(),
      tentative: '',
    };
    revoke();
    if (currentInput) currentInput.frames = [];
    currentInput = input;
    inputs.set(input.id, input);
    if (inputs.size > 32) {
      const [key, old] = inputs.entries().next().value;
      if (!old.final) return fail('教师转写积压。');
      inputs.delete(key);
    }
    const task = (async () => {
      await control('room-input', { inputId: input.id });
      await record({
        kind: 'teacher',
        eventId: input.id,
        text: input.confirmed,
        input: 'text',
        intent: message.intent,
        intentSource: message.intentSource ?? 'teacher',
        startedAt: input.startedAt,
        endedAt: input.endedAt,
      });
      send(client, { type: 'teacher-text-saved', id: message.id });
      if (draining || currentInput !== input) return;
      await synchronize();
      if (draining || currentInput !== input) return;
      send(client, { type: 'teacher-caption', text: input.confirmed });
      if (snapshot.participation === 'proactive' && !snapshot.calledStudentId)
        publishPreview(input, true);
      else void plan(input);
    })();
    textOperations.set(message.id, {
      text: message.text,
      intent: message.intent,
      intentSource: message.intentSource ?? 'teacher',
      task,
    });
    // Keep the same bounded deduplication window as voice inputs.
    if (textOperations.size > 32) textOperations.delete(textOperations.keys().next().value);
    void task.catch((cause) => fail('补充文字未能保存。', cause));
  }
  client.on('message', (data, binary) => {
    if (ending) return;
    if (binary) {
      if (!ready || draining || !data.length || data.length % 2 || data.length > 3200) return;
      const frame = Buffer.from(data);
      preRoll.push(frame);
      preRollBytes += frame.length;
      while (preRollBytes > 16000) preRollBytes -= preRoll.shift().length;
      if (currentInput && !currentInput.stopped && !currentInput.overflow) {
        currentInput.frames.push(frame);
        currentInput.bytes += frame.length;
        if (currentInput.bytes > 960000) {
          currentInput.overflow = true;
          currentInput.frames = [];
        }
      }
      if (!send(listener, adapter.append(data))) return fail('教师音频上传拥堵。');
      for (const worker of workers.values()) appendWorker(worker, data);
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (!authorization) {
      authorization = authorize(message);
      return;
    }
    if (message.type === 'playback-state') {
      const output = outputs.get(message.id);
      if (
        output &&
        message.studentId === output.studentId &&
        message.epoch === output.epoch &&
        Number.isInteger(message.sequence) &&
        message.sequence > 0 &&
        ['preparing', 'playing', 'holding', 'idle'].includes(message.phase)
      )
        void playbackControl('room-playback', {
          responseId: message.id,
          studentId: message.studentId,
          epoch: message.epoch,
          sequence: message.sequence,
          phase: message.phase,
        }).catch(() => {
          saveFailed = true;
        });
      return;
    }
    if (message.type === 'played') {
      playback(message);
      return;
    }
    if (message.type === 'sentence-played') {
      sentencePlayed(message);
      return;
    }
    if (draining) return;
    if (
      message.type === 'display-pending' &&
      Number.isSafeInteger(message.seq) &&
      message.seq >= displaySequence
    ) {
      displaySequence = message.seq;
      displayPending = true;
      retainedDisplayOutput =
        message.keepSpeaking && currentOutput?.authorized ? currentOutput.id : undefined;
      if (!retainedDisplayOutput) revoke();
      return;
    }
    if (message.type === 'display-ready' && message.seq === displaySequence) {
      const seq = displaySequence;
      void synchronize()
        .then(() => {
          if (seq === displaySequence) {
            displayPending = false;
            retainedDisplayOutput = undefined;
            send(client, { type: 'display-synced', seq });
          }
        })
        .catch(() => send(client, { type: 'notice', message: '放映内容尚未同步，学生继续听讲。' }));
      return;
    }
    if (message.type === 'teacher-text') {
      if (ready) teacherText(message);
      return;
    }
    if (message.type === 'hangup') {
      void finish();
      return;
    }
    if (message.type === 'interrupt') {
      revoke();
      void control('room-yield').catch(() => fail('收回发言未保存。'));
      return;
    }
    if (message.type === 'context') {
      void synchronize().catch(() => fail('课堂内容未能同步。'));
      return;
    }
    if (message.type === 'call-on' && workers.has(message.studentId)) {
      if (displayPending) {
        send(client, { type: 'notice', message: '展示内容正在同步，请稍后点名。' });
        return;
      }
      const selected = workers.get(message.studentId);
      const alreadyTargeted =
        queuedCallOnStudentId === message.studentId ||
        (!queuedCallOnStudentId && pendingCallOn?.studentId === message.studentId) ||
        (snapshot.selectedStudentId === message.studentId &&
          (selected.request ||
            (selected.output && !selected.output.cut && !selected.output.recorded)));
      if (alreadyTargeted) {
        send(client, { type: 'selected', studentId: message.studentId });
        send(client, { type: 'notice', message: '这位学生正在回答，请稍候；无需重复点名。' });
        return;
      }
      if (pendingCallOn?.stage === 'selecting') {
        revoke();
        queuedCallOnStudentId = message.studentId;
        return;
      }
      const runCallOn = (studentId) => {
        const target = workers.get(studentId);
        if (!target || draining) return;
        const callStartedAt = Date.now();
        revoke();
        if (target.failed)
          openWorker(snapshot.students.find((student) => student.id === studentId));
        pendingCallOn = { studentId, stage: 'selecting' };
        const canInlinePlan =
          Boolean(currentInput?.final && currentInput.stopped) && target.ready && !target.failed;
        const inlineInput = canInlinePlan ? currentInput : undefined;
        void control('room-select', {
          studentId,
          commandId: randomUUID(),
          compact: true,
          ...(inlineInput ? { planInputId: inlineInput.id, planResponseId: randomUUID() } : {}),
        })
          .then(async (next) => {
            mergeSnapshot(next);
            if (queuedCallOnStudentId && !draining) {
              const nextStudentId = queuedCallOnStudentId;
              queuedCallOnStudentId = undefined;
              pendingCallOn = undefined;
              if (nextStudentId !== studentId) {
                runCallOn(nextStudentId);
                return;
              }
            }
            send(client, { type: 'selected', studentId });
            send(client, { type: 'saved' });
            if (next.plan?.output && inlineInput && currentInput === inlineInput && !draining) {
              pendingCallOn = undefined;
              try {
                launchProposal(next.plan, inlineInput, {
                  trigger: 'call_on',
                  startedAt: callStartedAt,
                  plannedAt: Date.now(),
                });
              } catch {
                send(client, { type: 'notice', message: '本次点名未成功，请重试。' });
                send(client, { type: 'ready' });
              }
            } else if (currentInput?.final && currentInput.stopped) {
              pendingCallOn = { studentId, stage: 'planning' };
              void plan(currentInput);
            } else {
              pendingCallOn = undefined;
              if (!currentInput)
                send(client, {
                  type: 'notice',
                  message: '已点名，当前语音连接尚未收到问题。若刚刚重连，请再说一遍问题。',
                });
            }
          })
          .catch(() => {
            const nextStudentId = queuedCallOnStudentId;
            queuedCallOnStudentId = undefined;
            pendingCallOn = undefined;
            if (nextStudentId && !draining) {
              runCallOn(nextStudentId);
              return;
            }
            send(client, { type: 'notice', message: '本次点名未成功，请重试。' });
          });
      };
      runCallOn(message.studentId);
    }
    if (message.type === 'retry-student' && workers.get(message.studentId)?.failed) {
      void synchronize()
        .then(() => {
          if (!draining) openWorker(snapshot.students.find((s) => s.id === message.studentId));
        })
        .catch(() => fail('学生重连失败。'));
    }
  });
  client.on('error', finish);
  client.once('close', finish);
}
