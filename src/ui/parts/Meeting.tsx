/**
 * a call, taking the canvas the way a meeting client does.
 *
 * Who is on it: the person, with their camera; the agent they talk to; and each sub-agent at work, which joins
 * muted and leaves when it is done, with a short tone each way. The agent is shown large with the others in a strip
 * above it, or everyone alike in a gallery. The toolbar mutes the person, turns their camera on and off, opens the
 * participants (with each sub-agent's work and what it found) or the chat (what was said, and a composer with this
 * app's attachments) in a panel docked at the right, and ends the call. M mutes and unmutes, V turns the camera on
 * and off, C and P open and close the chat and the participants, Escape closes the panel, and holding Space while
 * muted lets the person talk until they let go. A screen reader is told who picked up, when the person is muted or
 * heard, who joins and leaves, and who wrote in the chat. The parts are the meeting client's; this file says what
 * this app puts in them.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { useProjection, useSend } from "@lloyal-labs/ui";
import type { Listening } from "@lloyal-labs/ui";
import type { Command } from "../../protocol.js";
import { selectMeeting, type MeetingAgent, type MeetingView } from "../select.js";
import { AttachButton, AttachmentTray, admittedRoots, dropTarget, useAttachments } from "./attachments.js";
import { FigureStrip } from "./Figures.js";
import { Prose } from "./Prose.js";
import { QuestionField } from "./QuestionField.js";
import { useJoinAndLeaveTones, useRingback } from "../call-tones.js";
import { font, inquiryColor } from "../theme.js";
import { clock, useElapsed } from "./Call.js";
import {
  BarButton, CallFrame, CameraIcon, ChatIcon, ChatMessage, LeaveButton, MicIcon, PeopleIcon, ShareIcon, SidePanel, Stage,
  Toolbar, TopStrip, ViewSwitch, VoiceOrb, byFirstSeen, captionLines, panelStyle as P, sharedDigests, useAnnouncement, useCallKeys, useCamera,
  type CaptionLine, type Participant, type StageView,
} from "./meeting-client.js";

/** Who each participant the stream names is, on screen. */
const NAMES: Record<string, string> = { user: "You", agent: "Fieldnote" };
const nameOf = (participant: string): string => NAMES[participant] ?? participant;
const DOING: Record<MeetingView["agent"], string> = { joining: "Ringing", listening: "Listening", thinking: "Thinking", speaking: "Speaking" };
/** The track the agent speaks on. */
const VOICE = "agent";
/** How much of the person's voice the agent's orb shows while it listens: enough to see they are heard, less than
 *  its own voice. */
const HEARD_SHARE = 0.25;
const subAgentName = (agent: MeetingAgent): string => `Sub-agent ${agent.task}`;
/** The sub-agents on the call: the ones still at work. */
const atWork = (meeting: MeetingView): MeetingAgent[] => meeting.agents.filter((agent) => agent.live);

/** What a sub-agent handed in, as the chat shows it: its notes, with their sources, as that participant's message. */
interface HandedIn { id: string; who: string; notes: string }
const handedIn = (meeting: MeetingView | null): HandedIn[] =>
  (meeting?.agents ?? []).flatMap((agent) => (agent.found ? [{ id: `report-${agent.task}`, who: subAgentName(agent), notes: agent.found }] : []));

/** What the panel docked at the right holds, when it is open: who is on the call (one sub-agent open, perhaps),
 *  or the chat. */
type Panel = { of: "people"; task: number | null } | { of: "chat" };

/** The call, from its first moment to its last. */
export function Meeting({ call }: { call: Listening }): ReactElement {
  const meeting = useProjection(selectMeeting);
  const send = useSend<Command>();
  const [view, setView] = useState<StageView>("speaker");
  const [panel, setPanel] = useState<Panel | null>(null);
  // The camera is on when a call starts, as on any call.
  const [cameraOn, setCameraOn] = useState(true);
  const camera = useCamera(cameraOn);
  const elapsed = useElapsed(true);

  // The call rings until the agent has picked up, and nobody is heard while it does: the person's microphone is
  // let through at that moment, as it is on any call.
  const ringing = meeting?.ringing ?? false;
  const { mute } = call;
  useEffect(() => { mute(ringing, "ringing"); }, [ringing, mute]);
  useRingback(ringing);
  // A sub-agent joining the call or leaving it is heard, as on any call.
  const working = meeting ? atWork(meeting) : [];
  useJoinAndLeaveTones(meeting ? working.map((agent) => agent.task) : null);

  // What the person is saying now, before it is a turn: their caption still being heard.
  const saying = call.captions.filter((caption) => caption.participant === "user").at(-1);
  const youSpeak = saying !== undefined && !saying.final && !call.muted;
  // Until the harness says the call is a meeting, its agent is being called; a call that never becomes one is the
  // person alone with their captions.
  const withAgent = meeting !== null || call.phase === "starting";
  const choose = (task: number): void => setPanel((was) => (was?.of === "people" && was.task === task ? null : { of: "people", task }));
  const toggle = (of: Panel["of"]): void => setPanel((was) => (was?.of === of ? null : of === "people" ? { of, task: null } : { of }));

  const agentDoing = meeting?.agent ?? "joining";
  // The agent's orb follows its own voice as it sounds here, and the person's, a little, while it listens.
  const agentLevel = (): number => Math.max(call.voiceLevel(VOICE), agentDoing === "listening" ? call.level * HEARD_SHARE : 0);

  const participants: Participant[] = [
    ...(withAgent ? [{
      key: "agent", name: nameOf("agent"), avatar: <VoiceOrb doing={agentDoing} level={agentLevel} />,
      doing: meeting ? DOING[meeting.agent] : "Calling",
      speaking: meeting?.agent === "speaking", busy: meeting === null || meeting.agent === "thinking" || ringing,
    }] : []),
    {
      key: "user", name: nameOf("user"), avatar: <Initial letter="Y" tint={YOU} />,
      video: cameraOn ? camera.stream : null, mirrored: true, speaking: youSpeak, muted: !ringing && call.muted,
    },
    ...working.map((agent): Participant => ({
      key: `task-${agent.task}`, name: subAgentName(agent), avatar: <Initial letter="S" tint={inquiryColor(agent.task - 1)} />,
      doing: agent.verb, muted: true, busy: true, onChoose: () => choose(agent.task), chosen: panel?.of === "people" && panel.task === agent.task,
    })),
  ];
  const lines = captionLines(call.captions);
  const notes = handedIn(meeting);
  // When each message was first seen, kept here for the whole call, so the chat shows them in the order they came
  // however often it is opened and shut.
  const seenAt = useFirstSeen([...lines.map((line) => line.id), ...notes.map((note) => note.id)]);
  // Messages that came while the chat is shut are counted on its button, as a meeting client counts unread ones.
  const unread = useUnread(lines.length + notes.length, panel?.of === "chat");
  const status = ringing ? "Ringing…" : call.phase === "starting" || !meeting ? "Connecting…" : `On a call · ${clock(elapsed)}`;
  // What the toolbar shows: nobody is muted while the call rings, since nobody is heard yet.
  const muted = !ringing && call.muted;
  const cameraLocked = camera.refused !== null && cameraOn;

  // The call's keys do what the toolbar's buttons do, and Space held while muted lets the person talk until they let
  // go. Nothing is done while the call rings that the toolbar would not do.
  const talking = useRef(false);
  useCallKeys({
    mute: () => { if (!ringing) call.mute(!call.muted, "shortcut"); },
    video: () => { if (!cameraLocked) setCameraOn((on) => !on); },
    chat: () => toggle("chat"),
    people: () => toggle("people"),
    close: () => setPanel(null),
    talk: (down) => {
      if (down && !ringing && call.muted) { talking.current = true; call.mute(false, "hold"); }
      if (!down && talking.current) { talking.current = false; call.mute(true, "hold"); }
    },
  });
  const announced = useAnnouncement({
    connected: meeting !== null && !ringing,
    muted,
    cameraOn,
    present: working.map(subAgentName),
    messages: notes.map((note) => ({ id: note.id, who: note.who })),
  });

  return (
    <CallFrame
      announce={announced}
      top={<TopStrip left={<>{(ringing || !meeting) && <span className="fn-lamp" style={P.lamp} />}{status}</>} right={<ViewSwitch view={view} onView={setView} />} />}
      stage={
        <Stage participants={participants} view={view} featured={withAgent ? "agent" : "user"} />
      }
      toolbar={
        <Toolbar
          own={<>
            <BarButton
              icon={<MicIcon off={muted} size={18} />} label={muted ? "Unmute" : "Mute"} shortcut="M"
              title={muted ? "Unmute (M) · Hold Space to talk" : undefined}
              disabled={ringing} onPress={() => call.mute(!call.muted, "button")}
            />
            <BarButton
              icon={<CameraIcon off={!cameraOn || camera.stream === null} />} label={cameraOn ? "Stop Video" : "Start Video"} shortcut="V"
              disabled={cameraLocked} title={camera.refused ?? undefined} onPress={() => setCameraOn((on) => !on)}
            />
          </>}
          call={<>
            <BarButton
              icon={<PeopleIcon />} label="Participants" badge={participants.length} shortcut="P" name={`Participants, ${participants.length}`}
              on={panel?.of === "people"} onPress={() => toggle("people")}
            />
            <BarButton
              icon={<ChatIcon />} label="Chat" badge={unread} shortcut="C" name={unread > 0 ? `Chat, ${unread} unread` : undefined}
              on={panel?.of === "chat"} onPress={() => toggle("chat")}
            />
            <BarButton icon={<ShareIcon />} label="Share Screen" disabled title="Sharing your screen comes next" />
          </>}
          leave={<LeaveButton label={`End · ${clock(elapsed)}`} name="End call" title="End the call" onPress={call.stop} />}
        />
      }
      panel={panel?.of === "people" ? (
        <SidePanel title="Participants" onClose={() => setPanel(null)}>
          <People meeting={meeting} call={call} withAgent={withAgent} open={panel.task} onOpen={choose} onStop={(id) => send({ type: "cancel_agent", agentId: id })} />
        </SidePanel>
      ) : panel?.of === "chat" ? (
        <SidePanel title="Meeting chat" onClose={() => setPanel(null)} footer={<ChatComposer call={call} />}>
          <Chat lines={lines} notes={notes} seenAt={seenAt} />
        </SidePanel>
      ) : undefined}
    />
  );
}

/** Who is on the call, and who has left it: the person, the agent, and each sub-agent with what it is doing. One
 *  that is chosen opens to show its task, each step of its work and what it found; one at work can be stopped. */
function People({ meeting, call, withAgent, open, onOpen, onStop }: {
  meeting: MeetingView | null;
  call: Listening;
  withAgent: boolean;
  open: number | null;
  onOpen: (task: number) => void;
  onStop: (agentId: number) => void;
}): ReactElement {
  const working = meeting ? atWork(meeting) : [];
  const left = meeting ? meeting.agents.filter((agent) => !agent.live) : [];
  return (
    <>
      <div style={P.row}>
        <div style={P.rowHead}>
          <span style={{ ...P.avatar(22), background: YOU }}><Letter letter="Y" size={11} /></span>
          <span style={P.name}>{nameOf("user")}</span>
          <span style={P.quiet}>{call.muted ? "muted" : "on the call"}</span>
        </div>
      </div>
      {withAgent && (
        <div style={P.row}>
          <div style={P.rowHead}>
            <span style={{ ...P.avatar(22), background: ACCENT }}><Mark size={10} /></span>
            <span style={P.name}>{nameOf("agent")}</span>
            <span style={P.quiet}>{meeting ? DOING[meeting.agent].toLowerCase() : "calling"}</span>
          </div>
        </div>
      )}
      {working.map((agent) => <AgentRow key={agent.task} agent={agent} open={open === agent.task} onOpen={onOpen} onStop={onStop} />)}
      {left.length > 0 && <h3 style={P.heading}>Left the call</h3>}
      {left.map((agent) => <AgentRow key={agent.task} agent={agent} open={open === agent.task} onOpen={onOpen} onStop={onStop} />)}
    </>
  );
}

/** A sub-agent in the panel: its name, where it stands, and, opened, its task, its steps and what it found. */
function AgentRow({ agent, open, onOpen, onStop }: {
  agent: MeetingAgent;
  open: boolean;
  onOpen: (task: number) => void;
  onStop: (agentId: number) => void;
}): ReactElement {
  return (
    <div style={{ ...P.row, ...(agent.live ? null : SETTLED) }}>
      <div style={{ ...P.rowHead, cursor: "pointer" }} role="button" tabIndex={0} onClick={() => onOpen(agent.task)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onOpen(agent.task); }}>
        <span style={{ ...P.avatar(22), background: inquiryColor(agent.task - 1) }}><Letter letter="S" size={11} /></span>
        <span style={P.name}>{subAgentName(agent)}</span>
        {agent.live && <span className="fn-lamp" style={P.lamp} />}
        <span style={P.quiet}>{agent.verb}</span>
        <span style={{ flex: 1 }} />
        {agent.live && agent.id !== null && (
          <button type="button" style={P.button} title="Stop this sub-agent" aria-label={`Stop ${subAgentName(agent)}`} onClick={(e) => { e.stopPropagation(); onStop(agent.id!); }}>Stop</button>
        )}
      </div>
      {open && (
        <>
          <p style={P.text}>{agent.words}</p>
          {agent.steps.length > 0
            ? <ol style={STEPS}>{agent.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
            : <p style={P.quiet}>Nothing looked up yet.</p>}
          {agent.found !== null && <p style={{ ...P.text, ...FOUND }}>{agent.found}</p>}
        </>
      )}
    </div>
  );
}

/** The call's chat: what was said on it, typed or aloud, one message for each stretch one participant said, by whom
 *  and when, with what they handed over; and what each sub-agent handed in, its notes as its own message with their
 *  sources. In the order each first appeared, newest last; it follows the end. */
function Chat({ lines, notes, seenAt }: { lines: readonly CaptionLine[]; notes: readonly HandedIn[]; seenAt: (id: string) => number }): ReactElement {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [lines, notes]);
  const messages = byFirstSeen([...lines.map((line) => ({ id: line.id, line })), ...notes.map((note) => ({ id: note.id, note }))], seenAt);
  // A sub-agent's notes cite what was handed over on the call, which is not the brief's: they resolve against it.
  const scope = sharedDigests(lines).join("\n");
  return (
    <>
      {messages.length === 0 && <p style={P.quiet}>Nothing has been said yet.</p>}
      {messages.map((message) => ("line" in message ? (
        <ChatMessage key={message.id} who={nameOf(message.line.participant)} at={clockAt(seenAt(message.id))} saying={!message.line.final}>
          {message.line.text && <span>{message.line.text}</span>}
          {message.line.attachments && <FigureStrip digests={message.line.attachments.map((root) => root.digest)} />}
        </ChatMessage>
      ) : (
        <ChatMessage key={message.id} who={message.note.who} at={clockAt(seenAt(message.id))}>
          <Prose markdown={message.note.notes} scope={scope} />
        </ChatMessage>
      )))}
      <div ref={end} />
    </>
  );
}

/** Writing into the call's chat: the field and this app's attachments, by the same paths the composer takes a file.
 *  What is sent is heard on the call as if it had been said, with what was attached. A refused attachment is not
 *  dropped from the message: it is removed, or attached again, before sending. */
function ChatComposer({ call }: { call: Listening }): ReactElement {
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const attachments = useAttachments();
  const roots = admittedRoots(attachments.items);
  const ready = !attachments.uploading && (draft.trim() !== "" || roots.length > 0);
  const send = (): void => {
    if (!ready) return;
    if (attachments.items.some((a) => a.status === "failed")) {
      attachments.fail("Remove the attachment that was refused, or attach it again.");
      return;
    }
    call.write(draft.trim(), roots);
    setDraft("");
    attachments.clear();
    field.current?.focus();
  };
  return (
    <div style={{ ...CHAT.composer, ...(attachments.dragging ? dropTarget : null) }} {...attachments.dropZone}>
      <AttachmentTray attachments={attachments} />
      <div style={CHAT.row}>
        <AttachButton attachments={attachments} />
        <QuestionField
          ref={field} value={draft} style={CHAT.field}
          onChange={(e) => setDraft(e.target.value)} onPaste={attachments.onPaste}
          onSend={send}
          placeholder={attachments.uploading ? "Attaching… write meanwhile" : "Type a message…"}
        />
        <button type="button" style={{ ...CHAT.send, ...(ready ? null : CHAT.off) }} disabled={!ready} onClick={send} title="Send" aria-label="Send">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 19V5" /><path d="M5 12l7-7 7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}

/** How many lines there are that were said while the chat was shut: none while it is open. */
function useUnread(count: number, open: boolean): number {
  const [seen, setSeen] = useState(count);
  useEffect(() => { if (open) setSeen(count); }, [open, count]);
  return open ? 0 : Math.max(0, count - seen);
}

/** When each of these was first seen here. */
function useFirstSeen(ids: readonly string[]): (id: string) => number {
  const seen = useRef(new Map<string, number>());
  for (const id of ids) if (!seen.current.has(id)) seen.current.set(id, Date.now());
  return (id) => seen.current.get(id) ?? Date.now();
}
/** A moment as a clock reads it. */
const clockAt = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** This app's mark, as the agent's picture: the wordmark's notation on the theme's accent. */
function Mark({ size = 26 }: { size?: number }): ReactElement {
  return (
    <span style={{ ...P.avatar(size * 2.8), background: ACCENT, color: ON_TINT, font: `italic 400 ${size}px/1 ${font.math}` }}>
      <span style={{ whiteSpace: "nowrap" }}>f<span style={{ fontStyle: "normal" }}>(</span>n<span style={{ fontStyle: "normal" }}>)</span></span>
    </span>
  );
}

/** A participant's initial on a disc of its colour. */
function Initial({ letter, tint }: { letter: string; tint: string }): ReactElement {
  return <span style={{ ...P.avatar(72), background: tint }}><Letter letter={letter} size={30} /></span>;
}
function Letter({ letter, size }: { letter: string; size: number }): ReactElement {
  return <span style={{ color: ON_TINT, font: `600 ${size}px/1 ${font.ui}` }}>{letter}</span>;
}

/** The theme's colours this app's own pictures are drawn in: the accent, a disc for the person, and the light text
 *  on both. */
const ACCENT = "var(--harness-accent)";
const YOU = "color-mix(in srgb, var(--harness-bg) 24%, var(--harness-fg))";
const ON_TINT = "var(--harness-bg)";
const SETTLED: CSSProperties = { opacity: 0.7 };
const STEPS: CSSProperties = { margin: "2px 0 0", padding: "0 0 0 18px", fontSize: 12, opacity: 0.8 };
const FOUND: CSSProperties = { maxHeight: 160, overflowY: "auto", fontSize: 12.5 };
/** The chat's composer, in the page's colours as the panel is. */
const CHAT: Record<string, CSSProperties> = {
  composer: { display: "flex", flexDirection: "column", gap: 8 },
  row: { display: "flex", alignItems: "flex-end", gap: 6 },
  field: { flex: 1, minWidth: 0, font: "inherit", fontSize: 14, color: "var(--harness-fg)" },
  send: {
    width: 30, height: 30, borderRadius: 8, border: 0, flex: "none", display: "grid", placeItems: "center",
    background: "var(--harness-accent)", color: "var(--harness-bg)", cursor: "pointer",
  },
  off: { opacity: 0.45, cursor: "default" },
};
