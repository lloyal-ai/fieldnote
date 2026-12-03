/**
 * SPIKE (2026-11-28; provisional, not for commit): a meeting, with everything a person needs on screen.
 *
 * Who is in it and what each is doing, as tiles: the person, the agent they talk to, and each sub-agent at work,
 * which joins the call muted and leaves when it is done, with a short tone each way. Choosing a sub-agent opens its feed: the steps of its
 * work and what it found. Then a mute for the person, and what was said, by whom. The layout is a stand-in for the
 * meeting client: what is here is the information, drawn from what the harness and its agents already say.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { useProjection, useSend } from "@lloyal-labs/ui";
import type { Listening } from "@lloyal-labs/ui";
import type { Command } from "../../protocol.js";
import { selectMeeting, type MeetingAgent, type MeetingView } from "../select.js";
import { useJoinAndLeaveTones, useRingback } from "../call-tones.js";
import { color, font, inquiryColor, radius } from "../theme.js";

const NAMES: Record<string, string> = { user: "You", agent: "Fieldnote" };
const DOING: Record<MeetingView["agent"], string> = { joining: "Ringing", listening: "Listening", thinking: "Thinking", speaking: "Speaking" };
const nameOf = (agent: MeetingAgent): string => `Sub-agent ${agent.task}`;
/** The sub-agents on the call: the ones still at work. */
const atWork = (meeting: MeetingView): MeetingAgent[] => meeting.agents.filter((agent) => agent.live);

/** The meeting in hand, or nothing when no meeting is on. */
export function Meeting({ call }: { call: Listening }): ReactElement | null {
  const meeting = useProjection(selectMeeting);
  /** The sub-agent whose feed is open, by its task. */
  const [open, setOpen] = useState<number | null>(null);
  // The call rings until the agent has picked up, and nobody is heard while it does: the person's microphone is
  // let through at that moment, as it is on any call.
  const ringing = meeting?.ringing ?? false;
  const { mute } = call;
  useEffect(() => { mute(ringing); }, [ringing, mute]);
  useRingback(ringing);
  // A sub-agent joining the call or leaving it is heard, as on any call.
  useJoinAndLeaveTones(meeting ? atWork(meeting).map((agent) => agent.task) : null);
  if (!meeting) return null;
  // What the person is saying now, before it is a turn: their caption still being heard.
  const saying = call.captions.filter((caption) => caption.participant === "user").at(-1);
  const speaking = saying !== undefined && !saying.final && !call.muted;
  const working = atWork(meeting);
  const left = meeting.agents.filter((agent) => !agent.live);
  const shown = meeting.agents.find((agent) => agent.task === open);
  const toggle = (task: number): void => setOpen((was) => (was === task ? null : task));
  return (
    <section style={S.meeting} aria-label="meeting">
      <div style={S.tiles}>
        <Tile name={NAMES.user!} doing={ringing ? "Calling" : call.muted ? "Muted" : speaking ? "Speaking" : "Listening"} lit={speaking} level={call.muted ? undefined : call.level} muted={!ringing && call.muted} />
        <Tile name={NAMES.agent!} doing={DOING[meeting.agent]} lit={meeting.agent === "speaking"} busy={meeting.agent === "thinking" || ringing} />
        {working.map((agent) => (
          <Tile
            key={agent.task} name={nameOf(agent)} doing={agent.verb} busy muted tint={inquiryColor(agent.task - 1)}
            chosen={open === agent.task} onChoose={() => toggle(agent.task)}
          />
        ))}
      </div>
      <div style={S.bar}>
        <button type="button" style={{ ...S.control, ...(!ringing && call.muted ? S.controlOn : null), ...(ringing ? S.controlOff : null) }} aria-pressed={!ringing && call.muted} disabled={ringing} onClick={() => call.mute(!call.muted)}>
          <Mic off={!ringing && call.muted} /> {!ringing && call.muted ? "Unmute" : "Mute"}
        </button>
      </div>
      {shown && <Feed agent={shown} />}
      {left.length > 0 && (
        <div style={S.block}>
          <h3 style={S.heading}>Left the call</h3>
          <div style={S.leftList}>
            {left.map((agent) => (
              <button key={agent.task} type="button" style={{ ...S.leftChip, ...(open === agent.task ? S.chosen : null) }} onClick={() => toggle(agent.task)}>
                <b style={{ color: inquiryColor(agent.task - 1) }}>{nameOf(agent)}</b> {agent.verb}
              </button>
            ))}
          </div>
        </div>
      )}
      <Said captions={call.captions} waiting={ringing ? "Ringing…" : "Listening…"} />
    </section>
  );
}

/** A microphone, struck through when it is off. */
function Mic({ off }: { off: boolean }): ReactElement {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
      {off && <path d="M2 2l12 12" />}
    </svg>
  );
}

/** One participant: its name, what it is doing now, a ring while it speaks, and a struck microphone when it is
 *  not heard. A tile that can be chosen opens what stands behind it. */
function Tile({ name, doing, lit = false, busy = false, muted = false, chosen = false, level, tint, onChoose }: {
  name: string; doing: string; lit?: boolean; busy?: boolean; muted?: boolean; chosen?: boolean; level?: number; tint?: string; onChoose?: () => void;
}): ReactElement {
  return (
    <div
      style={{ ...S.tile, ...(lit ? S.lit : null), ...(chosen ? S.chosen : null), ...(onChoose ? S.choosable : null) }}
      {...(onChoose ? { role: "button", tabIndex: 0, title: "Show what it is doing", onClick: onChoose, onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") onChoose(); } } : {})}
    >
      <span style={{ ...S.avatar, background: tint ?? color.ink }}>{name.slice(0, 1)}</span>
      <span style={S.who}>{name}{muted && <span style={S.mutedMark} title="muted"><Mic off /></span>}</span>
      <span style={S.doing}>
        {busy && <span className="fn-lamp" style={S.lamp} />}
        {level !== undefined && <span style={{ ...S.lamp, opacity: 0.25 + 0.75 * Math.min(1, level * 4) }} />}
        {doing}
      </span>
    </div>
  );
}

/** A sub-agent's feed: what it was asked, each step of its work, where it stands and what it found. While it
 *  works it can be stopped from here, as an inquiry can. */
function Feed({ agent }: { agent: MeetingAgent }): ReactElement {
  const send = useSend<Command>();
  return (
    <div style={{ ...S.row, ...(agent.live ? null : S.settled) }}>
      <div style={S.rowHead}>
        {agent.live && <span className="fn-lamp" style={S.lamp} />}
        <span style={{ ...S.agent, color: inquiryColor(agent.task - 1) }}>{nameOf(agent)}</span>
        <span style={S.task}>{agent.words}</span>
        <span style={{ ...S.state, ...(agent.state === "failed" ? S.failed : null) }}>{agent.verb}</span>
        {agent.live && agent.id !== null && (
          <button type="button" style={S.stop} title="Stop this sub-agent" onClick={() => send({ type: "cancel_agent", agentId: agent.id! })}>
            <i style={S.stopGlyph} />
          </button>
        )}
      </div>
      {agent.steps.length > 0
        ? <ol style={S.steps}>{agent.steps.map((step, i) => <li key={i} style={S.step}>{step}</li>)}</ol>
        : <p style={S.quiet}>Nothing looked up yet.</p>}
      {agent.found !== null && <p style={S.found}>{agent.found}</p>}
    </div>
  );
}

/** What was said on the call, by whom, newest last: what is still being said is dim until it stands. Follows the
 *  tail. */
function Said({ captions, waiting }: { captions: Listening["captions"]; waiting: string }): ReactElement {
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = pane.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [captions]);
  return (
    <div ref={pane} style={S.said} aria-live="polite">
      {captions.length === 0 && <p style={S.quiet}>{waiting}</p>}
      {captions.map((caption) => (
        <p key={caption.id} style={{ ...S.line, ...(caption.final ? null : S.quiet) }}><b style={S.speaker}>{NAMES[caption.participant] ?? caption.participant}</b>{caption.text}</p>
      ))}
    </div>
  );
}

const S: Record<string, CSSProperties> = {
  meeting: {
    display: "flex", flexDirection: "column", gap: 14, margin: "-24px 26px 28px", padding: 16,
    background: color.card, border: `1px solid ${color.line}`, borderRadius: radius.card, font: `13px/1.5 ${font.ui}`, color: color.ink,
  },
  tiles: { display: "flex", flexWrap: "wrap", gap: 10 },
  tile: {
    display: "grid", gridTemplateColumns: "auto 1fr", columnGap: 10, alignItems: "center", flex: "1 1 180px", minWidth: 0,
    padding: "10px 12px", background: color.card2, border: `2px solid ${color.line}`, borderRadius: radius.card,
  },
  lit: { borderColor: color.ember },
  chosen: { borderColor: color.ink },
  choosable: { cursor: "pointer" },
  mutedMark: { marginLeft: 6, color: color.dim, verticalAlign: "-2px", display: "inline-block" },
  bar: { display: "flex", gap: 8 },
  control: {
    display: "inline-flex", alignItems: "center", gap: 6, font: `600 12.5px ${font.ui}`, background: color.card, color: color.ink,
    border: `1px solid ${color.line}`, borderRadius: radius.control, padding: "6px 12px", cursor: "pointer",
  },
  controlOn: { background: color.ink, color: color.ground, borderColor: color.ink },
  controlOff: { opacity: 0.45, cursor: "default" },
  leftList: { display: "flex", flexWrap: "wrap", gap: 6 },
  leftChip: {
    font: `12px ${font.ui}`, color: color.dim, background: color.card2, border: `2px solid ${color.line}`,
    borderRadius: radius.pill, padding: "3px 10px", cursor: "pointer",
  },
  avatar: {
    gridRow: "1 / span 2", width: 34, height: 34, borderRadius: "50%", display: "grid", placeItems: "center",
    color: color.ground, font: `700 14px ${font.ui}`,
  },
  who: { fontWeight: 700, letterSpacing: "-.01em" },
  doing: { display: "flex", alignItems: "center", gap: 6, color: color.dim, fontSize: 12, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  lamp: { width: 7, height: 7, borderRadius: "50%", background: color.ember, flex: "none" },
  block: { display: "flex", flexDirection: "column", gap: 6 },
  heading: { margin: 0, font: `600 11px ${font.ui}`, letterSpacing: ".06em", textTransform: "uppercase", color: color.dim },
  row: { padding: "9px 12px", background: color.card2, border: `1px solid ${color.line}`, borderRadius: radius.card },
  settled: { opacity: 0.7 },
  rowHead: { display: "flex", alignItems: "center", gap: 9 },
  agent: { fontWeight: 700, flex: "none" },
  task: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  state: { color: color.dim, fontSize: 12, flex: "none", maxWidth: "45%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  failed: { color: color.danger },
  stop: {
    width: 22, height: 22, borderRadius: 7, border: `1px solid ${color.line}`, background: color.card,
    display: "grid", placeItems: "center", cursor: "pointer", flex: "none",
  },
  stopGlyph: { width: 8, height: 8, background: color.dim, borderRadius: 2, display: "block" },
  steps: { margin: "6px 0 0", padding: "0 0 0 18px", color: color.dim, fontSize: 12 },
  step: { margin: 0 },
  found: { margin: "8px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 132, overflowY: "auto" },
  said: { maxHeight: 180, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4, fontSize: 14 },
  line: { margin: 0 },
  speaker: { marginRight: 8 },
  quiet: { color: color.dim, margin: 0 },
};
