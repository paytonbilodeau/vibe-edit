---
name: vibe-edit-titles
description: Find the strongest true promise in a video and turn it into a title people understand and want. Use for new titles, title feedback, Shorts titles and renaming an old video.
---

# Titles people click and do not regret

Decide what the viewer gets. Then find the plainest words for it. Good wording cannot rescue a promise nobody wanted.

Work in chat. Call the packaging reads through `vibe_read` and the writes through `vibe_call` when they are hidden.

## 1. Find the promise

1. Read the brief with `vibe_package_get { projectId }` or `{ briefId }`. If footage exists, read all of `vibe_get_transcript { projectId, scope: "all" }`, passing each `nextOffset` as `offset` until it is null.
2. List what the video proves: results, tests, numbers, mistakes and surprises, each with its time. Only these go in `proof`. Copy figures with their units, since the compare tool matches "30 days" and "30" as different figures.
3. Write three possible promises as "After this, you will know or have ___." Pick the one the intended viewer already wants before they meet the creator.

**Swap insider nouns for known things.** A viewer decides from what they recognise: a famous product, a place, a character, a common problem, a price of zero, a plain verb for what they get. Words such as "workflow", "framework" or a private project name mean nothing to a stranger. Check: would someone outside the field know what they get? Break this for a search video whose viewer types the technical term.

**Go one step wider than the lesson when the lesson supports it.** "Adjust the hanger bolt" is the fix. "Stop your bike skipping gears" is the reason to watch. Stop widening when the video no longer delivers it.

## 2. Draft from at least six angles

Write two or three titles from six or more angles before judging any. Here is one invented video, in which a rider waxes a chain with a candle:

| Angle | Example |
| --- | --- |
| Plain result | Stop a Squeaky Bike Chain With a Candle |
| A test you ran | I Rode Through Winter on Candle Wax |
| Signs to check | 3 Sounds Your Bike Makes Before the Chain Fails |
| Costly mistake | You Are Probably Oiling Your Chain Wrong |
| A real choice | Candle Wax or Chain Oil: Which Survives Rain? |
| Against the usual advice | Stop Oiling Your Bike Chain |
| Before the outcome | The Shop Said Replace It. I Tried a Candle First |
| Full start | Bike Care From Zero (full course) |

Two titles that make the same promise in another order count as one idea. Keep the better one and find a new angle.

## 3. Sharpen the survivors

- **One idea.** If "and" joins two subjects, cut one. Check: say it aloud in about two seconds and ask what question it leaves. Break it when the second half is the exact takeaway, such as signs plus the fix.
- **Say the useful part early.** Phones cut the end. The compare tool flags long-form titles over 58 characters and vertical titles over 38. These are drafting limits. Go longer when the opening words already carry the promise.
- **Prefer something checkable.** "3 signs" or "after one winter" tells people what they will be able to verify. Use only numbers the video contains. Never round toward a nicer figure.
- **Ask a question only if viewers already argue about it.** Then the video must answer it. If a yes or no ends all interest, state the claim and leave the reason for the video. The compare tool marks down titles that open like a yes or no question, so record why you kept one.
- **Leave a gap.** Name the subject and the tension. Keep the answer for the video. Hiding the subject as well is vague: "This Changes Everything" could be any video.
- **Let title and image each carry half.** If the picture shows the snapped chain, the title can carry the candle. Check: cover each one in turn. Each should lose something. Repeat a word only when the subject would be unclear without it.
- **Use the creator's words.** Take a phrase they said on camera over one that sounds written.

## 4. True, then bold

Reject any title with an invented result, number, quote, endorsement or event, or one whose answer is missing from the video. "One tray grew faster" cannot become "This doubles growth". A single trial shows what happened once, so title the event and leave out "why" and "because" unless the video proves the cause. If the speaker names a second possible cause, keep it in view. Check each factual word against a time in the transcript.

Then push the rest. Strong opinion, tension, surprise and withheld answers are fair when the video pays them off. A correct title that could sit on fifty other videos has also failed. If the shortlist feels safe, ask what the creator would tell a friend about this video, and use that line.

## 5. Choose with a written reason

Drop anything untrue first. Score each remaining title from 0 to 2 on five questions:

1. Will a stranger recognise the subject at once?
2. Does the viewer already want this, or fear it?
3. Could only this video use it?
4. Does it leave a clear job for the image?
5. Do the first ten seconds of the actual video deliver on it?

Rewrite any title with a zero. Pick the highest and write two sentences: why it wins, and the best thing about the runner-up. That second sentence is often your next test.

Save the best with `vibe_package_update { briefId, revision, titles }`. It holds eight distinct titles, and a new list replaces the old one. Run `vibe_package_compare { briefId, format, titles }`. Read `preview`, `unconfirmed` and `fixes`. The score measures English wording patterns. It does not know the audience or check facts, and a figure can appear in `proof` while describing something else. Overrule it when you have a reason and write the reason down.

## Special cases

- **Shorts, Reels and TikTok:** name the subject in the first few words. The title, the text on screen and the first spoken line should make one promise. Do not write the same sentence three times.
- **Series:** lead with this episode's own promise. Put the series name and number last, or leave them for the playlist. A new viewer should not feel late.
- **Search tutorials:** use the exact task and tool name people type, then what makes this one worth opening. Add a version or year only when it changes the steps.
- **Faceless videos:** name the subject or the mystery. Avoid "I" unless a narrator truly did the thing.

## Worked example

An invented beekeeper loses a hive, then finds the cause was damp instead of cold. First draft: "My Winter Hive Management Workflow". Nobody outside the hobby wants it, and the surprise is missing. Shortlist: "Why My Bees Died in Winter", "Cold Did Not Kill My Bees" and "3 Signs Your Hive Is Too Wet". Choose the second. It is true, short and argues with what most keepers assume. The third is the runner-up because viewers can check their own hives. The image shows water beading under the lid. The first line is "I wrapped this hive against the cold, and that was the problem."

## Before you call it done

Run check 4 (Opening) of `vibe-edit-final-review` against the chosen title when a cut exists. Read the title beside the real image at phone size with `vibe-edit-thumbnails`. Hand back one recommendation, two different alternatives, the reason, and any claim that still needs evidence. To test the runner-up, use `vibe-edit-package-test`.
