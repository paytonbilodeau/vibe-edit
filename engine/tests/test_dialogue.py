"""Dialogue editing rules: ghost lines, restarts, pauses, joins and the pre-export review."""
import unittest

from engine import cut_engine, dialogue


def W(word, start, end):
    return {"word": word, "start": start, "end": end, "confidence": 0.9}


def flat_db(duration, level=-90.0, win=0.005):
    return [level] * int(duration / win)


def paint(db, t0, t1, level, win=0.005):
    for i in range(int(t0 / win), min(len(db), int(t1 / win))):
        db[i] = level
    return db


class CleanTranscriptTest(unittest.TestCase):
    def test_zero_length_repeat_at_end_is_dropped(self):
        words = [W("Take", 1.0, 1.3), W("the", 1.3, 1.4), W("chance.", 1.4, 1.9),
                 W("Take", 2.5, 2.5), W("the", 2.5, 2.5), W("chance.", 2.5, 2.51)]
        sounds = [{"start": 0.95, "end": 1.95}]
        kept, dropped = dialogue.clean_transcript(words, sounds, 3.0)
        self.assertEqual([w["word"] for w in kept], ["Take", "the", "chance."])
        self.assertEqual(dropped[0]["reason"], "words have no length")

    def test_line_without_sound_under_it_is_dropped(self):
        words = [W("Real", 0.5, 0.9), W("words.", 0.9, 1.4),
                 W("Echo", 3.0, 3.4), W("of", 3.4, 3.6), W("nothing", 3.6, 4.1), W("here.", 4.1, 4.5)]
        sounds = [{"start": 0.45, "end": 1.45}, {"start": 3.0, "end": 3.03}]
        kept, dropped = dialogue.clean_transcript(words, sounds, 5.0)
        self.assertEqual([w["word"] for w in kept], ["Real", "words."])
        self.assertEqual(dropped[0]["reason"], "no speech under the words")

    def test_real_speech_is_untouched(self):
        words = [W("One", 0.5, 0.8), W("two", 0.8, 1.1), W("three.", 1.1, 1.6)]
        kept, dropped = dialogue.clean_transcript(words, [{"start": 0.45, "end": 1.65}], 2.0)
        self.assertEqual(len(kept), 3)
        self.assertEqual(dropped, [])


class DecoderLoopTest(unittest.TestCase):
    """A decoder that carries earlier text can get stuck saying one phrase again and again."""

    def loop(self, phrase, t0, times, dur=0.3, gap=0.1):
        out, t = [], t0
        for _ in range(times):
            for tok in phrase.split():
                out.append(W(tok, round(t, 3), round(t + dur, 3)))
                t += dur
            t += gap
        return out

    def test_looped_phrase_with_no_sound_under_it_is_dropped(self):
        real = [W("Here", 0.5, 0.8), W("we", 0.8, 1.0), W("go.", 1.0, 1.4)]
        after = [W("Done", 11.0, 11.3), W("now.", 11.3, 11.7)]
        sounds = [{"start": 0.45, "end": 1.45}, {"start": 10.95, "end": 11.75}]
        for phrase in ("Okay then.", "so on and", "Right."):
            with self.subTest(phrase=phrase):
                words = real + self.loop(phrase, 2.0, 12 if len(phrase.split()) < 3 else 8) + after
                kept, dropped = dialogue.clean_transcript(words, sounds, 12.0)
                self.assertEqual([w["word"] for w in kept], ["Here", "we", "go.", "Done", "now."])
                self.assertTrue(dropped)
                self.assertEqual(dialogue.repeated_phrases(kept), [])

    def test_loop_keeps_the_saying_the_speaker_really_said(self):
        # the first "Okay then." is spoken; the decoder then repeats it over room tone
        words = self.loop("Okay then.", 0.5, 10)
        sounds = [{"start": 0.45, "end": 1.15}]
        kept, dropped = dialogue.clean_transcript(words, sounds, 9.0)
        self.assertEqual([w["word"] for w in kept], ["Okay", "then."])
        self.assertEqual(dropped[0]["reason"], "repeated phrase with no speech under it")
        # the last saying is also the repeated ending the echo rule already drops
        self.assertEqual(sum(d.get("count", 1) for d in dropped), 9)

    def test_loop_over_real_speech_stays_and_is_flagged_for_review(self):
        words = [W("Start", 0.2, 0.6), W("here.", 0.6, 1.0)] + self.loop("Okay then.", 1.5, 8, gap=0.0)
        full = paint(flat_db(8.0, -72.0), 0.2, 1.0, -22.0)
        paint(full, 1.5, 6.3, -22.0)
        levels = cut_engine.sounddet.analyze_levels(full, 0.005)
        kept, dropped = dialogue.clean_transcript(words, levels["sounds"], 8.0)
        self.assertEqual((len(kept), dropped), (len(words), []))
        res = cut_engine.plan(levels, full, [-95.0] * len(full), words, 8.0, 30.0, "balanced", [])
        notes = [i for i in res["review"]["items"] if i["kind"] == "transcript_loop"]
        self.assertEqual(len(notes), 1, res["review"]["items"])
        self.assertIn("8 times", notes[0]["message"])
        self.assertEqual(notes[0]["severity"], "check")

    def test_short_chant_is_not_a_loop(self):
        words = self.loop("Do it.", 0.5, 3) + [W("Then", 3.0, 3.3), W("rest.", 3.3, 3.7)]
        self.assertEqual(dialogue.loop_notes(words), [])


class RestartTest(unittest.TestCase):
    A = "if you're entering the game of ai video editing you need this".split()
    B = "if you're trying to get into the ai video editing game start here".split()

    def test_reworded_restart_after_pause(self):
        self.assertTrue(dialogue.restart_after_pause(self.A, self.B, 2.0))

    def test_no_restart_without_a_reset_pause(self):
        self.assertFalse(dialogue.restart_after_pause(self.A, self.B, 0.4))

    def test_rhetorical_opener_is_not_a_restart(self):
        a = "and then the model writes code".split()
        b = "and then you ship it to users".split()
        self.assertFalse(dialogue.restart_after_pause(a, b, 2.0))


class MarkerRedoTest(unittest.TestCase):
    def test_marker_after_a_finished_sentence_removes_the_sentence_it_redoes(self):
        ws = [W("Catch", 1.0, 1.3), W("up.", 1.4, 1.8), W("I'm", 2.5, 2.7), W("invested", 2.8, 3.2), W("in", 3.3, 3.4),
              W("you,", 3.5, 3.8), W("literally,", 3.9, 4.3), W("and", 4.4, 4.6), W("support-wise.", 4.7, 5.4),
              W("So,", 5.6, 5.9), W("cut,", 6.8, 7.1), W("cut.", 7.6, 7.9), W("I", 9.0, 9.1), W("mean,", 9.2, 9.4),
              W("I'm", 9.5, 9.6), W("invested", 9.7, 10.1), W("in", 10.2, 10.3), W("you,", 10.4, 10.7),
              W("literally,", 10.8, 11.2), W("and", 11.3, 11.5), W("loyalty-wise.", 11.6, 12.4)]
        spans = cut_engine.find_markers(ws, ["cut cut"])
        self.assertEqual([(s["start"], s["reason"]) for s in spans], [(2.5, "mistake"), (6.8, "retake")])

    def test_marker_after_an_unrelated_sentence_removes_only_the_fragment(self):
        ws = [W("That", 1.0, 1.2), W("is", 1.3, 1.4), W("the", 1.5, 1.6), W("video.", 1.7, 2.1), W("Then", 2.3, 2.5),
              W("you", 2.6, 2.7), W("cut", 4.0, 4.2), W("cut.", 4.5, 4.8), W("Then", 6.0, 6.2), W("you", 6.3, 6.4),
              W("have", 6.5, 6.6), W("Python.", 6.7, 7.2)]
        spans = cut_engine.find_markers(ws, ["cut cut"])
        self.assertEqual([(s["start"], s["reason"]) for s in spans], [(2.3, "mistake"), (4.0, "retake")])


class PauseAndJoinTest(unittest.TestCase):
    def test_split_at_measured_pause(self):
        groups = [[1.0, 3.0, False, False]]
        runs = [{"start": 1.8, "end": 2.3}]
        out = dialogue.split_at_pauses(groups, runs, 0.22)
        self.assertEqual([g[:2] for g in out], [[1.0, 1.8], [2.3, 3.0]])

    def test_soft_word_in_noisy_room_is_not_split_out(self):
        db = paint(flat_db(4.0, -60.0), 1.0, 1.8, -35.0)
        paint(db, 1.8, 2.3, -45.0)          # soft words under the sound line, far above room
        paint(db, 2.3, 3.0, -35.0)
        groups = [[1.0, 3.0, False, False]]
        runs = [{"start": 1.8, "end": 2.3}]
        out = dialogue.split_at_pauses(groups, runs, 0.22, db, 0.005, -52.0, [(1.7, 2.4)])
        self.assertEqual(len(out), 1)

    def test_quiet_pause_is_split_even_under_a_stretched_word(self):
        db = paint(flat_db(4.0, -90.0), 1.0, 1.8, -40.0)
        paint(db, 2.3, 3.0, -40.0)
        out = dialogue.split_at_pauses([[1.0, 3.0, False, False]], [{"start": 1.8, "end": 2.3}],
                                       0.22, db, 0.005, -75.0, [(1.7, 2.4)])
        self.assertEqual(len(out), 2)

    def test_soft_trailing_word_inside_a_run_is_kept(self):
        db = paint(flat_db(4.0, -90.0), 1.0, 1.8, -40.0)
        paint(db, 1.95, 2.15, -62.0)        # soft "there" under the sound line, clear of room
        paint(db, 2.6, 3.0, -40.0)
        out = dialogue.pause_runs([{"start": 1.8, "end": 2.6}], 0.22, db, 0.005, -75.0,
                                  [(1.0, 1.8), (1.95, 2.15), (2.6, 3.0)], -82.0)
        self.assertEqual(out, [])

    def test_stop_release_after_a_closure_belongs_to_the_word(self):
        db = paint(flat_db(3.0, -90.0), 1.0, 1.5, -35.0)
        paint(db, 1.56, 1.6, -55.0)         # "work" -> silent closure, then the "k" burst
        end = dialogue.speech_end_after(db, 0.005, 1.5, -80.0)
        self.assertGreaterEqual(end, 1.6)
        self.assertLess(end, 1.62)

    def test_release_after_a_short_tick_is_still_found(self):
        db = paint(flat_db(3.0, -90.0), 1.0, 1.5, -35.0)
        paint(db, 1.52, 1.53, -70.0)        # "prompt": a 10 ms tick, a second closure, then the "t"
        paint(db, 1.57, 1.62, -50.0)
        self.assertGreaterEqual(dialogue.speech_end_after(db, 0.005, 1.5, -80.0), 1.62)

    def test_breath_after_a_word_is_not_a_release(self):
        db = paint(flat_db(3.0, -90.0), 1.0, 1.5, -35.0)
        paint(db, 1.56, 1.9, -55.0)         # 340 ms event: a breath, not a release
        self.assertLess(dialogue.speech_end_after(db, 0.005, 1.5, -80.0), 1.52)

    def test_pause_is_cut_inside_a_padded_piece_with_margins(self):
        out = dialogue.cut_pauses([[0.9, 3.1]], [(1.8, 2.3)])
        self.assertEqual(len(out), 2)
        self.assertAlmostEqual(out[0][1], 1.83)
        self.assertAlmostEqual(out[1][0], 2.27)
        self.assertEqual(dialogue.cut_pauses([[0.9, 3.1]], [(1.8, 1.84)]), [[0.9, 3.1]])

    def test_small_gaps_merge_but_fenced_gaps_stay(self):
        kept = [[0.0, 1.0], [1.1, 2.0], [2.1, 3.0]]
        out, merged = dialogue.merge_small_gaps(kept, 0.25, [(2.02, 2.08)])
        self.assertEqual(out, [[0.0, 2.0], [2.1, 3.0]])
        self.assertEqual(merged, 1)

    def test_fenced_edge_moves_to_the_valley(self):
        db = paint(flat_db(2.0, -40.0), 1.02, 1.03, -80.0)
        out = dialogue.snap_to_valleys([[0.5, 1.0]], [(1.0, 1.5)], db, 0.005)
        self.assertAlmostEqual(out[0][1], 1.025, places=2)


class ReviewTest(unittest.TestCase):
    def ranges(self, *spans):
        return [{"srcStart": s, "srcEnd": e, "kept": k, "reason": r} for s, e, k, r in spans]

    def test_clean_cut_has_no_fix_items(self):
        db = paint(paint(flat_db(4.0), 0.5, 1.4, -40.0), 2.6, 3.5, -40.0)
        words = [W("Hello", 0.5, 1.4), W("there.", 2.6, 3.5)]
        r = dialogue.review_cut(self.ranges((0.0, 1.5, True, "speech"), (1.5, 2.5, False, "silence"),
                                            (2.5, 3.6, True, "speech")), words, db, 0.005, -87.0, -70.0, 4.0)
        self.assertNotIn("fix", r["counts"])
        self.assertEqual(r["joins"], 1)

    def test_cut_inside_a_word_is_flagged(self):
        db = paint(flat_db(4.0), 0.5, 2.0, -40.0)
        r = dialogue.review_cut(self.ranges((0.0, 1.2, True, "speech"), (1.2, 2.5, False, "silence"),
                                            (2.5, 3.6, True, "speech")), [], db, 0.005, -87.0, -70.0, 4.0)
        self.assertIn("tail_contact", [i["kind"] for i in r["items"]])

    def test_breath_level_join_is_not_a_fix(self):
        db = paint(flat_db(4.0), 0.5, 1.15, -40.0)
        paint(db, 1.15, 1.3, -76.0)          # breath: over room tone, under the sound line
        r = dialogue.review_cut(self.ranges((0.0, 1.2, True, "speech"), (1.2, 2.5, False, "silence"),
                                            (2.5, 3.6, True, "speech")), [], db, 0.005, -87.0, -70.0, 4.0)
        self.assertNotIn("fix", r["counts"])

    def test_dropped_final_line_and_repeat_are_reported(self):
        db = flat_db(6.0)
        words = [W("We", 0.5, 0.7), W("ship.", 0.7, 1.1), W("ship", 2.0, 2.4), W("it", 2.4, 2.6),
                 W("today.", 2.6, 3.0), W("Bye", 4.0, 4.3), W("now.", 4.3, 4.6)]
        r = dialogue.review_cut(self.ranges((0.0, 1.2, True, "speech"), (1.2, 1.9, False, "silence"),
                                            (1.9, 3.1, True, "speech"), (3.1, 6.0, False, "retake")),
                                words, db, 0.005, -87.0, -70.0, 6.0)
        kinds = [i["kind"] for i in r["items"]]
        self.assertIn("repeat_across_join", kinds)
        self.assertIn("final_line_removed", kinds)


if __name__ == "__main__":
    unittest.main()
