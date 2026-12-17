/**
 * The / menu in the note box. Six core skills show first; the rest appear only when the
 * typed word matches them. Picking a skill replaces the half-typed word, so Enter never
 * queues "/pu" as a note.
 */
export interface SlashSkill {
  cmd: string;
  label: string;
  /** What the note asks for when the user adds nothing after the command. */
  prompt: string;
  core: boolean;
}

export const SLASH_SKILLS: SlashSkill[] = [
  { cmd: "/tighten", label: "Tighten this part", prompt: "Tighten the pauses in this part and keep the best take.", core: true },
  { cmd: "/fix-words", label: "Fix the words", prompt: "Fix the transcript words in this line so captions read correctly.", core: true },
  { cmd: "/captions", label: "Add captions", prompt: "Add captions synced to this line, inside the safe zone.", core: true },
  { cmd: "/short", label: "Make a short", prompt: "Make this moment a vertical 9:16 short.", core: true },
  { cmd: "/match-color", label: "Match color", prompt: "Match exposure and white balance on this shot to the rest of the video.", core: true },
  { cmd: "/punch-in", label: "Punch in", prompt: "Punch in on the speaker for this line.", core: true },
  { cmd: "/music-under-speech", label: "Music under speech", prompt: "Lower the music under the voice here.", core: false },
  { cmd: "/audio-cleanup", label: "Clean up the audio", prompt: "Clean up the voice here: hum, clicks and level.", core: false },
  { cmd: "/split-edit", label: "Split edit", prompt: "Let the audio lead or trail the picture across this cut.", core: false },
  { cmd: "/speed-up", label: "Speed up a wait", prompt: "Speed up this idle screen recording.", core: false },
  { cmd: "/transition", label: "Transition", prompt: "Add a clean transition at this cut.", core: false },
  { cmd: "/b-roll", label: "Cover with b-roll", prompt: "Cover this phrase with b-roll or a picture in picture.", core: false },
  { cmd: "/motion-graphic", label: "Motion graphic", prompt: "Add a motion graphic that matches this point.", core: false },
];

export interface SlashToken {
  /** Index of the "/" in the text. */
  start: number;
  /** Index just after the word. */
  end: number;
  /** Lower-case text typed after the slash. */
  query: string;
}

/** The "/word" the caret is in, when it starts the note or follows a space. */
export function slashToken(text: string, caret = text.length): SlashToken | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)\/([\w-]*)$/.exec(before);
  if (!m) return null;
  const start = before.length - m[2].length - 1;
  const rest = /^[\w-]*/.exec(text.slice(caret))?.[0] ?? "";
  return { start, end: caret + rest.length, query: (m[2] + rest).toLowerCase() };
}

/** Core skills for a bare "/", then every skill whose command or label starts with the query. */
export function filterSkills(query: string, skills: SlashSkill[] = SLASH_SKILLS): SlashSkill[] {
  const q = query.trim().toLowerCase().replace(/^\//, "");
  if (!q) return skills.filter((s) => s.core);
  const words = (s: SlashSkill) => [s.cmd.slice(1), ...s.cmd.slice(1).split("-"), ...s.label.toLowerCase().split(/\s+/)];
  return skills.filter((s) => words(s).some((w) => w.startsWith(q)));
}

/** Replace the typed token with the skill command and a trailing space. */
export function applySkill(text: string, token: SlashToken, skill: SlashSkill): { text: string; caret: number } {
  const head = text.slice(0, token.start) + skill.cmd + " ";
  const tail = text.slice(token.end).replace(/^\s+/, "");
  return { text: head + tail, caret: head.length };
}

/**
 * The note text to queue, or null when the note is only a half-typed command.
 * A bare known command becomes its plain request.
 */
export function noteToQueue(text: string, skills: SlashSkill[] = SLASH_SKILLS): string | null {
  const t = text.trim();
  if (!t) return null;
  const bare = /^\/([\w-]+)$/.exec(t);
  if (bare) {
    const skill = skills.find((s) => s.cmd === "/" + bare[1].toLowerCase());
    return skill ? `${skill.cmd} ${skill.prompt}` : null;
  }
  return t;
}
