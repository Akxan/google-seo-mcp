// Motion for the landing page. All of it is enhancement: the page reads top to bottom without this file,
// and the classes that hide things for an entrance (set by the inline script in <head>) are dropped again
// if this file never runs.
(() => {
  const root = document.documentElement;
  window.__site = 1;
  root.classList.add("js");
  const anim = root.classList.contains("anim");
  const fine = matchMedia("(hover: hover) and (pointer: fine)").matches;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const frames = []; // functions run once per animation frame

  /* ---------- Text split into words or letters, so each piece can rise on its own ---------- */
  const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(root.lang || "en", { granularity: "word" }) : null;
  function pieces(text, mode) {
    if (mode === "chars") return [...text];
    if (!segmenter) return text.split(/(\s+)/);
    const out = [];
    for (const { segment, isWordLike } of segmenter.segment(text)) {
      const prev = out[out.length - 1];
      // Punctuation stays with the word before it, so a comma never starts a line.
      if (!isWordLike && segment.trim() && prev && prev.trim()) out[out.length - 1] += segment;
      else out.push(segment);
    }
    return out;
  }
  function split(el) {
    const mode = el.dataset.split || (el.hasAttribute("data-kinetic") ? "chars" : "words");
    let i = 0;
    const walk = (node) => {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 1) { if (child.getAttribute("aria-hidden") !== "true") walk(child); continue; }
        if (child.nodeType !== 3 || !child.nodeValue.trim()) continue;
        const frag = document.createDocumentFragment();
        for (const piece of pieces(child.nodeValue, mode)) {
          if (!piece.trim()) { frag.append(piece); continue; }
          const outer = document.createElement("span"), inner = document.createElement("span");
          outer.className = mode === "chars" ? "ch" : "w";
          inner.textContent = piece;
          inner.style.setProperty("--i", i++);
          outer.append(inner);
          frag.append(outer);
        }
        child.replaceWith(frag);
      }
    };
    walk(el);
  }
  if (anim) {
    for (const el of $$("[data-split], [data-kinetic]")) {
      // Screen readers get the sentence, not the pieces.
      const host = el.closest("h1, h2");
      if (host && !host.hasAttribute("aria-label")) host.setAttribute("aria-label", host.textContent.replace(/\s+/g, " ").trim());
      split(el);
    }
    for (const group of $$("[data-stagger]")) [...group.children].forEach((child, i) => { child.setAttribute("data-reveal", ""); child.style.setProperty("--i", i); });
    for (const list of $$(".tools")) [...list.children].forEach((li, i) => li.style.setProperty("--i", i));
  }

  /* ---------- Entrances ---------- */
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { entry.target.classList.add("in"); seen.unobserve(entry.target); }
  }, { rootMargin: "0px 0px -10% 0px", threshold: 0.01 });

  function countUp(el) {
    const end = Number(el.textContent);
    if (!anim || !Number.isFinite(end)) return;
    const t0 = performance.now(), ms = 900 + Math.min(900, end * 9);
    (function step(now) {
      const t = clamp((now - t0) / ms);
      el.textContent = Math.round(end * (1 - Math.pow(2, -10 * t)) / (1 - Math.pow(2, -10)));
      if (t < 1) requestAnimationFrame(step); else el.textContent = end;
    })(t0);
  }
  const counted = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { countUp(entry.target); counted.unobserve(entry.target); }
  }, { threshold: 0.6 });

  function begin() {
    root.classList.add("ready");
    for (const el of $$("[data-split], [data-kinetic], [data-reveal], .poem")) seen.observe(el);
    for (const el of $$("[data-count]")) counted.observe(el);
    measure();
  }

  /* ---------- Top bar and progress line ---------- */
  const top = $(".top"), bar = $(".progress");
  let lastY = window.scrollY;
  function onScroll() {
    const y = window.scrollY, max = root.scrollHeight - window.innerHeight;
    if (bar) bar.style.transform = `scaleX(${max > 0 ? clamp(y / max) : 0})`;
    if (!top) return;
    top.classList.toggle("is-solid", y > 40);
    if (Math.abs(y - lastY) > 8) { top.classList.toggle("is-hidden", y > lastY && y > 360); lastY = y; }
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  /* ---------- Wheel scrolling that glides ---------- */
  // A mouse wheel moves a page in steps, and everything here that follows the scroll (the ring, the ridges)
  // would step with it. So with a mouse or trackpad the page is eased toward where the wheel has asked it
  // to go. Touch screens keep their own momentum, which nothing written here would improve; the keyboard,
  // the scrollbar and links to a section stay native too, and the glide picks up from wherever they leave
  // the page. First in the frame list on purpose: what follows reads the position this sets.
  if (anim && fine) {
    let target = window.scrollY, pos = target, gliding = false, prev = 0;
    const scrollsInside = (node, dy) => {
      for (let el = node; el && el.nodeType === 1 && el !== document.body && el !== root; el = el.parentElement) {
        if (el.scrollHeight <= el.clientHeight + 1) continue;
        const flow = getComputedStyle(el).overflowY;
        if ((flow === "auto" || flow === "scroll") && (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1)) return true;
      }
      return false;
    };
    window.addEventListener("wheel", (e) => {
      // Pinch-zoom and sideways swipes are not ours; neither is a box that still has room to scroll.
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const dy = e.deltaY * (e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? window.innerHeight : 1);
      if (!dy || scrollsInside(e.target, dy)) return;
      e.preventDefault();
      if (!gliding) { pos = target = window.scrollY; prev = 0; }
      target = clamp(target + dy, 0, Math.max(0, root.scrollHeight - window.innerHeight));
      gliding = true;
    }, { passive: false });
    const letGo = () => { gliding = false; };
    window.addEventListener("keydown", letGo, { passive: true });
    window.addEventListener("pointerdown", letGo, { passive: true });
    window.addEventListener("scroll", () => { if (gliding && Math.abs(window.scrollY - pos) > 3) gliding = false; }, { passive: true });
    frames.push((now) => {
      if (!gliding) return;
      const dt = prev ? Math.min(64, now - prev) : 16.7;
      prev = now;
      pos += (target - pos) * (1 - Math.exp(-dt / 100)); // the same glide at 60 or 120 frames a second
      if (Math.abs(target - pos) < 0.4) { pos = target; gliding = false; }
      window.scrollTo({ top: pos, behavior: "instant" });
    });
  }

  /* ---------- Pointer: a ring that trails behind and names what it is over ---------- */
  let px = window.innerWidth / 2, py = window.innerHeight / 2, moved = false;
  window.addEventListener("pointermove", (e) => { if (e.pointerType !== "touch") { px = e.clientX; py = e.clientY; moved = true; } }, { passive: true });
  if (anim && fine) {
    const halo = document.createElement("div");
    halo.className = "halo";
    halo.setAttribute("aria-hidden", "true");
    halo.innerHTML = "<span></span>";
    document.body.append(halo);
    const label = halo.firstChild;
    let hx = px, hy = py;
    window.addEventListener("pointerover", (e) => {
      const target = e.target.closest ? e.target.closest("a, button, summary") : null;
      halo.classList.toggle("is-link", !!target);
      halo.classList.toggle("is-dark", !!(e.target.closest && e.target.closest(".term, footer")));
      label.textContent = target ? target.dataset.halo || "" : "";
    }, { passive: true });
    root.addEventListener("pointerleave", () => halo.classList.remove("is-on"));
    frames.push(() => {
      if (!moved) return;
      halo.classList.add("is-on");
      hx = lerp(hx, px, 0.17); hy = lerp(hy, py, 0.17);
      halo.style.transform = `translate3d(${hx.toFixed(1)}px, ${hy.toFixed(1)}px, 0)`;
    });
    // Buttons lean toward the pointer.
    for (const el of $$(".btn")) {
      el.addEventListener("pointermove", (e) => {
        const r = el.getBoundingClientRect();
        el.style.transform = `translate(${((e.clientX - r.left - r.width / 2) * 0.2).toFixed(1)}px, ${((e.clientY - r.top - r.height / 2) * 0.3).toFixed(1)}px)`;
      });
      el.addEventListener("pointerleave", () => { el.style.transform = ""; });
    }
  }

  /* ---------- Letters that put on weight near the pointer, and breathe when left alone ---------- */
  if (anim) {
    const sets = $$("[data-kinetic]").map((el) => {
      const [base, peak] = (el.dataset.kinetic || "100,560").split(",").map(Number);
      return { el, base, peak, chars: $$(".ch > span", el).map((node) => ({ node, w: base })), on: false };
    });
    const watch = new IntersectionObserver((entries) => {
      for (const entry of entries) { const set = sets.find((s) => s.el === entry.target); if (set) set.on = entry.isIntersecting; }
    });
    for (const set of sets) watch.observe(set.el);
    // A letter that changes weight makes the browser lay its line out again. Without a mouse there is only
    // the slow breathing to show, so a phone gets it every third frame, and not at all while a finger is
    // moving the page.
    let scrolledAt = 0, beat = 0;
    if (!fine) window.addEventListener("scroll", () => { scrolledAt = performance.now(); }, { passive: true });
    frames.push((now) => {
      if (!fine && (now - scrolledAt < 180 || ++beat % 3)) return;
      for (const set of sets) {
        if (!set.on || !set.el.classList.contains("in")) continue;
        const reach = Math.max(220, window.innerWidth * 0.2);
        const boxes = set.chars.map((c) => c.node.getBoundingClientRect()); // read everything first, then write
        set.chars.forEach((c, i) => {
          const b = boxes[i];
          const d = fine && moved ? Math.hypot(px - (b.left + b.width / 2), py - (b.top + b.height / 2)) : 1e6;
          const near = Math.exp(-Math.pow(d / reach, 2));
          const breath = 0.5 + 0.5 * Math.sin(now / 1500 - i * 0.6);
          const want = set.base + (set.peak - set.base) * near + (set.peak - set.base) * 0.09 * breath;
          c.w = lerp(c.w, want, fine ? 0.12 : 0.3);
          const w = Math.round(c.w);
          if (w !== c.shown) { c.shown = w; c.node.style.fontWeight = w; }
        });
      }
    });
  }

  /* ---------- Bands of text that drift, faster while the page is moving ---------- */
  const drifts = $$("[data-drift]").map((el) => {
    const track = el.firstElementChild;
    if (anim) for (const child of [...track.children]) track.append(child.cloneNode(true));
    return { track, dir: Number(el.dataset.drift) || 1, x: 0, half: 0 };
  });
  function measure() { for (const d of drifts) d.half = d.track.scrollWidth / 2; }
  window.addEventListener("resize", measure);
  if (anim && drifts.length) {
    let prevY = window.scrollY, speed = 0;
    frames.push(() => {
      const y = window.scrollY;
      speed = lerp(speed, y - prevY, 0.1);
      prevY = y;
      for (const d of drifts) {
        if (!d.half) continue;
        d.x = (((d.x + (0.55 + speed * 0.32) * d.dir) % d.half) + d.half) % d.half;
        d.track.style.transform = `translate3d(${(-d.x).toFixed(1)}px, 0, 0)`;
      }
    });
  }

  /* ---------- The loop: one brushed ring, drawn as the page scrolls ---------- */
  const loop = $(".loop");
  if (loop && anim) {
    const ring = $(".loop-ring", loop), svg = $("svg", ring), strokes = $(".strokes", svg), stage = $(".loop-stage", loop);
    const steps = $$(".loop-steps li", loop), dots = $$(".dot", svg), names = $$("text", svg), numeral = $(".loop-now b", loop);
    const NS = "http://www.w3.org/2000/svg", N = 150, C = 300, R = 210, sweep = Math.PI * 2 * 1.012, from = -Math.PI / 2;
    const rnd = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x); };
    const arc = (a, b, r, width, t) => {
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", `M${(C + r * Math.cos(a)).toFixed(1)} ${(C + r * Math.sin(a)).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${(C + r * Math.cos(b)).toFixed(1)} ${(C + r * Math.sin(b)).toFixed(1)}`);
      path.setAttribute("stroke-width", width.toFixed(1));
      path.style.setProperty("--t", t.toFixed(3));
      return path;
    };
    const frag = document.createDocumentFragment();
    for (let i = 0; i < N; i++) {
      const t = i / N, a = from + sweep * t, b = from + sweep * (i + 1.5) / N;
      const press = 11 * Math.exp(-t * 22);                               // the brush lands heavy
      const body = 8.5 + 5.5 * (0.5 + 0.5 * Math.sin(t * 6 + 0.9)) + 1.4 * Math.sin(t * 23 + 1.3);
      const lift = t > 0.74 ? 1 - ((t - 0.74) / 0.26) * 0.86 : 1;         // and leaves light
      const width = (body + press) * lift;
      frag.append(arc(a, b, R, width, t));
      if (t > 0.46) for (let k = 0; k < 4; k++) {                         // the hairs part as the ink runs out
        const run = Math.sin(t * (38 + k * 9) + k * 2.1) + (t - 0.46) * 1.5; // long streaks, not dashes
        if (run < 0.55) continue;
        const side = k % 2 ? 1 : -1, off = side * (width / 2 + 1.5 + (k > 1 ? 3.5 : 0) + rnd(k + 9) * 1.5);
        frag.append(arc(a, b, R + off, 0.6 + 1.1 * rnd(k * 5 + 3) + 0.5 * Math.sin(t * 30 + k), t));
      }
    }
    strokes.replaceChildren(frag);
    const of = $(".loop-now span", loop);
    if (of && of.dataset.of) of.textContent = of.dataset.of;
    let current = -1, shown = -1;
    frames.push(() => {
      const box = loop.getBoundingClientRect();
      if (box.bottom < -200 || box.top > window.innerHeight + 200) return;
      // Measured against the pinned stage, whose height does not change when a phone hides its address bar.
      const p = clamp(-box.top / Math.max(1, box.height - (stage ? stage.offsetHeight : window.innerHeight)));
      const drawn = Math.round((0.025 + 0.975 * p) * 1000) / 1000;
      if (drawn !== shown) { shown = drawn; svg.style.setProperty("--p", drawn); }
      const k = Math.min(steps.length - 1, Math.floor(p * steps.length));
      if (k !== current) {
        current = k;
        steps.forEach((li, j) => li.classList.toggle("is-active", j === k));
        dots.forEach((dot, j) => { dot.classList.toggle("on", j <= k); dot.classList.toggle("now", j === k); });
        names.forEach((name, j) => name.classList.toggle("on", j <= k));
        if (numeral) numeral.textContent = k + 1;
      }
      ring.classList.toggle("is-closed", p > 0.985);
    });
  }

  /* ---------- Panels that open and close with their height ---------- */
  const ease = "cubic-bezier(.16, 1, .3, 1)";
  for (const details of $$("details.area, details.qa")) {
    const summary = $("summary", details), panel = summary.nextElementSibling;
    const close = (d) => {
      const body = $("summary", d).nextElementSibling;
      if (!d.open) return;
      if (d._run) d._run.cancel();
      d._run = body.animate({ height: [`${body.offsetHeight}px`, "0px"], opacity: [1, 0] }, { duration: 460, easing: ease });
      d._run.onfinish = () => { d.open = false; d._run = null; };
    };
    summary.addEventListener("click", (e) => {
      if (!anim || !panel.animate) return;
      e.preventDefault();
      if (details.open && !details._run) return close(details);
      for (const other of $$("details[open]", details.parentElement)) if (other !== details) close(other);
      if (details._run) details._run.cancel();
      details.open = true;
      details._run = panel.animate({ height: ["0px", `${panel.offsetHeight}px`], opacity: [0, 1] }, { duration: 620, easing: ease });
      details._run.onfinish = () => { details._run = null; };
    });
  }

  /* ---------- Tabs (shared by the demo and the terminal) ---------- */
  function tabs(box, onPick) {
    const list = $$('[role="tab"]', box);
    const pick = (k, byUser) => {
      list.forEach((tab, j) => { tab.setAttribute("aria-selected", j === k ? "true" : "false"); tab.tabIndex = j === k ? 0 : -1; });
      list.forEach((tab, j) => document.getElementById(tab.getAttribute("aria-controls")).classList.toggle("is-on", j === k));
      onPick(k, byUser);
    };
    const strip = list[0] && list[0].parentElement;
    list.forEach((tab, k) => {
      tab.addEventListener("click", () => {
        pick(k, true);
        // On a phone the tabs are one strip that slides sideways: bring the chosen one fully into it.
        if (strip && strip.scrollWidth > strip.clientWidth + 1) strip.scrollTo({ left: strip.scrollLeft + tab.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - tab.offsetWidth) / 2, behavior: anim ? "smooth" : "auto" });
      });
      tab.addEventListener("keydown", (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const next = (k + step + list.length) % list.length;
        list[next].focus();
        pick(next, true);
      });
    });
    return { pick, count: list.length };
  }

  /* ---------- The demo: a request is typed, the calls run, the answer arrives ---------- */
  const demo = $("[data-demo]");
  if (demo) {
    const scenes = $$(".scene", demo);
    let run = 0, auto = true, timer = 0, at = 0, visible = false;
    const wait = (ms, id) => new Promise((resolve, reject) => { timer = setTimeout(() => (id === run ? resolve() : reject()), ms); });
    async function play(k) {
      const id = ++run;
      clearTimeout(timer);
      at = k;
      if (!anim) return;
      const scene = scenes[k], you = $(".demo-you", scene), calls = $$(".demo-calls li", scene), reply = $$(".demo-reply p", scene);
      const text = you.dataset.text || (you.dataset.text = you.textContent.trim());
      for (const el of [...calls, ...reply]) { el.classList.add("wait"); el.classList.remove("run", "done"); }
      const caret = document.createElement("span");
      caret.className = "caret";
      try {
        for (let i = 0; i <= text.length; i++) {
          you.textContent = text.slice(0, i);
          you.append(caret);
          await wait(text.charCodeAt(i) > 255 ? 52 : 22, id);
        }
        await wait(420, id);
        for (const li of calls) {
          li.classList.remove("wait");
          li.classList.add("run");
          await wait(780, id);
          li.classList.replace("run", "done");
        }
        caret.remove();
        for (const p of reply) { p.classList.remove("wait"); await wait(460, id); }
        if (auto) { await wait(4600, id); control.pick((k + 1) % scenes.length, false); }
      } catch { /* superseded by another scene */ }
    }
    const control = tabs(demo, (k, byUser) => { if (byUser) auto = false; if (visible || byUser) play(k); });
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) play(at); else { run++; clearTimeout(timer); }
    }, { threshold: 0.35 }).observe($(".demo-stage", demo));
  }

  /* ---------- The terminal: commands type themselves in, and can be copied ---------- */
  const term = $("[data-term]");
  if (term) {
    let typing = 0, started = false;
    const texts = (pre) => {
      if (!pre._nodes) {
        pre._nodes = [];
        const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) pre._nodes.push([walker.currentNode, walker.currentNode.nodeValue]);
      }
      return pre._nodes;
    };
    function type(pre) {
      const id = ++typing, nodes = texts(pre);
      if (!anim) return;
      pre.style.minHeight = `${pre.offsetHeight}px`;
      for (const [node] of nodes) node.nodeValue = "";
      let i = 0, j = 0;
      (function step() {
        if (id !== typing) { for (const [node, full] of nodes) node.nodeValue = full; return; }
        let budget = 5;
        while (budget > 0 && i < nodes.length) {
          const [node, full] = nodes[i], take = Math.min(budget, full.length - j);
          node.nodeValue = full.slice(0, j + take);
          j += take; budget -= take;
          if (j >= full.length) { i++; j = 0; }
        }
        if (i < nodes.length) requestAnimationFrame(step);
      })();
    }
    const active = () => $("pre.is-on", term);
    tabs(term, () => { if (started) type(active()); });
    new IntersectionObserver(([entry], io) => {
      if (!entry.isIntersecting) return;
      started = true;
      type(active());
      io.disconnect();
    }, { threshold: 0.4 }).observe(term);
    const copy = $("[data-copy]", term);
    if (copy) copy.addEventListener("click", async () => {
      const label = copy.dataset.label || (copy.dataset.label = copy.textContent);
      const text = texts(active()).filter(([node]) => !node.parentElement.closest(".file")).map(([, full]) => full).join("").trim() + "\n";
      try { await navigator.clipboard.writeText(text); copy.textContent = copy.dataset.done; } catch { getSelection().selectAllChildren(active()); }
      setTimeout(() => { copy.textContent = label; }, 1600);
    });
  }

  /* ---------- Changing language: the page goes back into the mist first ---------- */
  for (const link of $$("a[data-leave]")) link.addEventListener("click", (e) => {
    if (!anim || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
    e.preventDefault();
    document.body.classList.add("is-leaving");
    setTimeout(() => { location.href = link.href; }, 380);
  });
  window.addEventListener("pageshow", () => document.body.classList.remove("is-leaving"));

  /* ---------- Start. Last on purpose: begin() uses what is defined above ---------- */
  // The brush and display faces arrive after first paint. Wait for them (briefly) so letters do not
  // change shape in the middle of their entrance.
  function fontsLoaded(families, limit) {
    const t0 = performance.now();
    return new Promise((resolve) => {
      if (!document.fonts) return resolve();
      (function poll() {
        const faces = [...document.fonts];
        const ok = families.every(([name, sample]) => {
          document.fonts.load(`1em "${name}"`, sample).catch(() => {});
          return faces.some((f) => f.family.replace(/["']/g, "") === name && f.status === "loaded");
        });
        if (ok || performance.now() - t0 > limit) resolve(); else setTimeout(poll, 90);
      })();
    });
  }
  const fonts = fontsLoaded([["Fraunces", "SEO"], ["Zhi Mang Xing", "山"]], 2200);
  const veil = $(".veil");
  if (anim && veil && root.classList.contains("intro")) {
    try { sessionStorage.setItem("veil", "1"); } catch { /* private mode: the veil simply shows again */ }
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      veil.classList.add("is-gone");
      setTimeout(begin, 260);
      setTimeout(() => veil.remove(), 1600);
    };
    fonts.then(() => { veil.classList.add("is-stamped"); setTimeout(leave, 1150); });
    veil.addEventListener("click", leave);
  } else if (anim) fonts.then(begin);
  else begin();

  /* ---------- One frame loop for everything above ---------- */
  if (frames.length) {
    let handle = 0;
    const tick = (now) => { handle = requestAnimationFrame(tick); for (const fn of frames) fn(now); };
    const run = () => { cancelAnimationFrame(handle); if (!document.hidden) handle = requestAnimationFrame(tick); };
    document.addEventListener("visibilitychange", run);
    run();
  }
})();
