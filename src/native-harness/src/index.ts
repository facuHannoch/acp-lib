import { sessionResources } from "./util/resources.ts";
import { shellJobs, jobDefinition } from "./capabilities/tools/shell/jobs.ts";
import { editDefinition, prepareEdit, workspaceProblem } from "./capabilities/tools/edit/index.ts";
import { LEGACY_INTAKE_LIMITS } from "./contracts/input-limits.ts";
import { prepareShell, runShell, shellDefinition, shellRefusal } from "./capabilities/tools/shell/index.ts";
import { isCompatibleModel, type ManagedConfig } from "./contracts/config-permissions.ts";
import { isWebTool } from "./capabilities/tools/web/definitions.ts";
import { guardedReminderDefinitions, executeReminderTool, isReminderTool, reminderAction, reminderDefinitions } from "./capabilities/tools/reminders/index.ts";
import { createReminderRuntime } from "./runtime/reminders.ts";
import { wallReminderClock } from "./runtime/reminder-timer.ts";
import type { ReminderSessionEvent } from "./contracts/reminders.ts";
import { isTimelineTool } from "./util/timeline-tool-names.ts";
import { runTimelineTool, timelineArgumentsProblem, timelineDefinitions } from "./capabilities/tools/timeline/index.ts";
import { messagePosition } from "./util/message-position.ts";
import { executeNotice, notifyChannelDefinition } from "./capabilities/tools/builtin/notify-channel.ts";
import type { PersistentSession, PersistentSessionOptions } from "./contracts/session.ts";
import type { SessionAgent, TurnExecutor } from "./contracts/agent.ts";
import type { EventSink, SessionEventSink } from "./contracts/events.ts";
import type { SessionStorage } from "./contracts/storage.ts";
import { createMemoryStorageAdapter } from "./state/storage/memory.ts";
import type { ReadWorkerApprovals } from "./contracts/worker-approvals.ts";
import { CONTEXT_LIMITS, createSessionContext, deriveContextLimits } from "./capabilities/context/session.ts";
import { chatRequestSizer, sessionRequestSizing } from "./capabilities/model/chat-request.ts";
import { MIN_BYTES_PER_TOKEN, type ContextLimitFailure, type ContextLimits } from "./contracts/context.ts";
import { createChannelScheduler } from "./kernel/channels.ts";
import { runTurn } from "./kernel/loop.ts";
import { ModelCallError, runModelCall, usedContextFollowUp } from "./capabilities/model/runner.ts";
import { getModelAttempt } from "./capabilities/model/attempt.ts";
import { createApprovalService, dispatchWithPolicy } from "./governance/permissions/gate.ts";
import { toolDecision } from "./governance/policy/resolve.ts";
import type { Message, ToolDefinition } from "./contracts/loop.ts";
import type { ControlResult, ToolControls } from "./contracts/session.ts";
import type { FunctionExecutor, ToolAvailability, TurnPhase } from "./contracts/tools.ts";
import { READ_TOOL_RESULT, reservedResultTools, createToolCatalog, readToolResultDefinition } from "./capabilities/tools/runtime/catalog.ts";
import { CallbackLost, TOOL_LIMITS, readResult, runFunction } from "./capabilities/tools/runtime/functions.ts";
import { findInvocation, invocationId, turnInvocations } from "./capabilities/tools/runtime/invocations.ts";
import { schemaProblem } from "./util/schema.ts";

function fanout<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    publish(value: T) {
      for (const listener of listeners) {
        try { listener(structuredClone(value)); } catch { /* A consumer cannot fail agent execution. */ }
      }
    },
    subscribe(listener: (value: T) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

type SessionOptions = Omit<PersistentSessionOptions, "storage"> & {
  storage?: SessionStorage;
  /** Additional definitions known before recovery. Never invoke configureTurn to discover them. */
  staticTools?: readonly ToolDefinition[];
  /** Pass the limits used to open supplied storage. Without them, recovery
   * and routine checks use legacy intake, so the kernel must do the same.
   * History and policy bounds are still sized from the active model. */
  openLimits?: ContextLimits;
};

function sizingArguments(model?: ManagedConfig["model"]) {
  const id = model && model.protocol !== "scripted" ? model.model : "scripted-fixture";
  return [id, isCompatibleModel(model), model?.contextBudget ?? {
    contextWindowTokens: CONTEXT_LIMITS.contextTokens, outputReserveTokens: CONTEXT_LIMITS.outputReserveTokens,
    estimationMarginTokens: CONTEXT_LIMITS.estimationMarginTokens,
  }] as const;
}

const customTool = (tool: ToolDefinition) => tool.name !== READ_TOOL_RESULT && tool.name !== "notify_channel" && !isTimelineTool(tool.name)
  && !isReminderTool(tool.name) && !isWebTool(tool.name) && !tool.name.startsWith("mcp__");
const definition = ({ name, description, parameters }: ToolDefinition): ToolDefinition => ({ name, description, parameters });

/** Apply the same shell-dependent offer after policy filtering for sizing and
 * dispatch. The job definition is supplied by the shell capability when installed. */
function fixedOffer(tools: ToolDefinition[], catalog: boolean) {
  const shell = tools.some(tool => tool.name === "shell");
  const fixed = shell ? [...tools] : tools.filter(tool => tool.name !== "shell_job");
  if (catalog || shell) fixed.push(readToolResultDefinition);
  return fixed;
}

/** Bound the take before storage recovery. No credentials, discovery, turn
 * callbacks or runtime availability checks participate in this calculation. */
export function sessionOpenLimits(options: Pick<SessionOptions, "systemPrompt" | "config" | "staticTools" | "catalog" | "timelineTools">,
  web: readonly ToolDefinition[] = []) {
  const { config, catalog, staticTools = [] } = options;
  const tools = [...staticTools.filter(customTool),
    notifyChannelDefinition, ...(config?.limits?.unattendedTurns === undefined ? reminderDefinitions : guardedReminderDefinitions),
    ...web, ...((config ? config.timelineTools : options.timelineTools) ? timelineDefinitions : []),
    ...(catalog?.catalog.map(definition) ?? [])];
  const hasCatalog = !!catalog || web.length > 0;
  function* offers() {
    if (!config) yield fixedOffer(tools, hasCatalog);
    else for (const policy of Object.keys(config.policies))
      yield fixedOffer(tools.filter(tool => toolDecision(config, [policy], tool.name) !== "deny"), hasCatalog);
  }
  return deriveContextLimits(options.systemPrompt, offers(), chatRequestSizer(...sizingArguments(config?.model), undefined, MIN_BYTES_PER_TOKEN));
}

/** Assemble execution over storage without starting listeners, reading input,
 * requiring keys or running anything: call `start` (or `resume`) to execute.
 * Without `storage` the session lives in memory and ends with the process. */
export function createSession(options: SessionOptions): PersistentSession {
  let storage = options.storage;
  let openLimits = options.openLimits;
  const web = options.webTools?.map(tool => tool.definition) ?? [];
  if (!storage) {
    openLimits = sessionOpenLimits(options, web);
    const opened = createMemoryStorageAdapter().open({ mode: "create", intake: openLimits, identity: { sessionId: "memory", compatibilityKey: "" }, config: options.config });
    if (!opened.ok) throw new Error(opened.error.message);
    storage = opened.value;
  }
  const store = storage;
  const owner = store.ownerConfig();
  if (!owner.ok) throw new Error(`Cannot read storage owner config (${owner.error.code}): ${owner.error.message}`);
  // Compare by value, ignoring insertion order. Never retain the assertion object:
  // the gate uses only the defensive snapshot returned by the owner.
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  if (options.config !== undefined && (owner.value === undefined || canonical(options.config) !== canonical(owner.value)))
    throw new Error("Session config does not match the storage owner config");
  if (owner.value !== undefined && options.systemPrompt !== owner.value.system)
    throw new Error("Session system prompt does not match the storage owner config");
  const events = fanout<Parameters<EventSink>[0]>(), lifecycle = fanout<Parameters<SessionEventSink>[0]>(), changes = fanout<void>();
  const read = () => { const view = store.snapshot(); if (!view.ok) throw new Error(view.error.message); return view.value; };
  // Every published event follows a commit, so it is also the moment the
  // timeline projection may have changed.
  const unattended = store.unattendedGuard();
  if (!unattended.ok) throw new Error(unattended.error.message);
  const sessionReminderDefinitions = unattended.value === undefined ? reminderDefinitions : guardedReminderDefinitions;
  const identity = store.readSession();
  if (!identity.ok) throw new Error(identity.error.message);
  const modelConfig = owner.value?.model;
  const contextBudget = modelConfig?.contextBudget;
  const shell = store.cwd && options.execution && options.results ? {
    cwd: store.cwd, runner: options.execution, results: options.results, definition: shellDefinition(store.cwd),
  } : undefined;
  const localTools: ToolDefinition[] = shell ? [shell.definition] : [];
  const editor = store.cwd && options.execution && "read" in options.execution
    ? { cwd: store.cwd, runner: options.execution } : undefined;
  if (editor) localTools.push(editDefinition(editor.cwd));
  const jobs = shell?.results.begin && store.workspaceRecords
    ? shellJobs(store.workspaceRecords, shell.runner, shell.results, notice => agent.notifyExternal(notice)) : undefined;
  if (jobs) localTools.push(jobDefinition);
  const resources = sessionResources(options.resources, jobs?.resources);
  const sessionLimits = openLimits ? { ...openLimits }
    : { ...sessionOpenLimits({ ...options, config: owner.value,
    staticTools: [...options.staticTools ?? [], ...localTools] }, web), ...LEGACY_INTAKE_LIMITS };
  const sizing = sessionRequestSizing(...sizingArguments(modelConfig), id => {
    const attachment = store.readManagedAttachment?.(id);
    return attachment?.ok ? attachment.value?.metadata : undefined;
  });
  let workerApprovals: { answerTool: string; read: ReadWorkerApprovals } | undefined;
  const context = createSessionContext(store, identity.value.sessionId, options.systemPrompt, sessionLimits, options.captureContext, sizing.sizeRequest);
  const limitError = (detail?: ContextLimitFailure) => Object.assign(new Error("Required inference material exceeds the context budget"),
    { outcome: detail ? `context_limit:${JSON.stringify(detail)}` : "context_limit" });
  const position = (channel: string, seq: string) => messagePosition(identity.value.sessionId, channel, Number(seq));
  const emit: EventSink = value => {
    const { channel, event } = value;
    if ((event.type === "turn_started" || event.type === "turn_took") && event.messages)
      value = { ...value, event: { ...event, messages: event.messages.map(message => ({ ...message, position: position(channel, message.position) })) } };
    changes.publish();
    events.publish(value);
  };
  const config = owner.value ?? { version: 1 as const, system: options.systemPrompt, model: { protocol: "scripted" as const, script: "legacy" },
    defaultPolicy: "__legacy_allow", policies: { __legacy_allow: { fallback: "allow" as const, tools: {} } } };
  if (options.imageInput && (isCompatibleModel(config.model) || config.model.imageInput !== true)) throw new Error("Image input requires explicit model configuration");
  if (options.config?.mcpServers !== undefined) {
    const canonical = (value: unknown) => JSON.stringify(value, (_key, object) =>
      object && typeof object === "object" && !Array.isArray(object)
        ? Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]])) : object);
    store.bindMcpCatalog?.(canonical([options.config.mcpServers,
      [...(options.mcpTools?.values() ?? [])].map(tool => definition(tool.definition)).sort((a, b) => a.name.localeCompare(b.name))]));
  }
  // ---- Tools, decision 0021. The catalog's definitions come from the open;
  // the revoked set mirrors storage; the executor belongs to the connection.
  const catalogInput = options.catalog ?? ((options.webTools?.length || options.mcpTools?.size) ? { catalog: [] } : undefined);
  const revoked = catalogInput ? store.readRevokedTools() : undefined;
  if (revoked && !revoked.ok) throw new Error(revoked.error.message);
  if (options.catalog?.catalog.some(tool => reservedResultTools.some(name => name === tool.name) || isTimelineTool(tool.name) || isReminderTool(tool.name) || isWebTool(tool.name) || tool.name.startsWith("mcp__"))) throw new Error("Native tool names are reserved");
  const catalog = catalogInput ? createToolCatalog(catalogInput, revoked?.value ?? []) : undefined;
  const limits = { ...TOOL_LIMITS, ...options.toolLimits };
  let executor: FunctionExecutor | undefined;
  /** What each running turn is doing now. Process state, cleared when the turn's run ends. */
  const phases = new Map<number, TurnPhase>();
  const phase = (turnId: number, kind: TurnPhase["kind"], id?: string) => phases.set(turnId, { kind, since: new Date().toISOString(), ...(id === undefined ? {} : { id }) });
  const approvals = createApprovalService(request => {
    phase(Number(request.turnId), "approval", request.requestId);
    emit({ channel: request.channel, event: { type: "approval_requested", ...request } });
  }, options.approvalTimeoutMs, (request, reason) => emit({ channel: request.channel, event: { type: "approval_closed", turnId: request.turnId, requestId: request.requestId, reason } }));
  let agent: SessionAgent;
  const run: TurnExecutor = (turn, port) => {
    const services = options.configureTurn(turn, notice => agent.notify({ ...notice, fromChannelId: turn.channelId, sourceTurnId: turn.turnId }));
    // Continuation depends on the prior exchange even if a tool disconnected
    // or policy changed after its call. Use definitions before availability filtering.
    const keepLatestWhole = [...services.tools, ...localTools, ...web, ...[...(options.mcpTools?.values() ?? [])].map(tool => tool.definition),
      ...(catalog?.entries ?? []), readToolResultDefinition].filter(tool => tool.keepLatestWhole).map(tool => tool.name);
    const policySnapshot = () => {
      const read = store.readInferencePolicies(turn.turnId, sessionLimits);
      if (!read.ok) throw new Error(read.error.message);
      if ("code" in read.value) throw limitError({ limit: "required_storage" });
      return read.value;
    };
    /** The names offered by this turn's latest inference: what a call must match. */
    let offered = new Set<string>();
    /** One snapshot per inference: built-ins and available catalog entries the
     * turn's policy does not deny, the stable group first. The model call runner
     * freezes it, so a retry of the request offers the same list. */
    const offer = (policies: readonly string[]): { tools: ToolDefinition[]; fixedToolCount?: number } => {
      const allowed = <T extends ToolDefinition>(tools: readonly T[]) => tools.filter(tool => toolDecision(config, policies, tool.name) !== "deny");
      const builtins = allowed([...services.tools.filter(tool => customTool(tool) && !["shell", "edit", "shell_job"].includes(tool.name)), ...localTools, notifyChannelDefinition, ...sessionReminderDefinitions, ...web,
        ...[...(options.mcpTools?.values() ?? [])].filter(tool => tool.available()).map(tool => tool.definition),
        ...((owner.value === undefined ? options.timelineTools : config.timelineTools) ? timelineDefinitions : [])]);
      const available = catalog?.offered() ?? { fixed: [], changeable: [] };
      const fixed = fixedOffer([...builtins, ...allowed(available.fixed).map(definition)], !!catalog);
      const tools = [...fixed, ...allowed(available.changeable).map(definition)];
      offered = new Set(tools.map(tool => tool.name));
      return catalog ? { tools, fixedToolCount: fixed.length } : { tools };
    };
    /** The latest commit of this turn; `failedResult` names the call whose
     * paired result recorded a typed failure (its event reports that commit). */
    let recorded: { seq: number; revision: number; failedResult?: string } | undefined;
    const append = (message: Message) => {
      if (message.role !== "assistant" && message.role !== "tool") throw new Error("Only assistant and tool messages are recorded by a turn");
      const entry = store.appendMessage(turn.turnId, message);
      if (!entry.ok) throw new Error(`${entry.error.code}: ${entry.error.message}`);
      recorded = { seq: entry.value.seq, revision: entry.revision,
        ...(message.role === "tool" && message.outcome?.status === "failed" ? { failedResult: message.callId } : {}) };
      changes.publish();
    };
    let followedUp = false;
    return runTurn({
      signal: port.signal, drainNotices: port.take, finish: port.finish, checkpoint: port.checkpoint, confirm: port.confirm,
      append,
      async dispatchTool(call, execute) {
        const registration = catalog?.get(call.name), reader = call.name === READ_TOOL_RESULT;
        const editCall = call.name === "edit";
        const edit = editCall && editor && offered.has(call.name)
          ? await prepareEdit(editor.runner, editor.cwd, call.arguments, limits.inlineBytes,
            outside => toolDecision(config, policySnapshot(), call.name, outside), port.signal) : undefined;
        const jobCall = call.name === "shell_job";
        const shellCall = call.name === "shell";
        const prepared = shellCall && shell ? prepareShell(shell.cwd, call.arguments) : undefined;
        const retrieval = isTimelineTool(call.name), reminder = isReminderTool(call.name), webName = isWebTool(call.name);
        const mcpName = call.name.startsWith("mcp__"), mcp = options.mcpTools?.get(call.name);
        const web = options.webTools?.find(value => value.definition.name === call.name);
        const action = reminder ? reminderAction(call.name, JSON.parse(call.arguments)) : undefined;
        const id = invocationId(turn.turnId, call.id);
        let policies: readonly string[];
        return dispatchWithPolicy({ channel: turn.channelId, turnId: turn.turnId, call,
          signal: port.signal, suspension: port.suspensionSignal, approvals, beforeDispatch: options.beforeToolDispatch,
          approval: edit?.approval ?? (prepared && "args" in prepared ? {
            command: prepared.args.command, cwd: prepared.args.cwd, background: prepared.args.background,
            timeoutMs: prepared.args.timeoutMs ?? null,
          } : undefined),
          decide: () => toolDecision(config, policies = policySnapshot(), call.name, edit?.outsideWorkspace),
          // Catalog tools and the reader must have been offered by this request,
          // still be available, and carry arguments their definition accepts.
          ...(registration || reader || editCall || jobCall || shellCall || retrieval || reminder || webName || mcpName ? { refuse: () => {
            if (!offered.has(call.name)) return { code: "tool_unavailable", detail: "it was not offered for this request" };
            if (editCall) {
              if (!editor || !edit) return { code: "tool_unavailable", detail: "No editor is bound" };
              const problem = edit.problem ?? workspaceProblem(editor.cwd);
              if (problem) return { code: problem.code, detail: problem.message };
              if (!edit.approval && toolDecision(config, policySnapshot(), call.name, edit.outsideWorkspace) === "ask")
                return { code: "stale", detail: "Policy changed. Retry for approval." };
              return undefined;
            }
            if (jobCall) return jobs ? undefined : { code: "tool_unavailable" };
            if (prepared && "args" in prepared && prepared.args.background && !jobs)
              return { code: "tool_unavailable", detail: "Background jobs are unavailable" };
            if (shellCall) return prepared && shell ? shellRefusal(shell.cwd, prepared)
              : { code: "tool_unavailable", detail: "No workspace is bound" };
            if (mcpName) {
              if (!mcp?.available()) return { code: "tool_unavailable", detail: "MCP binding is unavailable" };
              let args: unknown; try { args = JSON.parse(call.arguments); } catch { return { code: "invalid_arguments", detail: "Invalid JSON" }; }
              return mcp.accepts(args) ? undefined : { code: "invalid_arguments", detail: "MCP schema rejected arguments" };
            }
            if (webName) {
              if (!web) return { code: "tool_unavailable", detail: "web backend is disabled" };
              let args: unknown; try { args = JSON.parse(call.arguments); } catch { return { code: "invalid_arguments", detail: "Invalid JSON" }; }
              const problem = web.validate(args);
              return problem ? { code: "invalid_arguments", detail: problem } : undefined;
            }
            if (reminder) return action ? undefined : { code: "invalid_arguments", detail: "Invalid reminder arguments" };
            if (retrieval) {
              const detail = timelineArgumentsProblem(call.name, JSON.parse(call.arguments));
              return detail ? { code: "invalid_arguments", detail } : undefined;
            }
            if (!registration) return undefined;
            const why = catalog!.unavailable(call.name);
            if (why) return { code: "tool_unavailable", detail: why.replace("_", " ") };
            const problem = schemaProblem(registration.parameters, JSON.parse(call.arguments));
            return problem ? { code: "invalid_arguments", detail: problem } : undefined;
          } } : {}),
          execute: edit?.execute ? (_call, signal) => edit.execute!(signal ?? port.signal)
          : jobCall && jobs ? () => jobs.control(turn.channelId, call.arguments)
          : prepared && "args" in prepared && prepared.args.background && jobs ? (_call, signal) =>
            jobs.launch({ channel: turn.channelId, turnId: turn.turnId, callId: call.id, policyNames: policies }, prepared.args, signal ?? port.signal)
          : prepared && "args" in prepared && shell ? (_call, signal) =>
            runShell(shell.runner, shell.results, prepared.args, { channel: turn.channelId, invocationId: id },
              limits.inlineBytes, signal ?? port.signal)
          : mcp ? async (_call, signal) => {
            const result = await mcp.call(JSON.parse(call.arguments), signal ?? port.signal);
            return { content: result.content, outcome: result.code ? { status: "failed", code: result.code } : { status: "succeeded" } };
          } : web ? async (_call, signal) => {
            const result = await web.execute(JSON.parse(call.arguments), signal ?? port.signal);
            const usage = web.dispatch.paid && Object.keys(result.usage).length ? { usage: result.usage } : {};
            return result.ok ? { content: result.content, outcome: { status: "succeeded" as const }, ...usage }
              : { content: JSON.stringify({ ok: false, code: result.code, message: result.message }), outcome: { status: "failed" as const, code: result.code }, ...usage };
          } : reminder ? async () => {
            if (!action) throw new Error("Invalid reminder arguments");
            return executeReminderTool(store, action, turn.channelId, turn.turnId, id, policies, reminderClock.now(),
              (event, revision) => emit({ channel: turn.channelId, event, revision }));
          } : retrieval ? async (_call, signal) => runTimelineTool(store, call.name, JSON.parse(call.arguments), signal) : registration ? (_call, signal) => {
            // Dispatch evidence is committed. From here the effect is the host's.
            if (!executor) throw new CallbackLost("No connection serves this tool's handler");
            return runFunction({ executor, registration, limits, signal: signal ?? port.signal, defaultDeadlineMs: catalog!.defaultDeadlineMs,
              request: { invocationId: id, sessionId: identity.value.sessionId, channel: turn.channelId, turnId: String(turn.turnId),
                tool: call.name, handler: registration.handler, policyNames: policies.filter(name => name !== "__legacy_allow"), arguments: JSON.parse(call.arguments) } });
          } : reader ? (_call, signal) => readResult({ locateJobOutput: jobs?.locate, executor, results: options.results, view: read(), channel: turn.channelId, arguments: call.arguments, limits, signal: signal ?? port.signal })
            : call.name === "notify_channel" ? async () => {
              try { return JSON.stringify(executeNotice(JSON.parse(call.arguments), (channelId, text) =>
                agent.notify({ channelId, text, fromChannelId: turn.channelId, sourceTurnId: turn.turnId }))); }
              catch (error) { return JSON.stringify({ ok: false, error: String(error) }); }
            } : execute,
          recordSkip: (content, code) => {
            if (edit) content = JSON.stringify({ ...JSON.parse(content), outsideWorkspace: edit.outsideWorkspace,
              ...(edit.problem?.code === code ? edit.problem : {}) });
            append({ role: "tool", callId: call.id, content, outcome: { status: "skipped", code }, ...(webName ? { webNoDispatch: true as const } : {}) });
            // Built-in tools keep their event stream as it was: a skip is silent.
            if (registration || reader || editCall || jobCall || shellCall || retrieval || reminder || webName || mcpName) emit({ channel: turn.channelId, ...(recorded ? { revision: recorded.revision } : {}),
              event: { type: "tool_call", turnId: String(turn.turnId), id: call.id, name: call.name, status: "skipped", output: content, invocationId: id } });
          },
          mark: () => {
            const result = store.markToolDispatched(turn.turnId, call.id, web?.dispatch); if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
            phase(turn.turnId, "tool", id);
          },
          started: () => emit({ channel: turn.channelId, event: { type: "tool_call", turnId: String(turn.turnId), id: call.id, name: call.name, status: "started", input: call.arguments, invocationId: id } }) });
      },
      emit(event) {
        // Completed messages and results were committed by the append just
        // before; a tool start or failure reports no commit of its own.
        const committed = event.type === "message_completed" || (event.type === "tool_call" && (event.status === "completed" || event.status === "interrupted" || (event.status === "failed" && recorded?.failedResult === event.id)));
        emit({ channel: turn.channelId, ...(committed && recorded ? { revision: recorded.revision } : {}),
          event: { ...event, turnId: String(turn.turnId),
            ...(event.type === "tool_call" ? { invocationId: invocationId(turn.turnId, event.id) } : {}),
            ...(event.type === "message_completed" && recorded ? { messageId: String(recorded.seq) } : {}) } });
      },
    }, async function infer(signal?: AbortSignal, rejectedBytes?: number): Promise<Extract<Message, { role: "assistant" }>> {
      const built = await context.build(turn, offer, signal, workerApprovals, keepLatestWhole, rejectedBytes);
      signal?.throwIfAborted();
      if (!built.ok) throw limitError(rejectedBytes === undefined ? built.detail : { limit: "provider_context" });
      const { tools, fixedToolCount, messages, takenItemIds, privateApprovalContext, representedItemIds: itemIds } = built.value;
      phase(turn.turnId, "model");
      const binding = getModelAttempt(services.model);
      let draftId: string | undefined;
      try {
        const result = await runModelCall({ turnId: String(turn.turnId), itemIds, request: { messages, tools, takenItemIds,
          ...("bytesPerToken" in built.budget ? { bytesPerToken: built.budget.bytesPerToken } : {}),
          ...(privateApprovalContext ? { privateApprovalContext } : {}),
          ...(contextBudget ? { contextBudget } : {}), ...(fixedToolCount === undefined ? {} : { fixedToolCount }) },
          started: callId => {
            phase(turn.turnId, "model", callId);
            try { options.observeModelCall?.(turn.channelId, turn.turnId, callId); } catch { /* best-effort observation */ }
          },
          scripted: binding.scripted, store, attempt: binding.create, signal, settings: binding.settings,
          delta: ({ messageId, text }) => { draftId = messageId; emit({ channel: turn.channelId,
            event: { type: "text_delta", turnId: String(turn.turnId), messageId, text } }); },
          incomplete: ({ messageId, reason }) => emit({ channel: turn.channelId,
            event: { type: "text_incomplete", turnId: String(turn.turnId), messageId, reason } }),
          receipt: (milestone, items, revision) => emit({ channel: turn.channelId, revision,
            event: { type: "items_receipt", turnId: String(turn.turnId), items, milestone } }),
        });
        sizing.calibrate(messages, built.budget.requestBytes, result.inputTokens);
        recorded = { seq: result.entry.seq, revision: result.revision }; changes.publish();
        if (result.response.content) emit({ channel: turn.channelId, revision: result.revision,
          event: { type: "message_completed", turnId: String(turn.turnId), messageId: result.messageId, position: position(turn.channelId, String(result.entry.seq)),
            parts: [{ type: "text", text: result.response.content }] } });
        return result.response;
      } catch (error) {
        // A storage failure can occur after a draft was published but before the
        // runner can write a normal terminal outcome. The draft must still end.
        if (error instanceof ModelCallError && error.message === "script_exhausted") throw Object.assign(new Error(error.message), { outcome: "script_exhausted" });
        if (error instanceof ModelCallError && error.contextFailure) {
          if (error.contextFailure.limit !== "provider_context" || draftId || followedUp ||
            (turn.resumed && usedContextFollowUp(store, String(turn.turnId)))) throw limitError(error.contextFailure);
          // The rejected call is terminal. Rebuild once without another take or
          // tool dispatch. runModelCall reserves fresh IDs and a new deadline.
          followedUp = true;
          sizing.rejected(built.budget.requestBytes);
          return infer(signal, built.budget.requestBytes);
        }
        if (error instanceof ModelCallError && error.providerFailure) throw Object.assign(error, { outcome: error.providerFailure });
        if (draftId && !(error instanceof ModelCallError)) emit({ channel: turn.channelId,
          event: { type: "text_incomplete", turnId: String(turn.turnId), messageId: draftId, reason: "failed" } });
        throw error;
      }
    }, services.executeTool).finally(() => { phases.delete(turn.turnId); });
  };
  const scheduler = createChannelScheduler(store, options.wrapTurn?.(run) ?? run, emit, lifecycle.publish, sessionLimits, options.imageInput === true, resources);
  agent = scheduler.agent;
  /** Status with each running turn's phase, which only this process knows. */
  const status = () => {
    const current = scheduler.status();
    for (const channel of current.channels) {
      const now = channel.activeTurn?.status === "running" ? phases.get(channel.activeTurn.turnId) : undefined;
      if (now) channel.activeTurn = { ...channel.activeTurn!, phase: { ...now } };
    }
    return current;
  };
  const tools = catalog || shell || editor ? toolControls() : undefined;
  function toolControls(): ToolControls {
    const book = catalog ?? createToolCatalog({ catalog: [] }, []);
    const waiting = () => new Set(approvals.waiting().map(request => invocationId(request.turnId, request.toolCallId)));
    /** A tool that just became unavailable cannot be approved any more. */
    const closeUnavailable = () => { for (const entry of book.entries) if (book.unavailable(entry.name)) approvals.closeTool(entry.name); };
    const change = (name: string, group: "revocable" | "runtime", act: () => number): ControlResult<ToolAvailability> => {
      const entry = book.get(name);
      if (!entry) return { ok: false, error: { code: "not_found", message: `Unknown tool: ${String(name)}` } };
      if (entry.group !== group) return { ok: false, error: { code: "invalid_state", message: `Tool ${name} is ${entry.group}; this operation needs a ${group} tool` } };
      let revision: number;
      try { revision = act(); } catch (error) { return { ok: false, error: { code: "storage_failure", message: String(error) } }; }
      closeUnavailable();
      return { ok: true, value: book.availability(entry), revision };
    };
    const persist = (name: string, revoked: boolean) => {
      const result = store.setToolRevoked(name, revoked);
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
      book.setRevoked(result.value);
      return result.revision;
    };
    return {
      list: () => [...book.entries.map(entry => book.availability(entry)), ...localTools.map(({ name }) => ({ name, group: "builtin" as const, available: true })), { name: READ_TOOL_RESULT, group: "builtin", available: true }],
      serve(handlers, next) { book.serve(handlers); executor = next; closeUnavailable(); },
      revoke: name => change(name, "revocable", () => persist(name, true)),
      restore: name => change(name, "revocable", () => persist(name, false)),
      enable: name => change(name, "runtime", () => { book.setEnabled(name, true); return read().revision; }),
      remove: name => change(name, "runtime", () => { book.setEnabled(name, false); return read().revision; }),
      invocation: id => findInvocation(read(), id, waiting()),
      invocations: turnId => turnInvocations(read(), turnId, waiting()),
    };
  }
  const reminderClock = options.reminderClock ?? wallReminderClock;
  const reminderWakeEvents = fanout<ReminderSessionEvent>();
  const reminderExecutable = () => {
    if (stopped) return false;
    const result = store.executionCompatible();
    return result.ok && result.value;
  };
  let stopped = false;
  let startupProcessed = false;
  const reminderRuntime = createReminderRuntime(store, reminderClock, reminderExecutable,
    (channel, event, revision) => emit({ channel, event, revision }),
    reminderWakeEvents.publish, scheduler.wakeCommittedChannel);
  const stop = (reason: string) => {
    stopped = true;
    void resources?.stop("stop");
    reminderRuntime.stop();
    return scheduler.stop(reason);
  };
  changes.subscribe(() => reminderRuntime.refresh());
  function processStartup() { if (!startupProcessed) { startupProcessed = true; reminderRuntime.process(); } }
  return {
    releaseResources: resources?.stop,
    serveWorkerApprovals(answerTool, read) { workerApprovals = { answerTool, read }; },
    ...(tools ? { tools } : {}),
    reminders: {
      readReminder: id => store.readReminder(id), listReminders: params => store.listReminders(params),
      unattendedGuard: () => store.unattendedGuard(),
      reminderWake: () => store.reminderWake(), change: change => reminderRuntime.change(change),
      executable: reminderExecutable, processStartup, releaseTimer: reminderRuntime.stop, subscribeWake: reminderWakeEvents.subscribe,
      conditionalStop(windowMs) {
        if (jobs?.busy() || status().execution === "working" || !scheduler.agent.idle() || (approvals.waiting?.().length ?? 0) > 0) return { stopped: false, reason: "busy" };
        const wake = store.reminderWake();
        if (!wake.ok) throw new Error(wake.error.message);
        if (wake.value.nextDueAt !== null && Date.parse(wake.value.nextDueAt) <= reminderClock.now() + windowMs)
          return { stopped: false, reason: "next_due_soon" };
        stop("Stopped by the host");
        return { stopped: true };
      },
    },
    agent, channels: scheduler.channels, approvals, operatorReads: store, readModelCalls: (after, limit) => store.readCalls(after, limit), turnPhase: id => phases.get(id),
    store: { snapshot: () => read().timeline, subscribe: listener => changes.subscribe(listener) },
    snapshot: read, status,
    start() { processStartup(); jobs?.start(); scheduler.start(); reminderRuntime.start(); },
    suspend: scheduler.suspend, resume: scheduler.resume, stop,
    subscribe: events.subscribe, subscribeSession: lifecycle.subscribe,
  };
}
export type { PersistentSession, PersistentSessionOptions } from "./contracts/session.ts";
