import { useEffect, useRef, useState } from "react";
import { Copy, Download, LockKeyhole, Sparkles, Upload } from "lucide-react";
import type { MotionTemplate, StyleTokens } from "@vibe-edit/shared";
import { api, useStudio, download } from "./studio";
import { PreviewCard } from "./PreviewCard";
import { Sheet } from "./components";
import { styleSlug } from "./format";

/** Plain names for the palette slots. */
const SWATCH_NAMES: Record<string, string> = {
  bg: "Background",
  surface: "Panel",
  ink: "Text",
  muted: "Subtle text",
  accent: "Accent",
  accentDeep: "Accent dark",
};

const REVERSE_STYLE_PROMPT = `Analyze the attached reference video or screenshots using structural design extraction (do not copy logos, text, or copyrighted artwork). Return ONLY valid JSON matching this exact Vibe Edit StyleTokens schema so I can import it into Style Lab:

{
  "id": "custom-style-slug",
  "name": "Original Style Name",
  "mode": "dark",
  "palette": {
    "bg": "#0B0C0C",
    "surface": "#151817",
    "ink": "#F2F0EF",
    "muted": "#9CA8A1",
    "accent": "#72DFA5",
    "accentDeep": "#0F583D"
  },
  "fonts": {
    "display": "Instrument Sans, Arial, sans-serif",
    "body": "Inter, Arial, sans-serif",
    "mono": "JetBrains Mono, monospace"
  },
  "cardStyle": "flat",
  "backgroundTexture": "centre-glow",
  "faceCamSlot": false,
  "neverList": [
    "No captions outside safe margins",
    "No idle bounce while numbers are read"
  ],
  "pacingRules": {
    "maxConsecutiveAnimations": 2,
    "minHoldSec": 1.6,
    "maxSfxPer30s": 2,
    "sfxLevelLuUnderVoice": [-22, -16]
  }
}

Allowed cardStyle values: "none", "flat", "lifted", "accent-line", "lit-edge".
Allowed backgroundTexture values: "flat", "centre-glow", "floor-wash", "grain".
Match the reference's real palette, font mood, card treatment, and pacing.`;
type Exported = {
  skillMarkdown: string;
  tokensJson: string;
  folderPath: string;
};
const palettes: Record<string, StyleTokens["palette"]> = {
  "Vibe Edit Dark": {
    bg: "#0B0C0C",
    surface: "#141515",
    ink: "#F2F0EF",
    muted: "#ABBCB0",
    accent: "#72DFA5",
    accentDeep: "#0F583D",
  },
  "Crisp Paper Light": {
    bg: "#F2F0EF",
    surface: "#FBFEFF",
    ink: "#0B0D0C",
    muted: "#506158",
    accent: "#0F583D",
    accentDeep: "#D5E4D9",
  },
  Ember: {
    bg: "#191212",
    surface: "#2C2020",
    ink: "#FFF4E8",
    muted: "#CEB9AB",
    accent: "#FF9467",
    accentDeep: "#733F30",
  },
  Cobalt: {
    bg: "#0F1827",
    surface: "#1D2B3E",
    ink: "#F0F7FE",
    muted: "#AEC0D9",
    accent: "#8EBEFF",
    accentDeep: "#284A79",
  },
  Monochrome: {
    bg: "#111111",
    surface: "#212121",
    ink: "#FFFFFF",
    muted: "#BEBEBE",
    accent: "#E0E0E0",
    accentDeep: "#454545",
  },
};
const textures = ["flat", "centre-glow", "floor-wash", "grain"] as const,
  cards = ["none", "flat", "lifted", "accent-line", "lit-edge"] as const;
function isStyle(value: unknown): value is StyleTokens {
  const s = value as StyleTokens | undefined;
  return (
    !!s &&
    typeof s.name === "string" &&
    ["dark", "light"].includes(s.mode) &&
    !!s.palette &&
    Object.keys(palettes.Ember).every((k) =>
      /^#[a-f0-9]{6}$/i.test(s.palette[k as keyof StyleTokens["palette"]]),
    ) &&
    !!s.fonts &&
    [s.fonts.display, s.fonts.body, s.fonts.mono].every(
      (v) => typeof v === "string",
    ) &&
    cards.includes(s.cardStyle) &&
    textures.includes(s.backgroundTexture) &&
    typeof s.faceCamSlot === "boolean" &&
    Array.isArray(s.neverList) &&
    s.neverList.every((v) => typeof v === "string") &&
    !!s.pacingRules &&
    [
      s.pacingRules.maxConsecutiveAnimations,
      s.pacingRules.minHoldSec,
      s.pacingRules.maxSfxPer30s,
    ].every(Number.isFinite) &&
    Array.isArray(s.pacingRules.sfxLevelLuUnderVoice) &&
    s.pacingRules.sfxLevelLuUnderVoice.length === 2 &&
    s.pacingRules.sfxLevelLuUnderVoice.every(Number.isFinite)
  );
}
export function StyleLab() {
  const { project, run, patch, busy, setError } = useStudio(),
    [styles, setStyles] = useState<StyleTokens[]>([]),
    [style, setStyle] = useState<StyleTokens>(),
    [templates, setTemplates] = useState<MotionTemplate[]>([]),
    [palette, setPalette] = useState("Custom"),
    [exp, setExp] = useState<Exported>(),
    [copied, setCopied] = useState(""),
    [reverseOpen, setReverseOpen] = useState(false),
    [pasteJson, setPasteJson] = useState(""),
    [notice, setNotice] = useState(""),
    [dragging, setDragging] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    Promise.all([
      api<{ styles: StyleTokens[] }>("library/styles"),
      api<{ templates: MotionTemplate[] }>("library/templates"),
    ])
      .then(([s, t]) => {
        if (live) {
          setStyles(s.styles);
          setStyle(
            s.styles.find((x) => x.id === project?.config.activeStyleId) ||
              s.styles[0],
          );
          setTemplates(t.templates);
        }
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [project?.id, setError]);
  function edit(delta: Partial<StyleTokens>) {
    setStyle((s) => (s ? { ...s, ...delta } : s));
    setExp(undefined);
  }
  /** Save the style under an id made from its name, so locking again updates the same skill. */
  async function lock() {
    if (!style) return;
    const id = styleSlug(style.name);
    const { style: s } = await api<{ style: StyleTokens }>(
      "library/styles",
      "POST",
      {
        ...style,
        id,
        name: style.name.trim(),
      },
    );
    const data = await api<Exported>(
      "library/styles/" + encodeURIComponent(s.id) + "/export-skill",
    );
    const updated = styles.some((x) => x.id === s.id);
    setStyles((old) => [...old.filter((x) => x.id !== s.id), s]);
    setStyle(s);
    setNotice(
      updated
        ? `Updated the skill “${s.id}”.`
        : `Saved the skill “${s.id}”. Lock again after changes to update it.`,
    );
    const rules=project?.rules.map(r=>r.rule).filter(rule=>!data.skillMarkdown.includes(rule))||[];
    setExp(rules.length?{...data,skillMarkdown:data.skillMarkdown.trimEnd()+"\n\n## Permanent project rules\n\n"+rules.map(rule=>"- "+rule.replaceAll("\n","\n  ")).join("\n")+"\n"}:data);
    if (project) await patch("config", { activeStyleId: s.id });
  }
  async function exportVibeKit() {
    if (!style) return;
    const saved = styles.some((s) => s.id === style.id)
      ? style
      : (
          await api<{ style: StyleTokens }>("library/styles", "POST", {
            ...style,
            id: style.id.replace(/[^\w-]+/g, "-") || "studio-kit",
          })
        ).style;
    const q = project ? `?projectId=${encodeURIComponent(project.id)}` : "";
    const { kit } = await api<{ kit: unknown }>(
      `library/kits/${encodeURIComponent(saved.id)}${q}`,
    );
    download(
      `${saved.id}.vibe-kit.json`,
      JSON.stringify(kit, null, 2),
      "application/json",
    );
  }
  /** Read a dropped or chosen style file: a shareable kit is saved, plain style tokens load for preview. */
  async function importText(text: string, from: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`${from} is not valid JSON. Export the style again and try once more.`);
    }
    const kit = raw as { format?: string; style?: unknown };
    if (kit && kit.format === "vibe-kit" && isStyle(kit.style)) {
      const res = await api<{ style: StyleTokens }>("library/kits/import", "POST", raw);
      setStyles((old) => [...old.filter((x) => x.id !== res.style.id), res.style]);
      setStyle(res.style);
      setPalette("Custom");
      setExp(undefined);
      setNotice(`Imported the style “${res.style.name}”.`);
      return;
    }
    if (!isStyle(raw))
      throw new Error("This file needs Vibe Edit style tokens or a .vibe-kit.json bundle.");
    setStyle({ ...raw, id: styleSlug(raw.name) });
    setPalette("Custom");
    setExp(undefined);
    setNotice(`Loaded “${raw.name}”. Lock it to save it as a skill.`);
  }
  if (!style) return <p>Loading starter styles…</p>;
  return (
    <div className="lab-grid">
      <section
        className={"panel" + (dragging ? " drop-target" : "")}
        onDragOver={(e) => {
          if (![...e.dataTransfer.types].includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDragging(false);
          const f = [...e.dataTransfer.files].find((x) => /\.json$/i.test(x.name));
          if (f) void run(async () => importText(await f.text(), f.name));
        }}
      >
        <header>
          <h2>Style controls</h2>
        </header>
        <div className="inset stack">
          <label>
            Starter or saved style
            <select
              value={style.id}
              onChange={(e) => {
                setStyle(styles.find((s) => s.id === e.target.value));
                setPalette("Custom");
                setExp(undefined);
              }}
            >
              {styles.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              {!styles.some((s) => s.id === style.id) && (
                <option value={style.id}>{style.name}</option>
              )}
            </select>
          </label>
          <label>
            Style name
            <input
              value={style.name}
              onChange={(e) => edit({ name: e.target.value })}
            />
          </label>
          <label>
            Palette
            <select
              value={palette}
              onChange={(e) => {
                const k = e.target.value;
                setPalette(k);
                if (palettes[k])
                  edit({
                    palette: palettes[k],
                    mode: k === "Crisp Paper Light" ? "light" : "dark",
                  });
              }}
            >
              {[...Object.keys(palettes), "Custom"].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <div className="swatches">
            {Object.entries(style.palette).map(([k, v]) => (
              <label key={k}>
                <input
                  type="color"
                  aria-label={(SWATCH_NAMES[k] || k) + " color"}
                  value={v}
                  onChange={(e) => {
                    edit({
                      palette: { ...style.palette, [k]: e.target.value },
                    });
                    setPalette("Custom");
                  }}
                />
                {SWATCH_NAMES[k] || k}
              </label>
            ))}
          </div>
          <div className="two">
            <label>
              Background
              <select
                value={style.backgroundTexture}
                onChange={(e) =>
                  edit({
                    backgroundTexture: e.target
                      .value as StyleTokens["backgroundTexture"],
                  })
                }
              >
                {textures.map((v) => (
                  <option key={v} value={v}>
                    {v.replace("-", " ")}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Card style
              <select
                value={style.cardStyle}
                onChange={(e) =>
                  edit({
                    cardStyle: e.target.value as StyleTokens["cardStyle"],
                  })
                }
              >
                {cards.map((v) => (
                  <option key={v} value={v}>
                    {v.replace("-", " ")}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Font pairing
            <select
              value={style.fonts.display}
              onChange={(e) =>
                edit({
                  fonts: {
                    ...style.fonts,
                    display: e.target.value,
                    body: e.target.value.startsWith("Georgia")
                      ? "Arial, sans-serif"
                      : e.target.value,
                  },
                })
              }
            >
              {[
                ...new Set([
                  style.fonts.display,
                  "Instrument Sans, Arial, sans-serif",
                  "Georgia, serif",
                  "Verdana, sans-serif",
                  "Courier New, monospace",
                ]),
              ].map((v) => (
                <option key={v} value={v}>
                  {v.split(",")[0]} /{" "}
                  {v.startsWith("Georgia") ? "Arial" : v.split(",")[0]}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={style.faceCamSlot}
              onChange={(e) => edit({ faceCamSlot: e.target.checked })}
            />
            Face-cam slot
          </label>
          <label>
            Never list
            <textarea
              value={style.neverList.join("\n")}
              onChange={(e) => edit({ neverList: e.target.value.split("\n") })}
            />
          </label>
          <button
            className="primary"
            disabled={busy || !style.name.trim()}
            title={`Saves the skill “${styleSlug(style.name)}”. Locking again updates it.`}
            onClick={() => void run(lock)}
          >
            <LockKeyhole size={15} />
            Lock style as a skill
          </button>
          {notice && (
            <p className="lab-notice" role="status">
              {notice}
            </p>
          )}
          <button onClick={() => setReverseOpen(true)}>
            <Sparkles size={14} />
            Copy style from a reference (with your AI)
          </button>
          <button onClick={() => void run(exportVibeKit)} disabled={busy}>
            <Download size={14} />
            Export Shareable .vibe-kit.json
          </button>
          <button onClick={() => file.current?.click()}>
            <Upload size={14} />
            Import a style file
          </button>
          <small>
            Or drop a style-tokens.json or .vibe-kit.json on this panel. A kit brings the style, its templates
            and rules.
          </small>
          <input
            hidden
            ref={file}
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void run(async () => importText(await f.text(), f.name));
            }}
          />
        </div>
      </section>
      <div className="stack">
        <section className="panel">
          <header>
            <h2>Live style preview</h2>
          </header>
          {templates
            .filter((_, i) => i === 0 || i === 3)
            .map((t) => (
              <PreviewCard
                key={t.id}
                template={t}
                aspect="16:9"
                tokens={style}
              />
            ))}
        </section>
        {exp && (
          <section className="panel">
            <header>
              <h2>Portable skill</h2>
            </header>
            <div className="inset stack">
              <code>{exp.folderPath}</code>
              {[
                ["SKILL.md", exp.skillMarkdown, "text/markdown"],
                ["style-tokens.json", exp.tokensJson, "application/json"],
              ].map(([name, body, type]) => (
                <div key={name}>
                  <details>
                    <summary>{name}</summary>
                    <pre>{body}</pre>
                  </details>
                  <div className="toolbar">
                    <button
                      onClick={() =>
                        void run(async () => {
                          await navigator.clipboard.writeText(body);
                          setCopied(name);
                        })
                      }
                    >
                      <Copy size={13} />
                      {copied === name ? "Copied" : "Copy"}
                    </button>
                    <button onClick={() => download(name, body, type)}>
                      <Download size={13} />
                      Download
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      {reverseOpen && (
        <Sheet
          modal
          title="Copy style from a reference"
          close={() => setReverseOpen(false)}
        >
          <div className="sheet-body stack">
            <p>
              Give your AI this prompt with 3 to 5 screenshots or a short clip of the reference. Paste its JSON
              reply below to preview the style on the templates.
            </p>
            <pre>{REVERSE_STYLE_PROMPT}</pre>
            <div className="toolbar">
              <button
                onClick={() =>
                  void run(async () => {
                    await navigator.clipboard.writeText(REVERSE_STYLE_PROMPT);
                    setCopied("reverse");
                  })
                }
              >
                <Copy size={13} />
                {copied === "reverse"
                  ? "Prompt copied"
                  : "Copy extraction prompt"}
              </button>
            </div>
            <label>
              Paste returned style-tokens.json
              <textarea
                placeholder='{ "id": "...", "name": "...", "mode": "dark", ... }'
                value={pasteJson}
                onChange={(e) => setPasteJson(e.target.value)}
              />
            </label>
            <button
              className="primary"
              disabled={!pasteJson.trim()}
              onClick={() =>
                void run(async () => {
                  const raw = pasteJson
                    .trim()
                    .replace(/^```(?:json)?\s*/i, "")
                    .replace(/\s*```$/, "");
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(raw);
                  } catch {
                    throw new Error("That JSON is incomplete. Paste the whole reply.");
                  }
                  if (!isStyle(parsed))
                    throw new Error("That JSON is missing style fields. Paste the whole reply, or ask your AI to follow the prompt exactly.");
                  setStyle({ ...parsed, id: styleSlug(parsed.name) });
                  setNotice(`Loaded “${parsed.name}”. Lock it to save it as a skill.`);
                  setPalette("Custom");
                  setExp(undefined);
                  setPasteJson("");
                  setReverseOpen(false);
                })
              }
            >
              Preview this style
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}
