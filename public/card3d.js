/**
 * Full-card view: the bear is a rounded relief standing off the printed card.
 * Each card has a depth map (red = outline, green = height, blue = how free it stands),
 * a soft shadow, and a copy of the card with the bear painted out. Seen straight on, it matches the original art.
 * Without WebGL, or if anything fails to load, the plain card image stays.
 */
const MARGIN = 0.14; // canvas overhang, as a share of card width, so bears can lean past the edge
const LIFT = 0.045;
const BULGE = 0.17;
const COLS = 96;
const ROWS = 134;
const RATIO = 336 / 240;
const MAX_TILT = 24;

const VERT = `
attribute vec2 uv;
uniform sampler2D depth;
uniform vec2 lean;
uniform float layer, margin, ratio, lift, bulge;
varying vec2 vUv;
void main() {
  vUv = uv;
  vec4 d = texture2D(depth, uv);
  float h = layer > 1.5 ? lift * d.b + bulge * d.g : 0.0;
  // Height moves a point sideways as the card leans; the shadow falls the other way.
  vec2 p = vec2(uv.x, uv.y * ratio);
  if (layer > 1.5) p += lean * h;
  else if (layer > 0.5) p += vec2(0.012, 0.03) - lean * 0.05;
  vec2 size = vec2(1.0 + 2.0 * margin, ratio + 2.0 * margin);
  vec2 c = (p + margin) / size * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, -h, 1.0);
}`;

const FRAG = `
precision highp float;
uniform sampler2D art, back, depth, shadow;
uniform vec2 lean;
uniform float layer, ratio;
varying vec2 vUv;
void main() {
  if (layer < 0.5) {
    vec2 q = abs(vec2(vUv.x - 0.5, (vUv.y - 0.5) * ratio)) - vec2(0.5, 0.5 * ratio) + 0.045;
    float edge = length(max(q, 0.0)) - 0.045;
    gl_FragColor = vec4(texture2D(back, vUv).rgb, 1.0 - smoothstep(-0.004, 0.002, edge));
    return;
  }
  if (layer < 1.5) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, texture2D(shadow, vUv).r * 0.36);
    return;
  }
  float a = texture2D(depth, vUv).r;
  if (a < 0.02) discard;
  vec2 e = vec2(0.012, 0.012 / ratio);
  vec2 g = vec2(
    texture2D(depth, vUv + vec2(e.x, 0.0)).g - texture2D(depth, vUv - vec2(e.x, 0.0)).g,
    texture2D(depth, vUv + vec2(0.0, e.y)).g - texture2D(depth, vUv - vec2(0.0, e.y)).g);
  vec3 n = normalize(vec3(-g * 3.2, 1.0));
  // Light changes only as the card leans, so the resting view keeps its own colours.
  float shade = 1.0 + dot(n.xy, -lean) * 0.95;
  vec3 l = normalize(vec3(-lean * 1.6 + vec2(-0.25, -0.4), 1.0));
  float gloss = pow(max(dot(n, normalize(l + vec3(0.0, 0.0, 1.0))), 0.0), 40.0) * min(length(lean) * 0.55, 0.22);
  vec3 c = texture2D(art, vUv).rgb * clamp(shade, 0.62, 1.35) + gloss;
  gl_FragColor = vec4(c * a, a);
}`;

const loadImage = (src) =>
  new Promise((ok, no) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = no;
    img.src = src;
  });

let gl = null;
let uniforms = null;
let indexCount = 0;
let current = 0;
let frame = 0;

function shader(type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

function setup(canvas) {
  gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: true });
  if (!gl || gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS) < 1) throw new Error("no WebGL");
  const program = gl.createProgram();
  gl.attachShader(program, shader(gl.VERTEX_SHADER, VERT));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("shader link failed");
  gl.useProgram(program);

  const points = [];
  const index = [];
  for (let y = 0; y <= ROWS; y++) for (let x = 0; x <= COLS; x++) points.push(x / COLS, y / ROWS);
  for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
    const i = y * (COLS + 1) + x;
    index.push(i, i + 1, i + COLS + 1, i + 1, i + COLS + 2, i + COLS + 1);
  }
  indexCount = index.length;
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(index), gl.STATIC_DRAW);
  const uv = gl.getAttribLocation(program, "uv");
  gl.enableVertexAttribArray(uv);
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);

  uniforms = {};
  for (const name of ["art", "back", "depth", "shadow", "lean", "layer", "margin", "ratio", "lift", "bulge"]) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  gl.uniform1f(uniforms.margin, MARGIN);
  gl.uniform1f(uniforms.ratio, RATIO);
  gl.uniform1f(uniforms.lift, LIFT);
  gl.uniform1f(uniforms.bulge, BULGE);
  ["art", "back", "depth", "shadow"].forEach((name, unit) => {
    gl.uniform1i(uniforms[name], unit);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [key, value] of [
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    ]) gl.texParameteri(gl.TEXTURE_2D, key, value);
  });
  gl.enable(gl.BLEND);
}

function draw(canvas, rx, ry) {
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(canvas.clientWidth * scale);
  const h = Math.round(canvas.clientHeight * scale);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  gl.viewport(0, 0, w, h);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const rad = Math.PI / 180;
  gl.uniform2f(uniforms.lean, Math.tan(ry * rad), -Math.tan(rx * rad));
  for (const layer of [0, 1, 2]) {
    if (layer === 2) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(uniforms.layer, layer);
    gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0);
  }
}

/** Shows `image` on the card and lets it lean toward the finger, mouse or arrow keys. */
export async function showCard3d(el, image) {
  const id = ++current;
  cancelAnimationFrame(frame);
  let canvas = el.querySelector("canvas");
  if (gl?.isContextLost()) {
    // Phones drop graphics when the app is in the background; a fresh canvas gets a new context.
    const fresh = canvas.cloneNode();
    canvas.replaceWith(fresh);
    canvas = fresh;
    gl = null;
  }
  canvas.classList.remove("ready");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let ready = false;
  let target = null; // null = gentle idle sway
  let rx = 0;
  let ry = 0;
  const start = performance.now();

  const aim = (e) => {
    const box = el.parentElement.getBoundingClientRect();
    const x = Math.min(1, Math.max(-1, (e.clientX - box.left - box.width / 2) / (el.offsetWidth / 2)));
    const y = Math.min(1, Math.max(-1, (e.clientY - box.top - box.height / 2) / (el.offsetHeight / 2)));
    target = [-y * MAX_TILT * 0.8, x * MAX_TILT];
  };
  el.onpointerdown = (e) => { el.setPointerCapture?.(e.pointerId); aim(e); };
  el.onpointermove = aim;
  el.onpointerleave = el.onpointercancel = () => { target = null; };
  el.onpointerup = (e) => { if (e.pointerType !== "mouse") target = null; };
  el.onkeydown = (e) => {
    const step = { ArrowLeft: [0, -8], ArrowRight: [0, 8], ArrowUp: [8, 0], ArrowDown: [-8, 0] }[e.key];
    if (!step) return;
    e.preventDefault();
    const [a, b] = target ?? [0, 0];
    const clamp = (v) => Math.min(MAX_TILT, Math.max(-MAX_TILT, v));
    target = [clamp(a + step[0]), clamp(b + step[1])];
  };

  const tick = (now) => {
    if (id !== current || !el.offsetParent) return;
    const t = (now - start) / 1000;
    const goal = target ?? (still ? [0, 0] : [Math.sin(t * 0.9) * 5, Math.sin(t * 1.25) * 13]);
    rx += (goal[0] - rx) * 0.14;
    ry += (goal[1] - ry) * 0.14;
    el.style.setProperty("--rx", `${rx.toFixed(2)}deg`);
    el.style.setProperty("--ry", `${ry.toFixed(2)}deg`);
    el.style.setProperty("--mx", `${(50 + ry * 2).toFixed(0)}%`);
    el.style.setProperty("--my", `${(50 - rx * 2).toFixed(0)}%`);
    if (ready && gl.isContextLost()) {
      showCard3d(el, image);
      return;
    }
    if (ready) draw(canvas, rx, ry);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);

  try {
    const name = image.replace(/^.*\/|-banas\.jpg$/g, "");
    const images = await Promise.all([image, `/cards/3d/${name}-back.jpg`, `/cards/3d/${name}-depth.png`, `/cards/3d/${name}-shadow.png`].map(loadImage));
    if (id !== current) return;
    if (!gl) setup(canvas);
    images.forEach((img, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
    });
    draw(canvas, rx, ry);
    ready = true;
    canvas.classList.add("ready");
  } catch (err) {
    console.warn("3D card view unavailable:", err?.message ?? "image failed to load");
    // The plain card image is already showing.
  }
}
