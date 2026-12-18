// The page's backdrop: far ridges standing in slowly drifting mist, drawn by one fragment shader on a
// fixed canvas. The page is one day long: a pale sun rises behind the far ridge at the top, the land sinks
// out of view as you scroll, and at the end the ridges come back under a low red sun. The pointer thins
// the mist around it. Without WebGL the CSS background of the body stays as it is.
(() => {
  const canvas = document.getElementById("mist");
  if (!canvas) return;
  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, powerPreference: "low-power" });
  if (!gl) return;

  const vertex = "attribute vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }";
  const fragment = `
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform vec2 uMouse;
uniform float uHover;
uniform float uScroll;
uniform float uEnd;
uniform float uDay;
uniform float uSun;

float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p){
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + vec2(17.3, 9.1); a *= 0.5; }
  return v;
}
// Three octaves are enough for the two fields that only bend the mist; scaled to match fbm's range.
float fbm3(vec2 p){
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { v += a * noise(p); p = p * 2.03 + vec2(17.3, 9.1); a *= 0.5; }
  return v * 1.107;
}
// A mountain profile: ridged noise, so crests come to a point and valleys stay round.
float ridge(float x, float seed){
  float h = 0.0, a = 0.5, f = 1.0;
  for (int i = 0; i < 4; i++) {
    float n = noise(vec2(x * f + seed, seed * 1.7));
    h += a * (1.0 - abs(2.0 * n - 1.0));
    f *= 2.07; a *= 0.48;
  }
  return h;
}

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  float asp = uRes.x / uRes.y;
  vec2 p = vec2(uv.x * asp, uv.y);
  float t = uTime;

  vec2 par = uMouse - 0.5;
  float sink = min(uScroll, 1.3) * (1.0 - uEnd);
  float dusk = smoothstep(0.62, 1.0, uDay);

  // Sky: cool mist white, a little warmer where the light sits low; at dusk the horizon turns to apricot.
  vec3 low = mix(vec3(0.957, 0.949, 0.933), vec3(0.972, 0.892, 0.812), dusk);
  vec3 high = mix(vec3(0.893, 0.915, 0.921), vec3(0.792, 0.826, 0.856), dusk);
  vec3 col = mix(low, high, smoothstep(0.0, 0.95, uv.y));

  // The sun climbs out from behind the far ridge and leaves the frame within the first screen, so it never
  // sits behind the text in between; it comes back down, red, over the last screen. Drawn before the ridges
  // so they hide its lower half at both ends of the day.
  vec2 sun = vec2(mix(0.71, 0.63, uDay) * asp + par.x * 0.012, uSun);
  float d = length(p - sun);
  vec3 disc = mix(vec3(0.992, 0.900, 0.800), vec3(0.800, 0.250, 0.160), dusk);
  col += mix(vec3(0.060, 0.044, 0.020), vec3(0.110, 0.040, 0.000), dusk) * exp(-d * d * mix(5.0, 9.0, dusk));
  col = mix(col, disc, smoothstep(0.058, 0.052, d) * mix(0.62, 0.90, dusk));

  // Four ridges, far to near. Each one fades into the mist that pools at its foot.
  for (int i = 0; i < 4; i++) {
    float fi = float(i);
    float depth = fi / 3.0;
    float amp = mix(0.15, 0.24, depth);
    float base = mix(0.30, 0.035, depth) - sink * mix(0.58, 0.96, depth) + par.y * 0.018 * depth;
    // This ridge can never stand taller than this (ridge() tops out near 0.91), so a pixel above that line
    // is sky: skip the ridge's noise. That is most of the first screen, and the whole middle of the page
    // once the land has sunk out of view, which is what lets every scrolled frame be drawn.
    if (uv.y > base + amp * 0.93 + 0.004) continue;
    float x = uv.x * mix(1.5, 3.4, depth) * max(asp, 0.9) * 0.62 + fi * 13.7 + par.x * (0.015 + 0.05 * depth) + t * 0.0035 * (0.3 + depth);
    float h = base + amp * ridge(x, 3.1 + fi * 7.3);
    float under = smoothstep(h + 0.0035, h - 0.0035, uv.y);
    if (under <= 0.0) continue;
    vec3 ink = mix(vec3(0.770, 0.812, 0.826), vec3(0.420, 0.490, 0.520), depth * depth * 0.85 + depth * 0.15);
    ink = mix(ink, ink * vec3(0.90, 0.88, 0.94) + vec3(0.030, 0.008, 0.0) * (1.0 - depth), dusk);
    float fogN = fbm(vec2(p.x * 1.3 + t * 0.018 * (1.0 + fi), uv.y * 3.2 + fi * 4.0 - t * 0.008));
    float foot = smoothstep(h, h - amp * 1.15, uv.y);
    float veil = clamp(foot * (0.50 + 1.00 * fogN), 0.0, 1.0);
    col = mix(col, mix(ink, col, veil), under);
  }

  // Mist drifting across everything, thinner around the pointer.
  vec2 q = vec2(fbm3(p * 1.1 + vec2(t * 0.030, -t * 0.012)), fbm3(p * 1.1 + vec2(4.7 - t * 0.020, 1.9 + t * 0.016)));
  float f = fbm(p * 1.55 + 1.9 * q + vec2(t * 0.024, uScroll * 0.35));
  float mist = smoothstep(0.30, 0.84, f);
  float clear = exp(-pow(length(p - vec2(uMouse.x * asp, uMouse.y)) / 0.24, 2.0)) * uHover;
  mist *= 1.0 - 0.8 * clear;
  float density = mix(0.50, 0.94, smoothstep(0.0, 1.1, uScroll));
  density = mix(density, 0.46, uEnd);
  col = mix(col, mix(vec3(0.952, 0.958, 0.957), vec3(0.956, 0.930, 0.905), dusk * (1.0 - uv.y)), mist * density);

  col += (hash(gl_FragCoord.xy + fract(t)) - 0.5) * 0.012;
  gl_FragColor = vec4(col, 1.0);
}`;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || "shader");
    return shader;
  }
  const program = gl.createProgram();
  try {
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "link");
  } catch {
    canvas.remove();
    return;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const a = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(a);
  gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  const uniform = (name) => gl.getUniformLocation(program, name);
  const uRes = uniform("uRes"), uTime = uniform("uTime"), uMouse = uniform("uMouse"), uHover = uniform("uHover"), uScroll = uniform("uScroll"), uEnd = uniform("uEnd"), uDay = uniform("uDay"), uSun = uniform("uSun");

  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // Phones and tablets get fewer pixels. The picture is mist, so it survives being stretched.
  const small = matchMedia("(pointer: coarse), (max-width: 820px)");
  const start = performance.now();
  let width = 0, height = 0, frame = 0, last = 0;
  let mx = 0.5, my = 0.5, tx = 0.5, ty = 0.5, hover = 0, wantHover = 0;
  let vh = 1, span = 0, stale = true, quality = 1, slow = 0, drawnY = -1, wasMoving = false, tick = 0, pace = 16.7;
  const gaps = [];

  // The canvas is as tall as the largest viewport (100lvh in the stylesheet), not the visible one, and every
  // length below is measured from it. So when a phone's address bar slides away the drawing is neither
  // resized nor rescaled, and the ridges do not jump.
  function resize() {
    stale = false;
    const vw = canvas.clientWidth || window.innerWidth;
    vh = canvas.clientHeight || window.innerHeight || 1;
    span = document.documentElement.scrollHeight - vh;
    const dpr = window.devicePixelRatio || 1;
    const scale = (small.matches ? Math.min(dpr, 2) * 0.5 : Math.min(dpr, 1.5) * 0.75) * quality;
    const w = Math.max(1, Math.round(vw * scale)), h = Math.max(1, Math.round(vh * scale));
    if (w === width && h === height) return;
    width = canvas.width = w;
    height = canvas.height = h;
    gl.viewport(0, 0, w, h);
  }

  function draw(now) {
    if (stale) resize();
    mx += (tx - mx) * 0.045; my += (ty - my) * 0.045; hover += (wantHover - hover) * 0.04;
    const y = drawnY = window.scrollY;
    const rest = span - y;
    gl.uniform2f(uRes, width, height);
    gl.uniform1f(uTime, still.matches ? 40 : 40 + (now - start) / 1000);
    gl.uniform2f(uMouse, mx, my);
    gl.uniform1f(uHover, hover);
    gl.uniform1f(uScroll, y / vh);
    gl.uniform1f(uEnd, 1 - Math.min(1, Math.max(0, rest / (vh * 0.9))));
    gl.uniform1f(uDay, span > 0 ? Math.min(1, Math.max(0, y / span)) : 0);
    gl.uniform1f(uSun, 0.405 + 0.8 * Math.min(1, Math.max(0, Math.min(y / (vh * 0.9), rest / vh))));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Drifting mist needs no more than 30 frames a second. But near both ends of the page the ridges and the
  // sun travel with the scroll, almost as fast as the text, and at 30 frames they would stutter against
  // text moving at 60 or 120. So while the page is moving there, every frame is drawn.
  function loop(now) {
    frame = requestAnimationFrame(loop);
    const gap = now - tick;
    tick = now;
    const y = window.scrollY;
    const moving = y !== drawnY && (y < vh * 1.5 || span - y < vh * 1.2);
    // The display's own beat, learned while the page is at rest: the quicker quarter of recent gaps between
    // frames. (Not the shortest gap ever seen: a late frame is followed by a very short one.)
    if (!moving && gap > 3 && gap < 120) {
      gaps.push(gap);
      if (gaps.length === 24) { pace = gaps.sort((a, b) => a - b)[6]; gaps.length = 0; }
    }
    if (!moving && now - last < 30) return;
    // If this machine cannot keep up with its display while doing that, give it fewer pixels instead of
    // dropped frames. Mist forgives being stretched; a stuttering scroll is noticed at once.
    if (moving && wasMoving && gap < 120) {
      slow = gap > pace * 1.6 ? slow + 1 : Math.max(0, slow - 0.5);
      if (slow > 12 && quality > 0.6) { quality = Math.max(0.6, quality * 0.82); slow = 0; stale = true; }
    }
    wasMoving = moving;
    last = now;
    draw(now);
  }
  function run() {
    cancelAnimationFrame(frame);
    if (document.hidden) return;
    if (still.matches) draw(performance.now());
    else frame = requestAnimationFrame(loop);
  }

  window.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    tx = e.clientX / window.innerWidth;
    ty = 1 - e.clientY / window.innerHeight;
    wantHover = 1;
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { wantHover = 0; });
  window.addEventListener("resize", () => { stale = true; if (still.matches) draw(performance.now()); });
  // The page grows and shrinks (fonts arriving, a panel opening), which moves where its end is.
  if (window.ResizeObserver) new ResizeObserver(() => { stale = true; }).observe(document.body);
  small.addEventListener("change", () => { stale = true; });
  window.addEventListener("scroll", () => { if (still.matches) draw(performance.now()); }, { passive: true });
  document.addEventListener("visibilitychange", run);
  still.addEventListener("change", run);
  run();
})();
