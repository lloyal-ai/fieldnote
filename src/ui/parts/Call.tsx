/**
 * A call: the microphone open, and what is said shown as it is heard.
 *
 * The control sits in the run bar; the captions sit under it while a call is on. Both read the one listening the
 * platform keeps for the view, so they agree without passing anything between them.
 */
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import { useListening, useProjection } from "@lloyal-labs/ui";
import type { Listening } from "@lloyal-labs/ui";
import pcmWorkletUrl from "@lloyal-labs/ui/pcm-worklet?url&no-inline";
import { selectMeeting } from "../select.js";
import { useEndedTone } from "../call-tones.js";   // SPIKE
import { color, font, radius } from "../theme.js";
import { Meeting } from "./Meeting.js";   // SPIKE: the meeting, where the harness runs one

/** The view's call. */
export const useCall = (): Listening => useListening({ workletUrl: pcmWorkletUrl });

/** Whether a call is on: the microphone is open or opening. */
export const onCall = ({ phase }: Pick<Listening, "phase">): boolean => phase === "starting" || phase === "listening";

const clock = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/** How long the call has been on, counted here: the listening only says that it is. */
function useElapsed(running: boolean): number {
  const [span, setSpan] = useState({ since: 0, now: 0 });
  useEffect(() => {
    if (!running) return undefined;
    const since = Date.now();
    setSpan({ since, now: since });
    const tick = setInterval(() => setSpan({ since, now: Date.now() }), 1000);
    return () => clearInterval(tick);
  }, [running]);
  return running ? span.now - span.since : 0;
}

/** Call, and End while a call is on. Absent where the harness does not hear; off while a run is in flight. */
export function CallControl({ busy }: { busy: boolean }): ReactElement | null {
  const call = useCall();
  const calling = onCall(call);
  const elapsed = useElapsed(calling);
  // SPIKE: a call that ends says so with a short tone, however it ended.
  useEndedTone(calling);
  if (call.enabled === false) return null;
  if (calling) {
    return (
      <button type="button" style={S.end} title="end the call" onClick={call.stop}>
        End · {clock(elapsed)}
      </button>
    );
  }
  const off = !call.available || busy;
  return (
    <button
      type="button"
      style={{ ...S.call, ...(off ? S.off : null) }}
      disabled={off}
      title={busy ? "a call can start once the run settles" : "talk, and see what is heard"}
      onClick={call.start}
    >
      Call
    </button>
  );
}

/** What is being said on the call, newest last: a line still being said is dim until it is final. */
export function CallCaptions(): ReactElement | null {
  const call = useCall();
  const meeting = useProjection(selectMeeting) !== null;
  if (call.phase === "error") return <div style={{ ...S.captions, color: color.danger }} role="alert">{call.error}</div>;
  if (!onCall(call)) return null;
  if (meeting) return <Meeting call={call} />;   // SPIKE
  return (
    <div style={S.captions} aria-live="polite">
      <span style={{ ...S.level, opacity: 0.25 + 0.75 * Math.min(1, call.level * 4) }} />
      <div style={S.lines}>
        {call.captions.length === 0
          ? <span style={S.waiting}>{call.phase === "starting" ? "Opening the microphone…" : "Listening…"}</span>
          : call.captions.slice(-6).map((caption) => (
            <p key={caption.id} style={{ ...S.line, ...(caption.final ? null : S.saying) }}>{caption.text}</p>
          ))}
      </div>
    </div>
  );
}

const S: Record<string, CSSProperties> = {
  call: {
    font: `600 12.5px ${font.ui}`, background: color.card, color: color.ink,
    border: `1px solid ${color.line}`, borderRadius: radius.control,
    padding: "6px 14px", cursor: "pointer", whiteSpace: "nowrap",
  },
  off: { opacity: 0.45, cursor: "default" },
  end: {
    font: `600 12.5px ${font.ui}`, background: color.danger, color: color.ground,
    border: 0, borderRadius: radius.control, padding: "7px 14px", cursor: "pointer",
    whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums",
  },
  captions: {
    display: "flex", alignItems: "flex-start", gap: 12, margin: "-24px 26px 28px",
    padding: "12px 16px", background: color.card, border: `1px solid ${color.line}`,
    borderRadius: radius.card, font: `15px/1.5 ${font.ui}`, color: color.ink,
  },
  level: { width: 8, height: 8, borderRadius: radius.pill, background: color.ember, flex: "none", marginTop: 7 },
  lines: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 },
  line: { margin: 0 },
  saying: { color: color.dim },
  waiting: { color: color.dim },
};
