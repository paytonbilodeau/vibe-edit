---
name: vibe-edit-thumbnails
description: Plan, stage, make and check a thumbnail or vertical cover that earns a click in one glance. Use for new thumbnails, image prompts, cover frames and fixing a weak image.
---

# Thumbnails that ask one question

A thumbnail works when a stranger sees one thing and wants to know one thing. Settle that before you make a picture.

Hidden packaging tools run through `vibe_read` for reads and `vibe_call` for writes.

## 1. Write the glance

Read the brief with `vibe_package_get` and the chosen title. Finish this sentence: "They see ___ and wonder ___." If you need "and" twice, the idea is too busy. If the title already answers the question, change one of them.

The promise comes first. A rich, polished picture of a narrow or abstract idea still loses. If you cannot finish the sentence, return to `vibe-edit-titles`.

## 2. Pick the moment

List three moments from the video: just before the outcome, the turn, and just after. Start with the one before. The hand over the switch leaves a question. The aftermath usually answers it.

Break this when the result is the surprise, such as a restoration, a finished dish or a strange object. Then show the result clearly and let the title ask how.

**Faces.** Turn the main person toward the camera, or near it, with both eyes readable. A profile or a back hides the feeling. Match the expression to the real stakes. Calm can beat shock.

**Stakes.** One worried face raises no clear question. Add the thing that explains it: a second person, the screen, the bill, the crack in the wall. Check: hide the face. Can you still guess the subject?

**Known things.** A product, site, place, character or price people recognise works faster than a symbol you invented. A plain ground with one real thing can beat a detailed scene. Gears, glowing lines and floating icons rarely explain anything.

## 3. Draft six concepts in words

Write at least six before choosing three. Change the idea each time. Moving the same person to the left is the same concept.

1. The moment before, with the person facing us.
2. Two people who want different things.
3. One recognisable object on a plain ground.
4. The real screen, receipt or measurement, cropped until it reads.
5. Two real states side by side, with the same framing.
6. The whole method laid out on one board or table.
7. A wrong detail in a familiar scene.

Score each 0 to 2: clear in one glance, one open question, adds to the title, true to the video, possible to make well. Keep three with different mechanisms. Write why the first choice wins and the best thing about the runner-up. Save them in `concepts` with `vibe_package_update { briefId, revision, concepts }`.

## 4. Stage it like a film set

Answer these before prompting or compositing:

- Who is here, where do they sit or stand, and who looks at whom?
- What is between them? Which way does each screen face, and who uses it?
- Where is the door they came through? Could they leave?
- What is the light source? Do all shadows agree with it?
- What is each hand doing? How does it hold the object?

People notice a room that could not exist, even when they cannot say why. Delete any prop that has no job.

**Words.** Use none to four. Make them the largest type that still fits with clear edges. They should add the twist, the stakes or the number, and avoid repeating the title. Check the claim in plain words. A clever phrase that confuses loses to a simple one.

**Space.** On 16:9, keep words, faces and proof out of the lower right for the timestamp, and keep about 6 percent clear at every edge. Deliver 3840 x 2160 when the picture is truly that sharp, and never under 1280 x 720.

## 5. Make it

**From footage.** Find the moment with `vibe_contact_sheet { projectId, versionId: "source" }`. Save it with `vibe_extract_frame { projectId, atSec, versionId: "source", maxWidth: 3840, includeImage: false }`. Pick open eyes and a settled mouth. A posed still taken for the thumbnail is usually better, so ask for one if the creator is still filming.

**With the host's image tool.** Use one the creator already has and allows. Start no paid service. Ask before sending a private face or frame to an online tool. Work in this order:

1. Make the layout with a plain stand-in for the head. Fix the pose, props, light and words here.
2. When the layout is right, make one final image using a sharp real still for the face. Say which picture is the layout and which is the person.
3. If a word or prop is wrong, go back to the layout and repeat step 2. Editing a finished face again and again makes it drift and grow odd lines.

If the likeness is weak, use the real photograph over the finished background and match its light. Fill in this prompt:

```text
16:9 thumbnail, photographic, 1920 x 1080 or larger.
MOMENT: [what is about to happen], seen at eye level from [position].
PERSON: the person in image 2. Keep their real face, age, hair and build. Facing camera, both eyes visible, [expression]. Clean natural skin, with no etched lines, wax or added grain.
STAKES: [second person, object or screen] placed [where], facing [direction].
REAL LIFE: [seating, door, what each hand holds]. One light source: [source and side].
WORDS: exactly "[WORDS]", heavy plain letters, [position], no other text anywhere.
LOGO: copy image 3 exactly. Same shape, parts and spacing.
SPACE: nothing important in the lower right or within 6 percent of any edge.
GROUND: [simple background] that separates clearly from the person.
```

Get the official logo file first. With a project, `vibe_brand_icon { projectId, name, site }` can save one. Count its parts in the result. Never invent a screen, chart, quote or message and show it as real. Use a true capture. Show other real people only as they appear in the video or with permission.

**Without an image tool.** Crop a strong real frame, simplify the background and add type in any editor. A clear frame beats an unfinished illustration.

## 6. Check it small, then large

Make 320 and 120 pixel copies and look at both beside the title:

```bash
ffmpeg -i thumb.png -vf scale=320:-2 thumb-320.png
ffmpeg -i thumb.png -vf scale=120:-2 thumb-120.png
```

At 320, a stranger should get the subject and the question in about a second. At 120, the main shape and the biggest word should survive. View it in grey, and beside both a white and a near-black page. If the subject sinks into the ground, change light and dark before adding colour. Then inspect faces, hands, words and logos at full size.

Reject the image for any of these:

- A face that looks like a relative of the creator, uneven eyes, waxy or etched skin.
- Extra or merged fingers, or a hand that does not grip.
- Misspelled or repeated words, tiny labels, wrong logo shapes.
- Two light directions, a cutout halo, a screen facing nobody, a door behind a blocked chair.
- Three or more things competing for the first look.
- A scene, result or emotion the video does not contain.

Save each file with `vibe_package_image { briefId, revision, format, filePath, source, thumbnailText }`, using `generated` when any of it was generated. Each format holds four. Run `vibe_package_compare { briefId, format }` with one title fixed. It measures contrast, clutter, framing and the timestamp area. It cannot read words, judge a face or predict clicks. Let the glance test overrule a small score gap.

## Covers for Shorts, Reels and TikTok

Most vertical viewers meet the first moving frame before any cover. Show the subject or the problem at frame zero, already in action. Design the cover at 9:16 with the subject in the middle. Keep words clear of the right buttons and lower captions, and check the centered crop on the profile grid. YouTube Studio accepts uploaded Shorts covers on verified accounts, on a computer and in the Studio app. If upload is unavailable, choose a frame that exists in the video.

## Series and faceless videos

For a series, keep one or two fixed signs, such as type and ground, and change the subject and moment. If two episodes look the same at 120 pixels, change more. For a faceless video, let the subject, a known object or a character from the video carry it. Avoid a presenter face that never appears. A thumbnail may use a different drawing style from the video when it reads better.

## Worked example

An invented video follows a tenant removing a wall shelf. Title: "The Shelf Was Holding Up More Than Books". Weak image: plaster on the floor and the tenant in profile. Better: the tenant faces us, both hands under the shelf, one screw out, and a crack climbs the wall behind. The word is "WAIT". The crack is on camera at 2:10, so it is true. The viewer wonders what happens when the last screw comes out.

## Before you call it done

Run check 4 (Opening) of `vibe-edit-final-review` so the first frame continues the picture. For a vertical cover also run check 7 (Clearance). Name the image path, the title it was checked with, why it won and anything you could not inspect.
