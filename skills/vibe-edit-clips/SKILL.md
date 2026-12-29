---
name: vibe-edit-clips
description: Find moments in a long video that work alone as vertical clips, and reject the ones that do not. Use for several shorts from one recording, podcast or stream.
---

# Vibe Edit: Clips From a Long Video

The viewer has not seen the long video and never will. Each clip has to make sense, get somewhere and end. The original edit stays unchanged. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Find the moments

Read all of the kept text with `vibe_get_transcript { projectId }`, passing each `nextOffset` as `offset` until it is null. For a recording over 30 minutes with no cut yet, make the chapter map in `vibe-edit-talking-head` first. `vibe_find_hooks { projectId, count: 10 }` points at strong lines. It scores wording, so check the meaning yourself.

Look for a question with its full answer, a mistake and what it cost, a claim with its proof, a short story with a turn, or a real disagreement.

## 2. Test each one

Write its first and last line, then ask:

1. **First line:** does a stranger know the subject from these words and this picture? "It broke again" fails. "The oven broke again" passes.
2. **Middle:** does anything need an earlier part? "As I said", an unknown name and a "this" with nothing on screen all fail.
3. **Last line:** does the answer, result or reaction arrive? End right after it.
4. **Truth:** would the speaker agree that this is their point, without the part you left out?

Fix a weak start by beginning at an earlier sentence or adding one short `title` that names the subject. If that does not work, **reject the clip**. Never join sentences from different parts to make a claim nobody made.

If they asked for five and two pass, deliver two. Say what the others lacked.

Show the list before you render many: time, first line, last line, why it stands alone, title.

## 3. Choose the route

**Quick.** `vibe_extract_clips { projectId, count: 3, minSec: 15, maxSec: 60, aspect: "9:16" }` finds, frames and exports clips with caption files. `burnSubs: true` burns the captions in. Know its limits: it scores words, and it ends at the first full sentence after `minSec`, so **the payoff is often one sentence later**. Treat the results as suggestions and put each through the test above.

**Full.** For clips worth posting, use `vibe-edit-short`, one project per clip from the original recording. You control the cut, captions and sound, and the long video keeps its own cut.

## 4. Make it work on a phone

- The first frame carries the first word and shows the subject. No lead-in, no logo.
- Tighten more than in the long video. Keep the beat before the joke and after the question.
- **Two people:** follow the speaker, or stack them. A crop between two faces shows nobody. Check every change of speaker.
- Captions in one lane, 1 to 4 words at a time, clear of the app's controls at the top, bottom and right. No bounce on every word. The picture may run under the controls. Text may not.
- No sound effect every few seconds. One on a visible action is plenty.
- Start and end on clean speech, never inside a word. No flash frame at either end.
- Loudness is -16 LUFS within 1 LU, with a true peak at or below -1 dBTP. `vibe-edit qa <file>` checks a file in a terminal.

## Example

A 50 minute talk about beekeeping. Six candidates. Rejected: "That is why I never do it in spring", because "it" was explained four minutes earlier. Rejected: a funny line about a neighbor that needs the neighbor's story. Kept: "I lost forty thousand bees because of one wet lid." It names the subject, explains the lid in 31 seconds and ends on the new lid closing. The automatic version stopped at "and then I opened it", one sentence before the answer.

## Before you call it done

- Run `vibe-edit-final-review` on **each** clip, with most care on 4 (opening), 5 (ending), 6 (captions) and 7 (clearance).
- Give only the clip, with no title or context, and ask: what is it about, and how does it end? If the clip cannot answer, drop it.
- Say "done" only when every file exists and opens. List each path with its title and source time.
