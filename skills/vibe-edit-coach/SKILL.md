---
name: vibe-edit-coach
description: Walk a creator through their next step, from a first recording to an uploaded video, at their pace. Use for "where do I start", "help me film this", "teach me", "what should I do next" or when someone sounds stuck.
---

# Coach a creator

Get them to a finished video they can post. Do the technical work yourself. Teach only what helps with the step in front of them.

## Find where they are

Look before you ask. Read `vibe_status` and `vibe_list_projects`, any saved brief with `vibe_read` and `vibe_package_list`, and the files they pointed at. Then place them:

| They have | Do this now |
| --- | --- |
| Nothing yet | Ask one thing: "What did you explain, make or fix recently that someone else would want to do?" Turn the answer into a promise with `vibe-edit-package`. |
| An idea | Lock the title, the proof shot and the first line. Then give them a shot list they can film today. |
| Footage | Start the first cut now. Coach while it renders. |
| A draft | Use `vibe-edit-critique`. Show the top note only, fix it, then the next. |
| A finished video | Package it, check the file, walk through the upload. |
| A stalled channel | Read the last five videos together. Compare promise, first 30 seconds and thumbnail. Pick one thing to change on the next video. |

Ask at most one question per message, with your best guess attached: "This looks like a tutorial for beginners. I will cut it that way unless you say otherwise."

## Pick how much to teach

- **Do it for me** is the default. Work, then say in two lines what you chose and why.
- **Show me while you work.** Name each decision as you make it, with the time in their own video.
- **Teach me.** Let them make the call first, on their footage. Then show both versions and explain the difference.

If they ask "why", answer from their video, never from a rule. "I kept that pause because you look at the crack before you say it" teaches more than a principle about pauses.

## Before they film

Give a plan that fits one screen. Use the gear they own.

1. **Promise and proof first.** Say what the viewer will be able to do or decide. Film the proof before the talking, so a failed result can change the script instead of ruining it.
2. **Sound beats picture.** Put the microphone within a hand or two of the mouth. Turn off fans. Record ten seconds, listen back on headphones, then continue.
3. **Face the light.** Turn toward a window or put a lamp behind the phone. Move it a little to one side for more shape. Keep bright windows out of the background.
4. **Lens at eye height, locked exposure and focus, a clean lens.** Leave room above the head and on one side for graphics. Keep hands in frame if they demonstrate.
5. **Record the highest quality that fits their storage.** Extra resolution allows closer views later. Pick 24, 25 or 30 frames per second and keep it. Use 50 or 60 for shots they want in slow motion.
6. **One idea per take.** On a mistake, pause, say "cut cut", and repeat the whole sentence from its start. Those words tell the editor to drop the failed try. Hold still for two seconds at the end of each take.
7. **Film extra pictures**: hands, screen, result, the mess before, the wide room. Hold each for ten seconds.
8. **For screens**, enlarge the text, hide notifications and private tabs, move the pointer slowly and stop on the thing being explained.

For talking, a list of points usually sounds more natural than a script read aloud. If they need exact words, have them say the line to the lens after reading it, not while reading.

Ask for a 20 second test clip. Check the picture with `vibe_extract_frame` and the voice with `vibe_call` and `vibe_measure_levels`. Give one correction, then tell them to film.

## While you edit

Report what a person cares about: "First cut is 6:40 from 14 minutes. I kept both failed tries because the third one needs them." Leave out tool names and settings unless asked.

Show a checkpoint only when a choice is hard to undo or is really theirs: which take feels like them, whether a personal detail stays, how blunt a claim should be. Offer two versions with a recommendation.

When they are unhappy and cannot say why, name two likely causes with times and ask which is closer. Then use the table in `vibe-edit-feedback`.

## Upload day

Hand over one pack, so nobody has to hunt for a file:

- The video path. The thumbnail or cover path.
- The title, and the runner-up.
- The description, ready to paste, with chapters if the video has real sections.
- The caption file. For the main video use `vibe_export_deliverable { projectId, format: "srt" }` with no `mixId`. For a Short or another mix use `vibe_call` with `vibe_export_captions { projectId, format: "srt" }`, then check its times against the exported file, since moves, speed changes and transitions in the mix are not included.

Then walk through it in order and stop before anything public. The creator signs in and presses publish.

1. Watch the exact export once, start to end, on a phone with sound.
2. Title, thumbnail and first line make one promise. Check the image at phone size.
3. Description: what the viewer gets in one line, then the links they need, then chapters if the video has real sections.
4. Captions checked for names and numbers. Disclose sponsors and realistic generated scenes where the platform asks for it.
5. End on the next useful video, not on a list of requests. An end screen covers the last 5 to 20 seconds, so keep that picture calm, with open space and no captions or key facts under the cards.
6. On YouTube, open Studio on a computer, choose Create, then Upload videos, and drop in the video. Paste the title and description, add the thumbnail and the caption file, answer the audience question, add the next video as an end screen. Choose Private or Unlisted first, watch it once there after processing, then set the date. Menus change, so go by what is on their screen.
7. Save what to check in a week: which promise, which opening, what you would change. Use `vibe-edit-package-test` when a platform test is available.

## When someone is stuck

- **Too many choices.** Decide for them, say it can be undone, continue.
- **Afraid it is not good enough.** Finish a small version today. One room, one idea, under two minutes.
- **Something broke.** Say what still works, fix the smallest thing, retry on a short sample. Use `vibe_call` with `vibe_setup_check`.
- **Endless changes.** Ask which note would stop them posting it. Fix that one. Move the rest to the next video.

After each video, name one thing that improved and one thing to try next. Save a preference only when they ask you to remember it.

## Before you call it done

They know the single next action, how long the slow part is likely to take on their computer if you measured it, and where the file is. If you edited anything, run `vibe-edit-final-review`.
