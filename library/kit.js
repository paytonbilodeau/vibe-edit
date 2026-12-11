(function () {
  const params = new URLSearchParams(location.search),
    stage = document.getElementById("stage");
  const DEFAULT = "clean-studio-dark";
  let template,
    style,
    props,
    clock,
    cam,
    aspect = params.get("aspect") || "16:9",
    seconds = Math.max(0, Number(params.get("t") || 1.5));
  let frame = 0,
    playing = false,
    origin = 0;
  const safeHex = (v) => /^#[0-9a-f]{3,8}$/i.test(v);
  function draw() {
    if (!style || !template) return;
    const portrait = aspect === "9:16",
      W = portrait ? 630 : 1000,
      H = portrait ? 1120 : 562.5;
    const stroked =
      style.cardStyle === "lit-edge" ? "var(--accent)" : "var(--accentDeep)";
    const fill = style.cardStyle === "none" ? "none" : "var(--surface)";
    const texture = style.backgroundTexture;
    let extra = "";
    if (texture === "centre-glow" || texture === "floor-wash")
      extra = `<ellipse cx="50%" cy="${texture === "floor-wash" ? "110%" : "50%"}" rx="65%" ry="55%" fill="url(#wash)"/>`;
    if (texture === "grain")
      extra =
        '<rect width="100%" height="100%" filter="url(#paper)" opacity=".14"/>';
    const inset = style.cardStyle === "lifted" ? 12 : 0;
    const body = window.vibeScene(template.slug, props, seconds, W, H);
    stage.innerHTML = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Motion composition"><defs><radialGradient id="wash"><stop stop-color="var(--accentDeep)" stop-opacity=".8"/><stop offset="1" stop-color="var(--bg)" stop-opacity="0"/></radialGradient><filter id="paper"><feTurbulence type="fractalNoise" baseFrequency=".75" numOctaves="2" stitchTiles="stitch"/></filter></defs><rect width="${W}" height="${H}" fill="var(--bg)"/>${extra}${inset ? `<rect x="38" y="${H * 0.19 + inset}" width="${W - 66}" height="${H * 0.65}" rx="12" fill="#000" opacity=".26"/>` : ""}<rect x="30" y="${H * 0.19}" width="${W - 60}" height="${H * 0.65}" rx="10" fill="${fill}" fill-opacity=".27" stroke="${style.cardStyle === "lit-edge" ? stroked : "none"}"/>${style.cardStyle === "accent-line" ? `<path d="M30 ${H * 0.19}h${W - 60}" stroke="var(--accent)" stroke-width="4"/>` : ""}<g opacity="${clock?.ink ?? 1}">${body}</g>${cam ? `<rect x="${W * 0.76}" y="${H * 0.835}" width="${W * 0.165}" height="${H * 0.12}" rx="8" fill="var(--surface)" stroke="var(--accentDeep)"/><text x="${W * 0.8}" y="${H * 0.906}" class="mono" font-size="16" fill="var(--muted)">CAM</text>` : ""}</svg>`;
  }
  function tokens(value) {
    if (!value?.palette || !value.fonts) return;
    style = value;
    for (const [k, v] of Object.entries(value.palette))
      if (safeHex(v)) stage.style.setProperty("--" + k, v);
    for (const [k, v] of Object.entries(value.fonts))
      stage.style.setProperty("--" + k, v);
    cam = value.faceCamSlot;
  }
  function seek(t) {
    seconds = Math.max(
      0,
      Math.min(template?.defaultDurationSec || 4, Number(t) || 0),
    );
    clock?.timeline?.time(seconds, false);
    draw();
  }
  window.vibeSeek = seek;
  window.vibeSetTokens = (value) => { tokens(value); draw(); };
  window.vibeSetProps = (value) => {
    if (!props || !value) return;
    for (const key of ["title","detail"])
      if (typeof value[key] === "string") props[key] = value[key].slice(0,250);
    draw();
  };
  function stop() {
    playing = false;
    cancelAnimationFrame(frame);
  }
  function play() {
    stop();
    playing = true;
    origin = performance.now() - seconds * 1000;
    let reported = 0;
    function tick(now) {
      if (!playing) return;
      seek(((now - origin) / 1000) % (template?.defaultDurationSec || 4));
      if (parent !== window && now - reported >= 80) {
        parent.postMessage({ type: "vibe:time", time: seconds }, "*");
        reported = now;
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  window.addEventListener("message", (event) => {
    if (
      event.source !== parent ||
      !event.data ||
      event.data.type !== "vibe:preview"
    )
      return;
    const msg = event.data;
    if (msg.tokens) tokens(msg.tokens);
    if (msg.props) window.vibeSetProps(msg.props);
    if (msg.aspect) aspect = msg.aspect;
    if (typeof msg.time === "number") seek(msg.time);
    if (msg.play === true) play();
    if (msg.play === false) stop();
    draw();
  });
  async function start() {
    const catalog = await (await fetch("../catalog.json")).json();
    template = catalog.find((t) => t.slug === params.get("slug")) || catalog[0];
    props = { ...template.defaults };
    try {
      Object.assign(props, JSON.parse(params.get("props") || "{}"));
    } catch {}
    for (const k of ["title", "detail"])
      props[k] = String(props[k]).slice(0, 250);
    const id = params.get("style") || DEFAULT;
    let value;
    if (![DEFAULT, "crisp-paper-light"].includes(id)) {
      try {
        const data = await (await fetch("/api/library/styles")).json();
        value = data.styles.find((s) => s.id === id);
      } catch {}
    }
    tokens(
      value ||
        (await (
          await fetch(
            "../styles/" +
              (id === "crisp-paper-light" ? id : DEFAULT) +
              ".json",
          )
        ).json()),
    );
    if (params.has("cam")) cam = params.get("cam") === "1";
    if (window.gsap) {
      clock = { ink: 0.65 };
      clock.timeline = window.gsap
        .timeline({ paused: true })
        .to(clock, { ink: 1, duration: 0.32, ease: "power2.out" });
    }
    seek(seconds);
    window.vibeReady = true;
    if (parent !== window) parent.postMessage({ type: "vibe:ready" }, "*");
  }
  start().catch(() => {
    stage.textContent = "Unable to load the motion template.";
  });
})();
