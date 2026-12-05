/**
 * SPIKE (2026-11-29; provisional, not for commit): a spoken turn through a pool, on a live stream.
 *
 * The app is handed each live stream that opens (`join`). One that the reader is heard on becomes a meeting: one
 * operation under the app's execution owner, holding one pool for as long as the stream is open. Its orchestrator
 * reads the stream's record. Each thing the reader is heard to have said is one agent, spawned on the meeting's
 * spine with that turn and nothing else.
 *
 * That agent is speculative: it writes on a fork of its own branch, and this app's policy tells the pool when a
 * sampled token begins a new clause, where the pool steps it no further. When the clause's turn to be spoken
 * comes, the orchestrator keeps it (the agent's branch is fast-forwarded to the fork) and speaks it, and the agent
 * goes on to the next clause on a new fork. So the agent is never more than a clause ahead of the reader, and its
 * branch only ever holds whole clauses. When the turn is over, or the reader talks over it, the spine is
 * fast-forwarded to the agent's branch: the clause written ahead is discarded with its fork.
 *
 * A call rings before it is answered. The pool cannot seat anyone until its spine's header has been decoded, which
 * takes seconds, so the meeting tells the view its agent is joining from the moment it opens. The agent picks up by
 * greeting the person: its first turn is the app's own (`prompts/meeting.greeting.eta`), and it has picked up when
 * the first words of that greeting begin to sound. The view rings until then and lets nobody be heard.
 *
 * With `LLOYAL_SPIKE_MEETING_TOOLS=1` the agent works through sub-agents with four tools, one noun and four verbs:
 * `create_task` spawns a sub-agent for each task in the SAME pool, from inside the call, and returns once each is
 * seated or says there is no room; `read_tasks` says how each is getting on; `update_task` changes a task under way,
 * which its sub-agent reads at its next step; `delete_task` ends one, dropping its work or, kept, asking it to hand
 * in what it has. A sub-agent holds every enabled source's tools; while it waits on a search or a page the agent
 * that talks is stepped as usual, so the reader can go on talking. It ends on the pool's terminal tool, and what it
 * found is said in a turn of its own. One line a turn goes to `$LLOYAL_SPIKE_MEETING/meeting.log`.
 *
 * What the reader types in the call's chat is heard on their track as if they had said it, and is a turn the same
 * way. What they hand over with it is made available to the pool's tools as it arrives, the agent that talks is told
 * what it was, so a task it hands on can name it, and every sub-agent started after is told it as the source that
 * reads it lists it: every source that reads such things is in the call from its start for that.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join as pathTo } from "node:path";
import { call, createQueue, each, ensure, race, sleep, spawn, withResolvers } from "effection";
import type { Operation } from "effection";
import type { Session } from "@lloyal-labs/sdk";
import { Ctx, Events, FastForwardRefused, SpawnRefused, Store, Tool, agentPool, withSpine } from "@lloyal-labs/lloyal-agents";
import type { Agent, JsonSchema, Orchestrator, PoolContext } from "@lloyal-labs/lloyal-agents";
import type { LiveFact, LiveStream } from "@lloyal-labs/live";
import { abilityToc, citedReport, participating, renderSpine, service, useWire } from "@lloyal-labs/rig";
import type { Ability } from "@lloyal-labs/rig";
import type { Attachment } from "@lloyal-labs/media";
import type { Execution } from "@lloyal-labs/rig";
import type { MeetingTaskState, WorkflowEvent } from "../protocol.js";
import { meetingPolicy } from "./meeting-policy.js";
import { render } from "./prompts.js";

const MEETING = "meeting";
const LOG = process.env.LLOYAL_SPIKE_MEETING;
const WITH_TOOLS = process.env.LLOYAL_SPIKE_MEETING_TOOLS === "1";

/** Every turn, one JSON line, so a session can be read afterwards. */
function trace(what: string, detail: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString().slice(11, 23), what, ...detail });
  console.error(`[meeting] ${line}`);
  if (!LOG) return;
  try { mkdirSync(LOG, { recursive: true }); appendFileSync(pathTo(LOG, "meeting.log"), line + "\n"); } catch { /* a trace never ends a meeting */ }
}

const words = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
/** How many words a clause must have run before a comma ends it. A reply's first words are cut early, so its first
 *  sound comes early. After that a clause is cut only once it is long: this voice starts sounding a clause of a
 *  second or so in about 0.2 s, one of four seconds in about 0.6 s and one of ten in over a second (measured), and
 *  a clause is spoken whole once it has begun. */
const COMMA_ENDS_A_CLAUSE_OF = { first: 4, later: 12 } as const;
/** The clause that ends just before what is being written now, and what is left: a sentence, or what runs to a
 *  comma once it is long enough to be spoken as one. Asked of a reply as it is written, so the comma looked for is
 *  the last one, the one just written past. */
export function clauseOf(text: string, first: boolean): [string, string] | null {
  const sentence = text.match(/^([\s\S]*?[.!?…]["')\]]?)\s+([\s\S]*)$/);
  if (sentence && words(sentence[1]!) >= 1) return [sentence[1]!, sentence[2]!];
  const clause = text.match(/^([\s\S]*[,;:—–])\s+(\S*)$/);
  return clause && words(clause[1]!) >= COMMA_ENDS_A_CLAUSE_OF[first ? "first" : "later"] ? [clause[1]!, clause[2]!] : null;
}
const speakable = (text: string): string => text.replace(/[*#`_>|<]/g, " ").replace(/\s+/g, " ").trim();

/** A clause of a reply: when it was asked for, when all of it had been sent, and how long it sounds. */
interface Clause { text: string; calledAt?: number; sentAt?: number; secs?: number }
/** How long this voice takes to start sounding a clause once it is asked for (0.2 to 0.6 s measured for the clauses
 *  cut here), so the next clause is asked for that long before the one before it is due to end. */
const VOICE_FIRST_SOUND_MS = 500;
/** The track the agent speaks on: the harness's own voice. */
const VOICE = "agent";

/** One agent's reply as it is written: how much of the stretch it is writing has been cut into clauses, its
 *  clauses in order, and whether it has finished writing. */
interface Reply { cutAt: number; clauses: Clause[]; written: boolean; wake: ReturnType<typeof createQueue<void, never>> }

/** The four things the agent that talks does with the work of sub-agents, one noun and four verbs: start it, ask
 *  after it, change it, end it. Each addresses a sub-agent by the number it was told it by, and each takes a list,
 *  since the pool reads one call from a turn. */
const CREATE = "create_task";
const READ = "read_tasks";
const UPDATE = "update_task";
const DELETE = "delete_task";
const VERBS = [CREATE, READ, UPDATE, DELETE] as const;
/** Whether every factual answer in a call must come through a sub-agent, with where it came from. Off: the agent that
 *  talks answers from what it knows when nothing needs looking up, and the person can ask for sourced answers only. */
const SOURCED = false;

/** The numbers a call names, as integers. */
const numbersIn = (value: unknown): number[] => (Array.isArray(value) ? value : []).map(Number).filter(Number.isInteger);

/** Start work: a sub-agent for each task, spawned in the SAME pool as the caller, from inside this call, so the pool
 *  knows whose it is; the call returns once each is seated, or says which could not be and why. Nobody waits for the
 *  work: what each sub-agent found is said later. Fan-out, so the pool's loop goes on while they are seated. Its
 *  arguments are prose, so its grammar is sampled first. A tool that throws discards its caller, so every failure
 *  here is a result the model reads. */
class CreateTasks extends Tool<{ tasks?: unknown }> {
  readonly name = CREATE;
  readonly description = "Start sub-agents, one for each task, who can use the sources you were told of. It returns at once: go on talking, and you will be told what each one found. It always starts new ones: to change work under way, update it.";
  readonly parameters: JsonSchema = {
    type: "object",
    properties: { tasks: { type: "array", items: { type: "string" }, description: "Each task said in full: whoever takes it has not heard the last thing that was said." } },
    required: ["tasks"],
  };
  readonly fanout = true;
  readonly grammarOrder = "sampleFirst" as const;
  /** `start` seats one sub-agent for a task and answers null, or the sentence that says why it could not. */
  constructor(private readonly start: (task: string) => Operation<string | null>) { super(); }
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    const tasks = (Array.isArray(args.tasks) ? args.tasks : []).map((task) => String(task).trim()).filter(Boolean);
    if (tasks.length === 0) return { error: "Say what the task is." };
    const refused: { task: string; why: string }[] = [];
    for (const task of tasks) {
      const why = yield* this.start(task);
      if (why !== null) refused.push({ task, why });
    }
    return refused.length === 0 ? { started: tasks.length } : { started: tasks.length - refused.length, notStarted: refused };
  }
}

/** Ask after work: what each sub-agent is doing and has done, from the meeting's own record of them. Nothing is
 *  asked of a sub-agent, and none is disturbed. */
class ReadTasks extends Tool<{ tasks?: unknown }> {
  readonly name = READ;
  readonly description = "How sub-agents are getting on: for each, its task, how long it has been at work, each search and page so far, and what it found if it is done. Call it when you are asked how something is going. It starts nothing and stops nothing.";
  readonly parameters: JsonSchema = {
    type: "object",
    properties: { tasks: { type: "array", items: { type: "integer" }, description: "The numbers of the sub-agents to ask about. Leave it out to hear of all of them." } },
  };
  constructor(private readonly progress: (tasks: readonly number[]) => unknown) { super(); }
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    return this.progress(numbersIn(args.tasks));
  }
}

/** Change work under way: each sub-agent named reads its change at its next step and carries on with its task
 *  changed. Its arguments are prose, so its grammar is sampled first. */
class UpdateTasks extends Tool<{ tasks?: unknown }> {
  readonly name = UPDATE;
  readonly description = "Change what sub-agents at work are doing, by their numbers: each reads its change at its next step and carries on with its task changed.";
  readonly parameters: JsonSchema = {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            n: { type: "integer", description: "The number of the sub-agent, as you were told it." },
            change: { type: "string", description: "What to change or add, said in full." },
          },
          required: ["n", "change"],
        },
      },
    },
    required: ["tasks"],
  };
  readonly grammarOrder = "sampleFirst" as const;
  /** `change` hands one sub-agent its change and answers null, or the sentence that says why it could not. */
  constructor(private readonly change: (n: number, change: string) => Operation<string | null>) { super(); }
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    const updated: number[] = [];
    const notUpdated: { n: unknown; why: string }[] = [];
    for (const asked of Array.isArray(args.tasks) ? args.tasks : []) {
      const { n, change } = (asked ?? {}) as { n?: unknown; change?: unknown };
      const number = Number(n), said = typeof change === "string" ? change.trim() : "";
      const why = !Number.isInteger(number) || !said ? "Say its number and the change." : yield* this.change(number, said);
      if (why === null) updated.push(number);
      else notUpdated.push({ n, why });
    }
    return notUpdated.length === 0 ? { updated } : { updated, notUpdated };
  }
}

/** End work: each sub-agent named stops. With `keep`, it hands in what it has found so far, and that is said as any
 *  finding is; without, what it had done is dropped, and nothing is said of it. */
class DeleteTasks extends Tool<{ tasks?: unknown; keep?: unknown }> {
  readonly name = DELETE;
  readonly description = "End sub-agents' work, by their numbers. With keep true, each hands in what it has found so far and you are told it; otherwise what it had done is dropped.";
  readonly parameters: JsonSchema = {
    type: "object",
    properties: {
      tasks: { type: "array", items: { type: "integer" }, description: "The numbers of the sub-agents, as you were told them." },
      keep: { type: "boolean", description: "Hear what each has found so far." },
    },
    required: ["tasks"],
  };
  /** `end` ends one sub-agent's work, keeping what it found or not, and answers whether there was any to end. */
  constructor(private readonly end: (n: number, keep: boolean) => Operation<boolean>) { super(); }
  *execute(args: { tasks?: unknown; keep?: unknown }): Operation<unknown> {
    const keep = args.keep === true;
    const ended: number[] = [];
    for (const n of numbersIn(args.tasks)) if (yield* this.end(n, keep)) ended.push(n);
    return keep ? { handingIn: ended } : { deleted: ended };
  }
}

/** One thing a sub-agent did, in a few words: the search it ran or the page it read, and what came back. */
function stepOf(tool: string, args: string): string {
  let named: Record<string, unknown> = {};
  try { named = JSON.parse(args) as Record<string, unknown>; } catch { /* a call's arguments that are not an object name nothing */ }
  const what = [named.query, named.url, named.pattern, named.filename].find((value): value is string => typeof value === "string");
  return what ? `${tool}: ${what.slice(0, 120)}` : tool;
}
function cameBack(result: string): string {
  try {
    const parsed: unknown = JSON.parse(result);
    if (Array.isArray(parsed)) return `${parsed.length} results${typeof (parsed[0] as { title?: unknown })?.title === "string" ? `, first "${String((parsed[0] as { title: string }).title).slice(0, 80)}"` : ""}`;
    const page = parsed as { title?: unknown; error?: unknown };
    if (typeof page?.error === "string") return `failed: ${page.error.slice(0, 80)}`;
    if (typeof page?.title === "string") return `"${page.title.slice(0, 80)}"`;
  } catch { /* a result that is not JSON is only known to have come back */ }
  return "done";
}

/** The track a view sends the reader's voice on. */
const READER = "user";

/** Whether a track joins a stream, read from its record: yes once it does, no when the stream ends first. */
function* joins(stream: LiveStream, track: string): Operation<boolean> {
  for (let next = yield* stream.facts.next(); !next.done; next = yield* stream.facts.next()) {
    if (next.value.type === "track" && next.value.track === track) return true;
  }
  return false;
}

/** Whether a source reads a root: what it says it can read changes when it is given that root. A source that
 *  advertises nothing, or whose contents are its own, reads none. */
const reads = (source: Ability, root: Attachment): boolean => {
  const given = abilityToc(source, [root]);
  return given !== null && given !== abilityToc(source, []);
};

/** What the agent that talks is told of what the reader handed over: each thing a source can read, as that source
 *  describes it, and how many nothing here can open. */
function sharedNote(sources: readonly Ability[], handed: readonly Attachment[]): string {
  const described = sources.flatMap((source) => {
    const readable = handed.filter((root) => reads(source, root));
    const toc = readable.length > 0 ? abilityToc(source, readable) : null;
    return toc ? [toc] : [];
  });
  const opened = handed.filter((root) => sources.some((source) => reads(source, root))).length;
  return render("meeting.shared", { described: described.join("\n"), unopened: handed.length - opened });
}

/** What a sub-agent is spawned with: told what the sources are, the files the call has been handed as each source
 *  that reads them lists them, and that `tool`, the report, is its way back. It is not on the call and heard nothing
 *  said there, so this list is how it knows a file by the name its tools take. */
export const taskPrompt = (sources: readonly Ability[], shared: readonly Attachment[], tool: string): string =>
  [renderSpine({ abilities: [...sources], reference: shared }), render("inquiry.system", { preamble: render("meeting.task", { tool }), tool, takesSources: false, writesTheAnswer: true })].join("\n\n");

/** What the app does on a live stream: a stream that carries the reader's voice is a meeting, from the moment
 *  it does and for as long as it is open. */
export function meetings({ run, session }: { run: Execution; session: Session }): (stream: LiveStream) => Operation<void> {
  return function* join(stream) {
    // A stream opened only to read an answer aloud never carries the reader's track, and is never a meeting.
    if (!(yield* joins(stream, READER))) return;
    if (run.busy) return stream.close("A call can start once the run settles.");
    const over = yield* run.replace(MEETING, () => meeting(stream, session, run));
    // The stream going ends the meeting; the meeting going, to other work or a failure, ends the stream.
    yield* ensure(function* () {
      trace("left", { stream: stream.address, running: run.current });
      if (run.current === MEETING) yield* run.stop();
    });
    try { yield* over; } catch (error) { trace("failed", { error: error instanceof Error ? error.message : String(error) }); }
    stream.close("The call ended.");
  };
}

function* meeting(stream: LiveStream, session: Session, run: Execution): Operation<void> {
  const ctx = yield* Ctx.expect();
  const store = yield* Store.expect();
  // What the view is told of the meeting, beside what every agent of its pool says of itself on the same wire:
  // that it is on, each task and where it stands, what the agent that talks is doing, and what was said.
  const wire = yield* useWire<WorkflowEvent>();
  const tell = (event: WorkflowEvent): Operation<void> => wire.send(event);
  function* taskIs(task: number, words: string, state: MeetingTaskState): Operation<void> {
    const known = record.get(task);
    if (known) record.set(task, { ...known, state, ended: state === "delegated" ? null : Date.now() });
    yield* tell({ type: "meeting:task", task, words, state });
  }
  // A call is handed files while it runs, so it takes every source that reads them, with none handed over yet.
  const sources = WITH_TOOLS ? yield* participating([], [], { stagedLater: true }) : [];
  const report = citedReport.tool;
  /** The tasks delegated and not yet done, each by the number the agent that talks is told it by: the task as it was
   *  started, each change made to it since, the changes yet to reach its sub-agent, and whether it was asked to hand
   *  in what it has, and how many times the reader had spoken when it was started. */
  const delegated = new Map<number, { task: string; agent: Agent; began: number; askedAt: number; cancelled: boolean; changes: string[]; unread: string[]; handingIn: boolean }>();
  /** A task in words, as it now stands: as it was started, then each change made to it. */
  const wordsOf = (task: { task: string; changes: readonly string[] }): string => [task.task, ...task.changes].join("; then: ");
  /** The task a sub-agent is at work on, if it is at work on one. */
  const taskOf = (agent: Agent) => [...delegated.values()].find((task) => task.agent.id === agent.id);
  /** Every task delegated in this meeting, done or not: where it stands, since when, and what came of it. */
  const record = new Map<number, { task: string; state: MeetingTaskState; agent: number | null; began: number; ended: number | null; found: string }>();
  /** What each agent did, in order: each call it made, and what came back once it had. */
  const did = new Map<number, string[]>();
  /** How sub-agents are getting on, as the agent that talks is told it: all of them, or the ones it names. */
  const progress = (asked: readonly number[]): unknown => {
    const about = [...record].filter(([n]) => asked.length === 0 || asked.includes(n));
    if (about.length === 0) return { subAgents: [], note: "No sub-agent has been given anything yet." };
    return {
      subAgents: about.map(([n, task]) => ({
        number: n,
        task: task.task,
        state: task.state === "delegated" ? "working" : task.state,
        seconds: Math.round(((task.ended ?? Date.now()) - task.began) / 1000),
        did: (task.agent === null ? [] : did.get(task.agent) ?? []).slice(-6),
        ...(task.found ? { found: task.found.slice(0, 500) } : {}),
      })),
    };
  };
  /** What the reader has handed over in the call so far, each root once, by its digest: what a sub-agent is told of. */
  const shared = new Map<string, Attachment>();
  /** What has come of finished tasks and is yet to be said, and whether the reader has spoken since it was asked. */
  const found: { task: string; findings: string; movedOn: boolean }[] = [];
  /** How many turns the reader has taken: what says whether the talk has moved on since a task was started. */
  let readerTurns = 0;
  let numbered = 0;
  /** The pool the meeting runs in, from the moment its orchestrator starts: what `create_task` spawns into. */
  let inPool: PoolContext | null = null;
  /**
   * Work starts: a sub-agent is spawned for the task in the pool this call runs in, and the call that asked goes on
   * once it is seated. A spawn asked for from inside a tool call is carried for as long as the call waits, never
   * refused, so room is asked for first: a vacant sequence, and the context to hold the task.
   */
  function* create(task: string): Operation<string | null> {
    const pool = inPool;
    if (!pool) return "The call is not ready to hand work over yet.";
    const systemPrompt = taskPrompt(sources, [...shared.values()], report.name);
    if (store.available < 1 || !pool.canFit(ctx.tokenizeSync(`${systemPrompt}\n${task}`, false).length)) {
      trace("no-room", { words: task, sequences: store.available });
      return "There is no room for another sub-agent until one finishes or is stopped.";
    }
    const n = ++numbered;
    try {
      const agent = yield* pool.spawn({ content: task, systemPrompt, key: `task-${n}` });
      delegated.set(n, { task, agent, began: Date.now(), askedAt: readerTurns, cancelled: false, changes: [], unread: [], handingIn: false });
      record.set(n, { task, state: "delegated", agent: agent.id, began: Date.now(), ended: null, found: "" });
      trace("delegated", { task: n, agent: agent.id, words: task, sequences: store.available });
      yield* taskIs(n, task, "delegated");
      somethingHeard.add();
      return null;
    } catch (error) {
      trace("not-delegated", { words: task, error: error instanceof Error ? error.message : String(error) });
      return error instanceof SpawnRefused ? "There is no room for another sub-agent until one finishes or is stopped." : "It could not be started.";
    }
  }
  /** Work under way changes: the change waits to reach its sub-agent at its next step, and the task reads as changed
   *  wherever it is shown. */
  function* update(n: number, change: string): Operation<string | null> {
    const task = delegated.get(n);
    if (!task || task.cancelled || task.handingIn) return "No sub-agent is at work under that number.";
    task.changes.push(change);
    task.unread.push(render("meeting.update", { change }));
    const words = wordsOf(task);
    record.set(n, { ...record.get(n)!, task: words });
    trace("updated", { task: n, change });
    yield* taskIs(n, words, "delegated");
    return null;
  }
  /** Work ends. Kept, its sub-agent is asked to hand in what it has at its next step, and what it found is said as any
   *  finding is. Not kept, its agent is discarded, as the reader's own stop of an agent would discard it. */
  function* end(n: number, keep: boolean): Operation<boolean> {
    const task = delegated.get(n);
    if (!task || task.cancelled || task.handingIn) return false;
    if (keep) {
      task.handingIn = true;
      trace("handing-in", { task: n, words: wordsOf(task) });
      return true;
    }
    task.cancelled = true;
    run.cancel(task.agent.id);
    trace("cancelled", { task: n, words: wordsOf(task) });
    yield* taskIs(n, wordsOf(task), "cancelled");
    return true;
  }
  // A pool has one set of tools, on its shared header: the four the talking agent calls, the sources' tools an
  // agent a task was delegated to calls, and the report. Which agent may call which is this app's policy, below.
  const tools: Tool[] = WITH_TOOLS ? [new CreateTasks(create), new ReadTasks(progress), new UpdateTasks(update), new DeleteTasks(end), ...sources.flatMap((source) => [...source.tools]), report] : [];

  const replies = new Map<number, Reply>();
  const replyOf = (agentId: number): Reply =>
    replies.get(agentId) ?? replies.set(agentId, { cutAt: 0, clauses: [], written: false, wake: createQueue<void, never>() }).get(agentId)!;
  const written = (agent: Agent, more = ""): { content: string; calls: number } => {
    const parsed = ctx.parseChatOutput(agent.rawOutput + more, agent.fmt.format, { generationPrompt: agent.fmt.generationPrompt, parser: agent.fmt.parser, isPartial: true });
    return { content: parsed.content ?? "", calls: parsed.toolCalls.length };
  };
  const say = (reply: Reply, text: string): boolean => {
    const clause = speakable(text);
    if (!clause) return false;
    reply.clauses.push({ text: clause });
    reply.wake.add();
    return true;
  };

  /**
   * Whether a token the agent that talks has just sampled begins a new clause, which is where the pool steps it
   * no further until the clause before has been kept. A clause ends at a sentence's end, at a comma for a reply's
   * first words so its first sound comes early, or where the agent begins a call. What may be spoken is the
   * template parser's content, which keeps a call and any reasoning out of it.
   */
  const endsStretch = (agent: Agent, text: string): boolean => {
    try {
      const reply = replyOf(agent.id);
      const before = written(agent), after = written(agent, text);
      if (before.content.length < reply.cutAt) reply.cutAt = 0;   // a new stretch of words, after a call's result
      const pending = before.content.slice(reply.cutAt);
      // A call begins where the parser first reports one, or on the first token of what the template says opens one.
      const opener = text.trim();
      const beginsCall = after.calls > before.calls
        || (opener !== "" && agent.fmt.grammarTriggers.some((trigger) => typeof trigger.value === "string" && trigger.value.trim().startsWith(opener)));
      const cut = beginsCall ? null : clauseOf(after.content.slice(reply.cutAt), reply.clauses.length === 0);
      if (!beginsCall && !cut) return false;
      if (!say(reply, pending)) return false;
      reply.cutAt = before.content.length;
      return true;
    } catch (error) {
      trace("policy-failed", { agent: agent.id, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
  // The pool's policy is the meeting's own, on the meeting's own numbers: see `meeting-policy.ts`.
  const policy = meetingPolicy({
    control: { names: VERBS, create: CREATE, read: READ },
    said: (agent) => replyOf(agent.id).clauses.map((clause) => clause.text).join(" "),
    endsStretch,
    handsIn: (agent) => taskOf(agent)?.handingIn ?? false,
    noteFor: (agent) => taskOf(agent)?.unread.shift() ?? null,
  }, report.name);

  /** When each agent wrote its first token, and each call it made: when it went out and when its result came back. */
  const firstTokenAt = new Map<number, number>();
  const calls = new Map<number, { tool: string; out: number; back?: number }[]>();
  const bus = yield* (yield* Events.expect());
  yield* spawn(function* () {
    for (let next = yield* bus.next(); !next.done; next = yield* bus.next()) {
      const event = next.value;
      if (event.type === "agent:produce") {
        if (!firstTokenAt.has(event.agentId)) firstTokenAt.set(event.agentId, Date.now());
      } else if (event.type === "agent:tool_call") {
        calls.set(event.agentId, [...(calls.get(event.agentId) ?? []), { tool: event.tool, out: Date.now() }]);
        did.set(event.agentId, [...(did.get(event.agentId) ?? []), stepOf(event.tool, event.args)]);
        trace("call", { agent: event.agentId, tool: event.tool, args: event.args });
      } else if (event.type === "agent:tool_result") {
        const last = calls.get(event.agentId)?.at(-1);
        if (last) last.back = Date.now();
        const steps = did.get(event.agentId);
        if (steps?.length) steps[steps.length - 1] = `${steps[steps.length - 1]} (${cameBack(event.result)})`;
        trace("result", { agent: event.agentId, tool: event.tool, ms: last ? last.back! - last.out : null, result: event.result.slice(0, 400) });
      }
    }
  });
  // The voice's first clause of a session takes far longer to start sounding than any after it (0.9 s against
  // 0.2 s, measured). So one is made here and heard by nobody, while the person is still saying hello. A voice
  // that cannot be warmed is only a slower first reply.
  yield* spawn(function* () {
    const began = Date.now();
    try {
      const voice = yield* service("speech");
      for (const _ of yield* each(voice.speak("Hello."))) yield* each.next();
      trace("voice-warmed", { ms: Date.now() - began });
    } catch (error) {
      trace("voice-not-warmed", { error: error instanceof Error ? error.message : String(error) });
    }
  });
  // However the meeting ends, the log says that it did: a line missing after a session is a teardown that threw.
  yield* tell({ type: "meeting:open" });
  yield* ensure(function* () {
    trace("ended");
    yield* wire.send({ type: "meeting:closed" });
  });
  // The agent has not picked up yet, and the view is told so: it rings, and the person is not heard, until the
  // agent's first words begin to sound, or its first turn is over with none.
  const openedAt = Date.now();
  let pickedUp = false;
  const pickUp = (how: "greeting" | "nothing said"): void => {
    if (pickedUp) return;
    pickedUp = true;
    trace("picked-up", { how, ms: Date.now() - openedAt });
  };
  yield* tell({ type: "meeting:participant", participant: "agent", doing: "joining" });

  // The stream's record, read for the whole meeting: what the reader is heard to have said is a turn to take, the
  // reader being heard at all while a reply is in hand is a barge-in, and the reader's track ending ends the call.
  // Everything heard since the last turn was taken is ONE turn: a reader who pauses mid-sentence is captioned in
  // pieces, and each piece is not a turn of its own.
  const heardSince: Extract<LiveFact, { type: "heard" }>[] = [];
  const somethingHeard = createQueue<void, void>();
  /** How far the view has sounded the agent's voice, as a count of its samples: what a turn's trace says was heard. */
  let played = 0;
  let bargeIn: ((at: number) => void) | null = null;
  yield* spawn(function* () {
    for (let next = yield* stream.facts.next(); !next.done; next = yield* stream.facts.next()) {
      const fact = next.value;
      if (fact.type === "heard" && (fact.text.trim() || (fact.attachments?.length ?? 0) > 0)) {
        // How sure the listener was that the turn had ended, and how long after its last word it said so: one it
        // was not sure of is said only after a longer quiet.
        const track = stream.tracks.get(fact.track);
        trace("heard", { words: fact.text, ended: fact.ended ?? null, afterLastWordMs: track ? Math.round(Date.now() - (track.startedAt + (fact.endSample / track.sampleRate) * 1000)) : null, ...(fact.attachments ? { handed: fact.attachments.map((root) => root.digest) } : {}) });
        heardSince.push(fact);
        somethingHeard.add();
      } else if (fact.type === "hearing" && fact.text.trim()) bargeIn?.(Date.now());
      else if (fact.type === "played" && fact.track === VOICE) {
        played = fact.sample;
      }
      else if (fact.type === "end" && fact.track === READER) break;
    }
    somethingHeard.close();
  });
  /** What the reader said in a turn that was dropped before any of its reply began to be spoken: it is said
   *  again at the head of the next turn, so the spine never holds a turn nobody answered. */
  let carried = "";

  /** One turn: the agent that answers, each clause kept and spoken in its turn, and the spine fast-forwarded to
   *  what the agent's branch holds when the turn is over or talked over. */
  function* turn(pool: PoolContext, heard: Extract<LiveFact, { type: "heard" }> | null, said: string, n: number): Operation<boolean> {
    const heardAt = Date.now();
    const track = heard ? stream.tracks.get(heard.track) : undefined;
    const spokeUntil = heard && track ? track.startedAt + (heard.endSample / track.sampleRate) * 1000 : heardAt;
    const sequencesBefore = store.available;
    const barged = withResolvers<number>();
    bargeIn = barged.resolve;
    // While the call still rings the agent is joining, whatever it is writing: the ring ends on its first words.
    if (pickedUp) yield* tell({ type: "meeting:participant", participant: "agent", doing: "thinking" });
    const agent: Agent = yield* pool.spawn({ content: said, systemPrompt: "", key: `turn-${n}`, speculative: true });
    const seatedAt = Date.now();
    const reply = replyOf(agent.id);

    // The agent has stopped for good: what is left of its words is its last clause, whole on its fork.
    yield* spawn(function* () {
      yield* pool.waitFor(agent);
      say(reply, written(agent).content.slice(reply.cutAt));
      reply.written = true;
      reply.wake.add();
    });

    /** When the last clause asked for is due to finish sounding, and how many clauses have been kept. */
    let lastPlayEnd = 0, kept = 0;
    /** Each clause in its turn: the voice's first sound before the clause before it is due to end, it is kept, the
     *  agent's branch taking the fork that holds it, and it is spoken. The agent is then stepped again, for the clause
     *  after. The turn is spoken once the last clause is due to have sounded. When a clause is due to end is reckoned
     *  here, from when it was asked for and how long it is: the view says how far it has played only as each piece of
     *  sound ends, which is too late to ask for the next clause in time. */
    function* spokenOut(): Operation<null> {
      for (let i = 0; ; i++) {
        while (i >= reply.clauses.length) { if (reply.written) break; yield* reply.wake.next(); }
        const clause = reply.clauses[i];
        if (!clause) break;
        const wait = lastPlayEnd - VOICE_FIRST_SOUND_MS - Date.now();
        if (wait > 0) yield* sleep(wait);
        try {
          yield* pool.keep(agent);
        } catch (error) {
          // The pool has ended this agent meanwhile: there is nothing left of it to speak.
          if (error instanceof FastForwardRefused) break;
          throw error;
        }
        kept = i + 1;
        if (i === 0) {
          pickUp("greeting");
          yield* tell({ type: "meeting:participant", participant: "agent", doing: "speaking" });
        }
        clause.calledAt = Date.now();
        const spoken = yield* stream.speak(clause.text);
        clause.sentAt = Date.now();
        clause.secs = (spoken.endSample - spoken.startSample) / (stream.tracks.get(spoken.track)?.sampleRate ?? 24_000);
        // It starts sounding once the clause before it has ended, and no sooner than its first sound can reach the view.
        const start = Math.max(lastPlayEnd, Math.min(clause.sentAt, clause.calledAt + VOICE_FIRST_SOUND_MS));
        lastPlayEnd = start + clause.secs * 1000;
      }
      const left = lastPlayEnd - Date.now();
      if (left > 0) yield* sleep(left);
      return null;
    }
    const speaking = yield* spawn(spokenOut);
    const bargedAt = yield* race([barged.operation, speaking]);
    bargeIn = null;
    if (bargedAt !== null) {
      // The reader is talking: nothing more is spoken, what the view still had of the agent's voice is dropped, and
      // the clause written ahead, which the reader never heard begin, is pruned.
      yield* speaking.halt();
      yield* stream.hush();
    }

    let outcome: Record<string, unknown>;
    // A turn still being written is dropped whole when the reader went on talking before any of the reply began
    // to be spoken: what they said is carried into the next one. So is one that says what a sub-agent found,
    // however far it had got: its first words alone are not what was found, and it is said again when there is
    // room to. A turn that has finished writing always joins the conversation.
    const alive = agent.status === "active" || agent.status === "awaiting_tool";
    if (bargedAt !== null && alive && (kept === 0 || heard === null)) {
      run.cancel(agent.id);
      yield* pool.waitFor(agent);
      outcome = { kept: "dropped" };
    } else {
      // The turn is over: the spine takes what the agent's branch holds, which is the turn as it was asked and
      // every clause that was kept. The clause written ahead goes with its fork. A turn that was not talked over
      // keeps once more first: one that ended on its call holds the call and its result on its fork, past its last
      // clause, and they join the conversation with it.
      if (bargedAt === null) {
        try {
          yield* pool.keep(agent);
        } catch (error) {
          if (!(error instanceof FastForwardRefused)) throw error;
        }
      }
      const began = performance.now();
      try {
        const moved = yield* pool.fastForwardSpine(agent);
        outcome = { kept: "fast-forward", ms: +(performance.now() - began).toFixed(2), spineMoved: moved };
      } catch (error) {
        outcome = { kept: false, why: error instanceof Error ? error.message : String(error) };
      }
    }
    replies.delete(agent.id);
    pickUp("nothing said");
    yield* tell({ type: "meeting:participant", participant: "agent", doing: "listening" });

    const ms = (then: number | undefined): number | null => (then ? then - heardAt : null);
    trace("turn", {
      n, agent: agent.id, from: heard ? "reader" : n === 0 ? "greeting" : "work", user: said, result: agent.result, failed: agent.failed,
      barged: bargedAt !== null, bargedMs: ms(bargedAt ?? undefined), clausesKept: kept,
      clauses: reply.clauses.map((clause, i) => ({ text: clause.text, kept: i < kept, calledMs: ms(clause.calledAt), sentMs: ms(clause.sentAt), secs: clause.secs ? +clause.secs.toFixed(2) : null })),
      heardToSecs: +(played / (stream.tracks.get(VOICE)?.sampleRate ?? 24_000)).toFixed(2),
      toolCalls: agent.toolCallCount, tokens: agent.tokenCount,
      heardBehindSpeechMs: Math.round(heardAt - spokeUntil), seatedMs: ms(seatedAt), firstTokenMs: ms(firstTokenAt.get(agent.id)), doneMs: ms(Date.now()),
      calls: (calls.get(agent.id) ?? []).map((call) => ({ tool: call.tool, outMs: ms(call.out), backMs: ms(call.back) })),
      ...outcome, sequencesBefore, sequencesAfter: store.available, cellsUsed: ctx._storeKvPressure().cellsUsed,
    });
    return outcome.kept === "dropped";
  }

  /** A sub-agent has stopped for good: what came of its task waits to be said, unless the task was stopped. */
  function* worked(n: number, final: Agent): Operation<void> {
    const task = delegated.get(n);
    if (!task) return;
    delegated.delete(n);
    const findings = (citedReport.read({ result: final.result }) ?? final.result ?? "").trim();
    // Stopped by the agent that talks, or by the person from the feed: either way it reads as stopped.
    const stopped = task.cancelled || final.failed === "user_cancel";
    record.set(n, { ...record.get(n)!, found: findings });
    if (!task.cancelled) yield* taskIs(n, wordsOf(task), stopped ? "cancelled" : final.failed ? "failed" : "done");
    trace("worked", { task: n, agent: final.id, ms: Date.now() - task.began, cancelled: task.cancelled, failed: final.failed ?? null, toolCalls: final.toolCallCount, findings: findings.slice(0, 300), sequences: store.available });
    // What a cancelled task had done is dropped: the reader asked for something else.
    if (!stopped) found.push({ task: wordsOf(task), findings: findings || "Nothing came of it.", movedOn: readerTurns > task.askedAt });
  }

  const orchestrate: Orchestrator = function* (pool) {
    inPool = pool;
    trace("pool-open", { ms: Date.now() - openedAt });
    // The agent picks up by greeting the person: a turn of the app's own, before anything is heard.
    yield* turn(pool, null, render("meeting.greeting"), 0);
    for (let n = 1; ; n++) {
      // Until the reader has said something or a finding waits to be said, the orchestrator waits on whichever
      // comes first: its wake, or one of the sub-agents at work stopping for good. A sub-agent that stopped while
      // a turn was being spoken is found here at once: waiting on one that is over answers immediately.
      while (heardSince.length === 0 && found.length === 0) {
        const first = yield* race([
          call(function* (): Operation<{ over: boolean } | { n: number; final: Agent }> { return { over: (yield* somethingHeard.next()).done === true }; }),
          ...[...delegated].map(([number, task]) => call(function* (): Operation<{ over: boolean } | { n: number; final: Agent }> {
            return { n: number, final: yield* pool.waitFor(task.agent) };
          })),
        ]);
        if ("final" in first) yield* worked(first.n, first.final);
        else if (first.over) return;
      }
      if (heardSince.length > 0) {
        // The reader first: everything heard since the last turn is one turn, and with it the agent is told what
        // is still being done, so that it can stop a task the reader no longer wants.
        const pieces = heardSince.splice(0);
        readerTurns++;
        const heard = pieces.map((piece) => piece.text.trim()).filter(Boolean).join(" ");
        // What was handed over with it is the run's from now on, and the agent that talks is told what it was.
        const handed = pieces.flatMap((piece) => piece.attachments ?? []);
        if (handed.length > 0) pool.stage(handed);
        for (const root of handed) shared.set(root.digest, root);
        const note = handed.length > 0 ? sharedNote(sources, handed) : "";
        const words = [carried, heard].filter(Boolean).join(" ");
        const said = note && words ? `${note}\n\n${words}` : note || words;
        // Each task still at work, with how long it has been at it and the last step its sub-agent took.
        const running = [...delegated].filter(([, task]) => !task.cancelled && !task.handingIn).map(([number, task]) => ({
          n: number, task: wordsOf(task), seconds: Math.round((Date.now() - task.began) / 1000), last: did.get(task.agent.id)?.at(-1) ?? "",
        }));
        const dropped = yield* turn(pool, pieces[pieces.length - 1]!, running.length > 0 ? render("meeting.turn", { running, said, create: CREATE, update: UPDATE, delete: DELETE }) : said, n);
        carried = dropped ? said : "";
      } else {
        // Nobody is talking and something has come back: the agent says what came of it. Talked over while it was
        // still being written, it waits its turn again.
        const done = found.shift()!;
        if (yield* turn(pool, null, render("meeting.found", { ...done, sourced: SOURCED }), n)) found.unshift(done);
      }
    }
  };

  // What the agent is told a delegated task can reach: each source by the name and the one sentence its ability gives.
  const told = sources.map((source) => ({ name: source.manifest.protocol.name, useWhen: source.manifest.protocol.useWhen }));
  trace("open", { stream: stream.address, tools: tools.map((tool) => tool.name), sources: told.map((source) => source.name), warm: session.trunk !== null, sequences: store.available });
  yield* withSpine(
    { parent: session.trunk ?? undefined, systemPrompt: render("meeting.system", { sources: told, sourced: SOURCED, create: CREATE, read: READ, update: UPDATE, delete: DELETE }), ...(tools.length > 0 ? { tools } : {}), enableThinking: false },
    function* (spine) {
      const pool = yield* agentPool({ parent: spine, tools, ...(WITH_TOOLS ? { terminal: report } : {}), pruneOnReturn: true, enableThinking: false, policy, orchestrate });
      trace("closed", { agents: pool.agents.length, failure: pool.failure?.message ?? null, totalTokens: pool.totalTokens });
    },
  );
}
