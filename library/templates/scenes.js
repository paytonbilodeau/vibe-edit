(function () {
  const escape = (value) =>
    String(value).replace(
      /[<>&"']/g,
      (c) =>
        ({
          "<": "&lt;",
          ">": "&gt;",
          "&": "&amp;",
          '"': "&quot;",
          "'": "&apos;",
        })[c],
    );
  const ink = "var(--ink)",
    accent = "var(--accent)",
    muted = "var(--muted)",
    deep = "var(--accentDeep)",
    surface = "var(--surface)",
    bg = "var(--bg)";
  const rect = (x, y, w, h, fill = surface, r = 0) =>
    `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${Math.max(0, h)}" rx="${r}" fill="${fill}"/>`;
  const line = (x, y, X, Y, color = muted, sw = 2) =>
    `<path d="M${x} ${y}L${X} ${Y}" fill="none" stroke="${color}" stroke-width="${sw}"/>`;
  const circle = (x, y, r, fill, stroke = "none", sw = 2) =>
    `<circle cx="${x}" cy="${y}" r="${Math.max(0, r)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
  const label = (
    x,
    y,
    str,
    size = 17,
    color = ink,
    mono = false,
    weight = 550,
  ) =>
    `<text x="${x}" y="${y}" class="${mono ? "mono" : size >= 34 ? "display" : "body"}" font-size="${size}" font-weight="${weight}" fill="${color}">${escape(str)}</text>`;
  const words = (x, y, str, size, width, color = ink) => {
    let rows = [""];
    for (const word of String(str).split(/\s+/)) {
      const i = rows.length - 1;
      if (rows[i] && (rows[i] + " " + word).length * size * 0.54 > width)
        rows.push(word);
      else rows[i] += (rows[i] ? " " : "") + word;
    }
    return rows
      .slice(0, 5)
      .map((s, i) => label(x, y + i * size * 1.07, s, size, color, false, 660))
      .join("");
  };
  const seq = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("");
  const grid = (x, y, w, h) =>
    seq(6, (i) => line(x, y + (h * i) / 5, x + w, y + (h * i) / 5, deep, 1)) +
    seq(9, (i) => line(x + (w * i) / 8, y, x + (w * i) / 8, y + h, deep, 1));
  const trace = (x, y, w, h, t, color) =>
    seq(46, (i) =>
      rect(
        x + (i * w) / 46,
        y -
          (h *
            (0.2 +
              0.8 * Math.abs(Math.sin(i * 0.29 + t) * Math.cos(i * 0.115)))) /
            2,
        w / 65,
        h *
          (0.2 + 0.8 * Math.abs(Math.sin(i * 0.29 + t) * Math.cos(i * 0.115))),
        color,
        2,
      ),
    );
  window.vibeScene = (slug, { title, detail }, t, W, H) => {
    const pad = W * 0.075,
      w = W - 2 * pad,
      mid = H * 0.52,
      top = mid - 140;
    const ease = (a) => 1 - Math.pow(1 - Math.max(0, Math.min(1, a)), 3);
    const p = ease(t / 0.85),
      q = ease((t - 0.18) / 1.1),
      dx = (1 - p) * 35;
    const names = detail.split(",").map((s) => s.trim());
    const heading = () => words(pad, top - 10, title, Math.min(48, w / 12), w);
    const list = (draw) => names.slice(0, 3).map(draw).join("");
    let art = "";
    switch (slug) {
      case "opening-statement":
        art =
          rect(pad, top, 8, 190 * p, accent) +
          words(pad + 30, top + 84 + dx, title, Math.min(88, w / 8), w - 35) +
          label(pad + 32, mid + 145, detail, 20, muted);
        break;
      case "question-window":
        art =
          rect(pad, top - 20, w, 300, surface, 20) +
          circle(pad + 40, top + 17, 6, accent) +
          label(pad + 60, top + 24, "OPEN QUESTION", 16, muted, true) +
          words(pad + 35, top + 103 + dx, title, Math.min(59, w / 10), w - 70) +
          label(pad + 35, top + 250, detail, 18, accent);
        break;
      case "chapter-cover":
        art =
          label(pad, mid + 74, "01", Math.min(240, w * 0.4), deep, true) +
          line(pad, mid + 101, pad + w * p, mid + 101, accent, 4) +
          label(pad, mid + 142, detail.toUpperCase(), 19, muted, true) +
          words(
            pad + w * 0.31,
            mid - 14 + dx,
            title,
            Math.min(75, w / 8),
            w * 0.68,
          );
        break;
      case "bar-study":
        art =
          heading() +
          list(
            (s, i) =>
              label(pad, top + 65 + i * 71, s, 20) +
              rect(
                pad + w * 0.29,
                top + 43 + i * 71,
                w * 0.61 * [0.84, 0.52, 0.69][i] * ease(t / 0.9 - i * 0.15),
                27,
                i === 1 ? accent : muted,
                3,
              ),
          );
        break;
      case "count-up":
        art =
          label(pad, top + 22, title.toUpperCase(), 20, muted, true) +
          label(
            pad,
            mid + 85,
            Math.round((Number(detail) || 24) * q)
              .toString()
              .padStart(2, "0"),
            175,
            accent,
            true,
          ) +
          line(pad, mid + 130, pad + w, mid + 130) +
          seq(21, (i) =>
            rect(
              pad + (i * w) / 21,
              mid + 145,
              3,
              i % 5 ? 10 : 22,
              i / 21 < q ? accent : deep,
            ),
          );
        break;
      case "signal-trace":
        art =
          heading() +
          grid(pad, top + 38, w, 185) +
          trace(pad, top + 132, w * q, 152, t * 0.5, accent) +
          label(pad, top + 260, detail, 18, muted, true);
        break;
      case "step-sequence":
        art =
          heading() +
          list((s, i) => {
            const x = pad + (i * w) / 3;
            return (
              rect(
                x,
                mid - 40,
                w / 3 - 8,
                132,
                i === Math.min(2, Math.floor(t)) ? deep : surface,
                8,
              ) +
              label(x + 15, mid + 1, "0" + (i + 1), 18, accent, true) +
              label(x + 15, mid + 58 + dx, s, Math.min(34, w / 15))
            );
          });
        break;
      case "route-map":
        art =
          heading() +
          list((s, i) => {
            const x = pad + 36 + (i * (w - 78)) / 2,
              y = mid + (i === 1 ? -33 : 38);
            return (
              (i < 2
                ? line(
                    x,
                    y,
                    x + (w - 78) / 2,
                    mid + (i === 0 ? -33 : 38),
                    deep,
                    11,
                  )
                : "") +
              circle(x, y, 17, accent) +
              label(x - 22, y + 57, s, 22)
            );
          }) +
          circle(
            pad + 36 + (w - 78) * q,
            mid + 38 - 71 * (1 - Math.abs(2 * q - 1)),
            8,
            ink,
          );
        break;
      case "checklist":
        art =
          heading() +
          list(
            (s, i) =>
              rect(
                pad,
                top + 36 + i * 68,
                34,
                34,
                ease(t - i * 0.35) > 0.5 ? deep : surface,
                6,
              ) +
              label(
                pad + 6,
                top + 63 + i * 68,
                t > i * 0.35 ? "✓" : "",
                24,
                accent,
              ) +
              label(pad + 59, top + 64 + i * 68, s, 27) +
              line(pad, top + 82 + i * 68, pad + w, top + 82 + i * 68, deep),
          );
        break;
      case "split-verdict":
        art =
          heading() +
          list((s, i) => {
            const x = pad + (i * w) / 2;
            return (
              rect(x, mid - 66, w / 2 - 6, 190, i ? deep : surface, 10) +
              label(x + 20, mid - 22, s, 24, i ? accent : ink) +
              trace(
                x + 20,
                mid + 49,
                w / 2 - 46,
                i ? 65 : 100,
                t * 0.5,
                i ? accent : muted,
              )
            );
          });
        break;
      case "delta-meter":
        art =
          heading() +
          list(
            (s, i) =>
              label(pad, mid - 53 + i * 100, s, 23) +
              seq(22, (k) =>
                rect(
                  pad + (k * w) / 22,
                  mid - 27 + i * 100,
                  w / 22 - 5,
                  37,
                  k < (i ? 8 : 18) * q ? (i ? accent : muted) : deep,
                  2,
                ),
              ),
          );
        break;
      case "overlay-wipe": {
        const b = pad + w * (0.18 + 0.66 * q);
        art =
          heading() +
          rect(pad, mid - 63, w, 193, surface) +
          grid(pad, mid - 63, w, 193) +
          rect(pad, mid - 63, b - pad, 193, deep) +
          line(b, mid - 63, b, mid + 130, accent, 4) +
          circle(b, mid + 32, 12, accent) +
          label(pad + 16, mid + 102, names[1] || "Revised", 21) +
          label(pad + w - 101, mid + 102, names[0], 18, muted);
        break;
      }
      case "command-palette":
        art =
          rect(pad, top + 9, w, 224, surface, 15) +
          label(pad + 25, top + 63, "⌕   " + title, 31) +
          line(pad, top + 89, pad + w, top + 89, deep) +
          rect(pad + 13, top + 107, w - 26, 86, deep, 9) +
          label(
            pad + 32,
            top + 163,
            detail.slice(0, Math.ceil(q * detail.length)),
            Math.min(36, w / 15),
            accent,
          );
        break;
      case "panel-focus":
        art =
          heading() +
          rect(pad, mid - 61, w, 190, surface, 12) +
          label(pad + 21, mid - 12, detail, 24) +
          rect(pad + 22, mid + 45, w - 44, 6, deep, 3) +
          rect(pad + 22, mid + 45, (w - 44) * q * 0.72, 6, accent) +
          circle(pad + 22 + (w - 44) * q * 0.72, mid + 47, 15, ink);
        break;
      case "shortcut-chord":
        art =
          heading() +
          list((s, i) => {
            const x = pad + i * w * 0.44;
            return (
              rect(x, mid - 36, w * 0.34, 134, deep, 16) +
              rect(x, mid - 45 + 8 * (1 - q), w * 0.34, 131, surface, 15) +
              label(x + 17, mid + 34, s, Math.min(52, w / 12), accent, true) +
              (i === 0 ? label(x + w * 0.36, mid + 32, "+", 30, muted) : "")
            );
          });
        break;
      case "margin-note":
        art =
          line(pad + 37, top - 9, pad + 37, mid + 165, accent, 2) +
          label(pad + 59, top + 27, detail.toUpperCase(), 16, muted, true) +
          words(pad + 59, mid + dx, title, Math.min(82, w / 8), w - 65) +
          line(
            pad + 59,
            mid + 100,
            pad + 59 + (w - 80) * q,
            mid + 100,
            accent,
            5,
          );
        break;
      case "focus-ring":
        art =
          heading() +
          grid(pad, mid - 66, w, 201) +
          trace(pad, mid + 33, w, 77, 0, muted) +
          circle(pad + w * 0.57, mid + 28, 68 + dx, "none", accent, 5) +
          label(pad, mid + 169, detail, 18, accent, true);
        break;
      case "quote-sheet":
        art =
          label(pad, mid + 2, "“", 180, accent) +
          words(
            pad + w * 0.14,
            mid - 30 + dx,
            title,
            Math.min(66, w / 10),
            w * 0.85,
          ) +
          label(
            pad + w * 0.14,
            mid + 145,
            detail.toUpperCase(),
            18,
            muted,
            true,
          );
        break;
      case "phrase-reveal": {
        let ws = title.split(" ");
        art =
          label(pad, top + 25, detail.toUpperCase(), 17, accent, true) +
          words(
            pad,
            mid + 10,
            ws.slice(0, Math.max(1, Math.ceil(t * 3))).join(" "),
            Math.min(69, w / 8),
            w,
          );
        break;
      }
      case "speaker-strap":
        art =
          grid(pad, top, w, 245) +
          rect(pad, mid + 40, w * 0.88 * p, 118, surface) +
          rect(pad, mid + 40, 7, 118, accent) +
          label(pad + 25, mid + 96, title, Math.min(48, w / 12)) +
          label(pad + 26, mid + 132, detail, 21, muted);
        break;
      case "keyword-track": {
        const ws = title.split(" "),
          i = Math.min(ws.length - 1, Math.floor(t * 1.4));
        art =
          label(pad, top + 30, detail.toUpperCase(), 16, muted, true) +
          rect(pad, mid - 52, w, 123, deep, 14) +
          label(pad + 22, mid + 33, ws[i], 65, accent) +
          seq(ws.length, (j) =>
            rect(
              pad + (j * w) / ws.length,
              mid + 92,
              w / ws.length - 5,
              4,
              j <= i ? accent : surface,
            ),
          );
        break;
      }
      case "page-turn":
        art =
          rect(pad, top, w, 272, deep, 4) +
          rect(pad + 24 * (1 - q), top + 17 * (1 - q), w * q, 272, surface, 4) +
          line(pad + w * q, top, pad + w * q, top + 272, accent, 4) +
          label(pad + 23, top + 53, title.toUpperCase(), 19, accent, true) +
          words(pad + 23, mid + 57, detail, Math.min(78, w / 9), w - 46);
        break;
      case "track-slide":
        art =
          seq(5, (i) =>
            rect(
              pad + (1 - ease(t - i * 0.12)) * w,
              top + i * 57,
              w * (1 - i * 0.075),
              44,
              i % 2 ? surface : deep,
              5,
            ),
          ) + words(pad + 18, mid + 28, title, Math.min(68, w / 9), w - 26);
        break;
      case "iris-cut":
        art =
          circle(W / 2, mid, Math.min(w * 0.4, 194) * p, deep) +
          circle(W / 2, mid, Math.min(w * 0.35, 166) * q, "none", accent, 2) +
          label(pad, top - 2, detail.toUpperCase(), 18, muted, true) +
          words(pad + 10, mid + 27, title, Math.min(76, w / 9), w);
        break;
    }
    return art;
  };
})();
