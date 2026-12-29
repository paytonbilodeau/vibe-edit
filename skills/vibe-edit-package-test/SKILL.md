---
name: vibe-edit-package-test
description: Plan a title or thumbnail test that can teach something, read the result honestly and save the lesson for the next video. Use before starting an A/B test, when results arrive, or when a video has clicks without watching.
---

# Test the idea and keep the lesson

A test is worth running when each answer would change what you make next. Plan it, read it with care and write the lesson down.

The creator runs the test in their own account. Never start, stop or change one without a clear go-ahead. Work from numbers they paste or show. Call hidden packaging tools through `vibe_read` for reads and `vibe_call` for writes.

## 1. Decide if a test can answer

YouTube Studio on a computer can test up to three titles, thumbnails or pairs on one video. The account needs advanced features. Shorts, scheduled lives, private videos, videos made for kids and age-restricted videos are excluded. A test can take a few days or up to two weeks. Check the [current rules](https://support.google.com/youtube/answer/16391400) first, since they change.

A video that gets little traffic may never reach an answer. Then publish the best package and learn across videos with step 6. Test first where people already arrive, or on an older video that still gets steady views. Never quote a minimum number of impressions as fact.

## 2. Make the options different ideas

Describe each option to a stranger in one sentence. If the sentences match, you have one idea and no test.

| Worth testing | Usually ends in a tie |
| --- | --- |
| A different promise: signs to check against a personal story | The same words in another order |
| A different moment: before the choice against after it | Eyes looking left or right |
| A different format: a real screen against a person | A synonym, a color or a small move |
| A different viewer: beginner against owner | A slightly bigger headline |

**Hold one side fixed.** To learn about the image, keep the title. To learn about the title, keep the image. Then check that every option makes sense with the fixed half.

Break this when you only need the best whole package, such as rescuing an old video. Test complete pairs, and record that you will know which pair won without knowing which half did it.

**Keep every option true.** All of them must match the same opening. A package that wins with a promise the video breaks is still wrong.

Two strong ideas usually beat three weak ones, because each gets a larger share of the traffic. Add a third only when it is a third idea.

## 3. Write the card before you start

```text
Video:
Question: Does [idea A] hold viewers better than [idea B]?
Same in every option:
A (current choice):
B:
What I expect, and why:
If A wins, next time I will:
If B wins, next time I will:
If it ties, next time I will:
```

If all three endings lead to the same action, skip the test.

Put your preferred option first. YouTube shows the first upload to everyone when no option clearly wins. Make every thumbnail at least 1280 x 720, because one smaller file drops them all to 480p. Leave the title and thumbnail alone while it runs. A change stops the test.

## 4. Read the result

The main figure is **watch time share**: how the viewing time was split between the options. It rewards clicks and staying together. It is not click rate, and it is not the chance that an option is better. An even split is 50 each for two options and about 33 each for three.

Read in this order:

1. **Status.** Is it finished? Did Studio name a winner? An early lead can fade. Do not call it while it is still running.
2. **Length and traffic.** How many days ran, and how many impressions? A gap on thin traffic is weak evidence, whatever its size.
3. **Size of the gap.** Close shares mean the options did about the same job. Keep the one you prefer.
4. **Difference between the options.** What changed? If title and image both changed, do not credit one of them.
5. **Who saw it.** Loyal viewers may accept a package strangers skip. Compare traffic sources and new viewers when Studio shows them.

| You see | Say | Do next |
| --- | --- | --- |
| A named winner after a full run | This idea held viewers better on this video | Keep it. Try the idea again on a different subject |
| Close shares after a full run | A tie. These details did not matter much here | Stop testing that detail. Change the idea |
| No answer and little traffic | Not enough evidence | Keep your choice and log it without a lesson |
| A lead while still running | Too early | Wait, unless an option is false or broken |

A tie is a result. It tells you to spend the next hour on a bigger difference. Never turn one into a rule about wording or poses.

## 5. Read clicks and watching together

Compare a video with the creator's own videos of similar length, subject, age and traffic. Search, home and outside links behave differently, so a single channel average can mislead. A small, warm audience often clicks more than a wide one, so click rate may fall as a video reaches further.

- **High clicks, short watching:** the package promised another video, or the answer came too late. Look at the drop in the first 30 seconds. Move the promised subject to the opening, or change the package to match what is there. Do not make the thumbnail louder.
- **Low clicks, long watching:** the video is good and the promise is hiding it. Find the moment people stay for and package that.
- **Both low:** the subject or the promise is weak. New colours will not fix it. Return to `vibe-edit-titles`.
- **Both good, few impressions:** leave it alone. Make another video for the same viewer.

Also look at average time watched beside the percentage. A long video can hold a small share of its length and still give people more minutes than a short one.

## 6. Save the lesson

Keep one log for the channel. Find it with `vibe_package_list`, by the topic "Packaging test log". If it is missing, make it with `vibe_package_create { topic: "Packaging test log" }`. Read it with `vibe_package_get { briefId }`, add your entry to the end of `script`, and save the full text with `vibe_package_update { briefId, revision, script }`. A new `script` replaces the old one, so include every earlier entry. The field holds 60,000 characters.

```text
DATE | VIDEO | what differed: promise, moment, format or viewer
Options in plain words:
Status, days, impressions, shares:
What this suggests:
How sure: one video / seen on N videos / contradicted by ___
Next test:
```

Read the log before packaging the next video. One result is a clue. When the same idea wins on three different subjects, treat it as this channel's working habit and keep trying to beat it. Remove a habit when newer results disagree. If the creator agrees it should be a lasting preference, save it on a project with `vibe_add_note` and `vibe_promote_rule`. Never promote a result on your own.

**Learning without a test.** List the last ten or more videos and mark each one's promise, moment and format. Compare videos of similar age and length. Ask which promises keep returning near the top, and which polished images sit at the bottom. Subject and timing also differ, so call this a pattern and choose the next video to check it.

**A quick check with people.** Show one option at phone size for two seconds, hide it, then ask "What is this video about?" Use strangers if you can. This finds confusion. It cannot predict clicks.

**Shorts and Reels.** Compare whole posts: opening picture, first line and subject. Change one idea at a time across several posts. A single post that jumps can be luck.

## Worked example

An invented repair channel tests "3 Signs Your Boiler Needs Help" against "My Boiler Story", with the same image. Studio names the first as the winner after a full run. The log says: "Promise differed. Signs people can check held better than a personal story. One video." The next test uses signs against a direct question on a video about roof damp. A second test, with the wrench held higher or lower, ends close to even. The log says: "Tie. Stop testing hand position. Next, compare the leak before the repair with the dry floor after it."

## Before you call it done

For a new test, hand back the card, the options as files and text, and the exact choice to make in Studio. For a result, give the status, the plain reading, what remains unknown and the next idea. Confirm the log saved by reading it back. If you changed the opening, run checks 4 (Opening) and 12 (Pace) of `vibe-edit-final-review` on the new cut.
