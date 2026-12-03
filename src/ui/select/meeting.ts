/** SPIKE (2026-11-28; provisional, not for commit): a meeting in the person's language. Who is in it and what each
 *  is doing, every agent a task was delegated to with the steps of its work, and what was said. */
import type { AgentRuntime, AppState } from "../state.js";
import type { MeetingDoing, MeetingTaskState } from "../../protocol.js";
import { doing, resultMeta, timelineOf } from "./inquiry.js";

/** An agent a task was delegated to, as the feed shows it. */
export interface MeetingAgent {
  /** The number the task was delegated under: the agent's name in the meeting is "Agent <task>". */
  task: number;
  /** The agent's id once it has a seat; null while it waits for one. */
  id: number | null;
  /** What it was asked to do. */
  words: string;
  state: MeetingTaskState;
  /** Whether it is still at work. */
  live: boolean;
  /** What it is doing now, in one line. */
  verb: string;
  /** Each search and each page it read, in order. */
  steps: string[];
  /** What it handed back; null until it has. */
  found: string | null;
}

export interface MeetingView {
  /** What the agent the person talks to is doing now. */
  agent: MeetingDoing;
  /** Whether the call is still ringing: the meeting has said its agent is joining, and nothing else of it since. */
  ringing: boolean;
  agents: MeetingAgent[];
}

const ENDED: Record<Exclude<MeetingTaskState, "delegated">, string> = { done: "done", cancelled: "stopped", failed: "could not finish" };

/** One line for what an agent at work is doing: the call it has out, else the last thing that came back, else
 *  that it is writing or getting started. */
function workingVerb(a: AgentRuntime): string {
  const timeline = timelineOf(a);
  const last = timeline[timeline.length - 1];
  if (last?.kind === "tool_call" && a.pendingToolCallId === last.id) return `${doing(last.tool)} ${last.argsSummary}`.trim();
  if (last?.kind === "think" && last.body.trim()) return "writing up what it found";
  if (last?.kind === "tool_result") return resultMeta(last);
  return "getting started";
}

const stepsOf = (a: AgentRuntime): string[] =>
  timelineOf(a).flatMap((item) =>
    item.kind === "tool_call" ? [`${doing(item.tool)} ${item.argsSummary}`.trim()]
    : item.kind === "tool_result" ? [resultMeta(item)]
    : []);

const foundBy = (a: AgentRuntime): string | null => {
  const report = [...timelineOf(a)].reverse().find((item) => item.kind === "report");
  return report?.kind === "report" && report.body.trim() ? report.body.trim() : null;
};

/** The meeting in hand; null when none is on. */
export const selectMeeting = (app: AppState): MeetingView | null => {
  const meeting = app.session.meeting;
  if (!meeting) return null;
  // The agent on a task is the last one spawned for it: a healed agent is a new agent on the same task.
  const onTask = new Map<number, AgentRuntime>();
  for (const a of meeting.roster.agents.values()) if (a.taskIndex !== null) onTask.set(a.taskIndex, a);
  const agents = Object.entries(meeting.tasks).map(([number, task]): MeetingAgent => {
    const n = Number(number), a = onTask.get(n);
    const live = task.state === "delegated";
    return {
      task: n, id: a?.id ?? null, words: task.words, state: task.state, live,
      verb: live ? (a ? workingVerb(a) : "waiting for room") : ENDED[task.state as Exclude<MeetingTaskState, "delegated">],
      steps: a ? stepsOf(a) : [],
      found: a && task.state === "done" ? foundBy(a) : null,
    };
  });
  const agent = meeting.doing.agent ?? "listening";
  return { agent, ringing: agent === "joining", agents };
};
