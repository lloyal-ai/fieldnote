/**
 * SPIKE (2026-11-29; provisional, not for commit): the policy of a meeting's pool.
 *
 * A meeting is not research. Its pool holds two kinds of agent for as long as the call lasts: the one that talks,
 * whose turns are short and must always be answered, and the sub-agents a task was delegated to, which run for as
 * long as the task takes. A sub-agent is an agent with a caller: it was spawned from inside the talking agent's
 * call. The pool asks its policy about one agent at a time, so this is where the two differ:
 *
 * - **What each may call.** The agent that talks hands work over and asks after it; a sub-agent does the work and
 *   hands it in. A call out of place is answered with a sentence in its result's place, and the turn goes on.
 * - **What a turn that ends on words is.** For the agent that talks it is the answer. For a sub-agent it is never
 *   one: a sub-agent ends on the pool's terminal tool, so words alone send it back once, and after that it is
 *   asked for what it found through that tool, which frees its branch.
 * - **Who gives way when the context runs short.** A sub-agent does, and is asked for what it found: its work is
 *   never lost with it. The agent that talks does not: a reply is a few dozen tokens, and the person is waiting.
 * - **How a reply is written.** The agent that talks is a speculative agent: it waits at the end of each stretch
 *   the meeting will speak, so that what joins the conversation is what was spoken.
 *
 * Its numbers are the meeting's row in `budgets.ts`, and everything it tells an agent is a file of the meeting's own
 * in `prompts/`: `meeting.nudge-*` and `meeting.recovery`.
 */
import { DefaultAgentPolicy, budgetPolicyOpts } from "@lloyal-labs/lloyal-agents";
import type { Agent, ContextPressure, DefaultAgentPolicyOpts, ProduceAction, RecoveryAction } from "@lloyal-labs/lloyal-agents";
import { BUDGETS } from "./budgets.js";
import { prompt, render } from "./prompts.js";

type Produced = Parameters<DefaultAgentPolicy["onProduced"]>;

/** What a meeting tells its policy of itself. */
export interface MeetingRoles {
  /** The tools the agent that talks may call, by name, and the one of them that hands work over. */
  readonly control: { readonly names: readonly string[]; readonly delegate: string };
  /** Whether the token the agent that talks has just sampled begins a new stretch of its reply, so that the
   *  stretch before it is whole and waits to be spoken. */
  endsStretch(agent: Agent, text: string): boolean;
}

/** A reply that is nothing but a note in square brackets: the form of the notes the app writes for the agent. */
const ONLY_A_NOTE = /^\s*\[[^\]]*\]\s*$/;
/** How often one agent is sent back to its turn for an answer that is not one. */
const SENT_BACK_AT_MOST = 2;

/** The agent that talks is spawned by the meeting itself; a sub-agent by a call of that agent's. */
const talks = (agent: Agent): boolean => agent.parent === null;
/** How often this agent has been sent back with a sentence for a turn that made no call: the pool books each
 *  one on the agent's own history, as a nudge that names no tool. */
const sentBack = (agent: Agent): number => agent.toolHistory.filter((entry) => entry.outcome === "nudge" && entry.name === "").length;

export class MeetingPolicy extends DefaultAgentPolicy {
  constructor(opts: DefaultAgentPolicyOpts, private readonly meeting: MeetingRoles) {
    super(opts);
  }

  override onProduced(...[agent, parsed, pressure, config]: Produced): ProduceAction {
    const { control } = this.meeting;
    const call = parsed.toolCalls[0];
    const isControl = call !== undefined && control.names.includes(call.name);
    if (talks(agent)) {
      // Its own calls always go out: it never gives way, so no budget stands between it and handing work over.
      if (call && isControl) return { type: "tool_call", tc: call };
      if (call) return { type: "nudge", message: render("meeting.nudge-not-yours", { tool: call.name, delegate: control.delegate }) };
      // It is handed notes in square brackets and now and then answers with one of its own.
      if (ONLY_A_NOTE.test(parsed.content ?? "") && sentBack(agent) < SENT_BACK_AT_MOST) {
        return { type: "nudge", message: render("meeting.nudge-note", { delegate: control.delegate }) };
      }
      return super.onProduced(agent, parsed, pressure, config);
    }
    const terminal = config.terminalToolName ?? "";
    if (isControl) return { type: "nudge", message: render("meeting.nudge-your-task", { terminal }) };
    if (!call) {
      // Words alone are never a sub-agent's answer. Before it has looked anything up it is sent back once; after
      // that the turn ends, and the pool asks it for what it found through the terminal tool.
      if (agent.toolCallCount === 0 && sentBack(agent) === 0) {
        return { type: "nudge", message: render("meeting.nudge-look-first", { terminal }) };
      }
      return { type: "idle", reason: "free_text_stop" };
    }
    return super.onProduced(agent, parsed, pressure, config);
  }

  /** The agent that talks never gives way to pressure or to a clock; a sub-agent does as the default says. */
  override shouldExit(agent: Agent, pressure: ContextPressure): boolean {
    return talks(agent) ? false : super.shouldExit(agent, pressure);
  }

  /** A sub-agent that is dropped is asked for what it found. A turn of the agent that talks has nothing to hand in. */
  override onRecovery(agent: Agent, pressure: ContextPressure, budgetTokens?: number): RecoveryAction {
    return talks(agent) ? { type: "skip" } : super.onRecovery(agent, pressure, budgetTokens);
  }

  /** Only the agent that talks is spawned speculative, and it waits where the meeting says a stretch ends. */
  shouldWait(agent: Agent, text: string): boolean {
    return talks(agent) && this.meeting.endsStretch(agent, text);
  }
}

/**
 * The policy of a meeting's pool, built in one place: the meeting's row of numbers, what its agents are told, and
 * the rules above. `terminal` is the tool a sub-agent hands in with; the pool binds its own when it opens.
 */
export const meetingPolicy = (meeting: MeetingRoles, terminal: string): MeetingPolicy => new MeetingPolicy(
  budgetPolicyOpts(
    {
      ...BUDGETS.meeting,
      nudge: (input) => render("meeting.nudge-wind-up", input),
      recovery: { prompt: ({ budget }) => prompt("meeting.recovery", { tool: terminal, budget }), ...BUDGETS.meeting.recovery },
    },
    { acceptFreeText: true, terminalToolName: terminal },
  ),
  meeting,
);
