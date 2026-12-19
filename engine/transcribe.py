"""Check recognition independently of any cut, project or render."""
import argparse
import re
import sys
import tempfile
from pathlib import Path

from engine import cut_engine as cut, sounddet
from engine.common import EngineError, emit, install_cancel_handler, log


def read(src: Path, language: str):
    if not re.fullmatch("auto|[a-z]{2,3}", language):
        raise EngineError("Use auto or a language code such as es.")
    wanted, model = cut.first_choice_backend()
    details, failures = {}, []
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        wav, _ = cut.extract_analysis(src, root)
        db, _, _ = sounddet.wav_levels(wav)
        key = cut._cache_file(src, "words-v2", wanted, model, "raw", cut.TRANSCRIBE_OPTIONS, language)
        words, backend = cut.recognize_recording(wav, root, failures, language, details, db,
                                                  sounddet.WINDOW_MS/1000, key, wanted, False)
    if words is None:
        raise EngineError("No recognizer ran. Check vibe-edit doctor. " + "; ".join(failures))
    used = (details.get("language") or "auto") if language == "auto" else language
    return dict(language=used, languageDetected=language == "auto" and used != "auto",
                transcriber=backend, words=words)


if __name__ == "__main__":
    install_cancel_handler()
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("--language", default="auto")
    args = parser.parse_args()
    try:
        emit(read(args.source, args.language))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
