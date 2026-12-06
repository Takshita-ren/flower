const image = document.querySelector(".artwork__image");
const stageCanvas = document.querySelector(".bloom-stage");
const waterCanvas = document.querySelector(".water");
const hintEl = document.querySelector(".hint");
const waterCtx = waterCanvas.getContext("2d", { alpha: true });

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const MAX_RIPPLES = 12;

const pointer = {
  x: -1000,
  y: -1000,
  vx: 0,
  vy: 0,
  active: false,
  down: false,
};

const ripples = [];
const particles = [];
const burstParticles = [];

let width = 0;
let height = 0;
let pixelRatio = 1;
let lastFrame = 0;
let lastRipple = 0;
let imageX = 0;
let imageY = 0;
let imageTurn = 0;
let velocityX = 0;
let velocityY = 0;
let velocityTurn = 0;
let tiltX = 0;
let tiltY = 0;
let bloomPulse = 0;
let hintDismissed = false;

// --- WebGL Liquid & Bioluminescence Shader ---
const glState = {
  gl: null,
  program: null,
  texture: null,
  ready: false,
  uniforms: {},
};

const VERTEX_SHADER = `
  attribute vec2 a_position;
  varying vec2 v_uv;
  void main() {
    v_uv = a_position * 0.5 + 0.5;
    gl_Position = vec4(a_position, 0.0, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  precision highp float;

  varying vec2 v_uv;

  uniform sampler2D u_texture;
  uniform vec2 u_resolution;
  uniform vec2 u_imageSize;
  uniform float u_time;
  uniform vec3 u_pointer;
  uniform vec3 u_wind;
  uniform vec2 u_tilt;
  uniform float u_pulse;
  uniform vec4 u_ripples[${MAX_RIPPLES}];

  vec2 toImageUv(vec2 screenUv) {
    float screenAspect = u_resolution.x / max(u_resolution.y, 1.0);
    float imageAspect = u_imageSize.x / max(u_imageSize.y, 1.0);

    vec2 centered = screenUv - 0.5;
    if (screenAspect > imageAspect) {
      centered.x *= screenAspect / imageAspect;
    } else {
      centered.y *= imageAspect / screenAspect;
    }

    // Subtle 3D perspective foreshortening + breathing zoom
    float breathZoom = 0.975 - sin(u_time * 0.85) * 0.014;
    centered *= breathZoom;
    float persp = 1.0 + (centered.x * u_tilt.x - centered.y * u_tilt.y) * 0.16;
    centered /= max(persp, 0.72);

    return vec2(centered.x + 0.5, 0.5 - centered.y);
  }

  vec3 sampleFeathered(vec2 uv) {
    vec2 edge = smoothstep(vec2(0.0), vec2(0.06), uv) *
                smoothstep(vec2(1.0), vec2(0.94), uv);
    float mask = edge.x * edge.y;
    vec2 clamped = clamp(uv, 0.0, 1.0);
    vec3 tex = texture2D(u_texture, clamped).rgb;
    vec3 ink = vec3(0.0118, 0.0078, 0.0157);
    return mix(ink, tex, mask);
  }

  void main() {
    float aspect = u_resolution.x / max(u_resolution.y, 1.0);

    // Continuous dreamy water-surface undulation (always gently flowing)
    vec2 waterFlow = vec2(
      sin(v_uv.y * 5.5 - u_time * 0.65) * 0.0032 +
      sin(v_uv.x * 3.8 + v_uv.y * 2.4 + u_time * 0.42) * 0.0022,
      cos(v_uv.x * 5.0 - u_time * 0.55) * 0.0028 +
      cos(v_uv.y * 4.2 - u_time * 0.36) * 0.0020
    );

    // Accumulate liquid ripple displacement & specular highlight
    vec2 totalDisp = waterFlow;
    float shimmer = 0.0;

    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
      vec4 rip = u_ripples[i];
      float age = rip.z;
      float strength = rip.w;
      if (strength > 0.001 && age < 1.0) {
        vec2 delta = v_uv - rip.xy;
        vec2 aspectDelta = vec2(delta.x * aspect, delta.y);
        float dist = length(aspectDelta);
        float radius = age * 0.64;
        float band = dist - radius;
        float env = exp(-band * band * 115.0);
        float fade = (1.0 - age) * (1.0 - age) * smoothstep(0.0, 0.06, age);
        float wave = sin(band * 44.0 - age * 3.4) * env * fade * strength;

        vec2 dir = dist > 0.0001 ? aspectDelta / dist : vec2(0.0);
        totalDisp += vec2(dir.x / aspect, dir.y) * wave * 0.022;
        shimmer += max(0.0, wave) * 0.52;
      }
    }

    // Buoyant floating-on-water sway (stronger, organic, anchored softly)
    vec2 imgUv = toImageUv(v_uv + totalDisp);
    float stemAnchor = clamp(1.08 - imgUv.y * 0.82, 0.18, 1.0);
    float floatWaveX = (sin(u_time * 0.68 + imgUv.y * 2.8) * 0.0075 +
                        sin(u_time * 0.37) * 0.0045) * stemAnchor;
    float floatWaveY = (cos(u_time * 0.54 + imgUv.x * 2.4) * 0.0055 +
                        cos(u_time * 0.29) * 0.0035) * stemAnchor;
    vec2 windOffset = vec2(u_wind.x * stemAnchor + floatWaveX, u_wind.y * stemAnchor + floatWaveY);

    // Subtle buoyant tilt around center-bottom
    vec2 pivot = imgUv - vec2(0.5, 0.62);
    float c = cos(u_wind.z);
    float s = sin(u_wind.z);
    imgUv = vec2(pivot.x * c - pivot.y * s, pivot.x * s + pivot.y * c) + vec2(0.5, 0.62);
    imgUv -= windOffset;

    // 3D Depth-Map Relief Parallax: brighter upper petals sit closer in 3D space
    vec3 baseSample = sampleFeathered(imgUv);
    float baseLum = dot(baseSample, vec3(0.299, 0.587, 0.114));
    float depth = smoothstep(0.04, 0.85, baseLum) * (0.42 + 0.58 * clamp(1.0 - imgUv.y, 0.0, 1.0));

    // Individual petal breathing wave + 3D parallax offset
    vec2 petalRipple = vec2(
      sin(u_time * 1.15 + imgUv.y * 5.2 + imgUv.x * 3.4),
      cos(u_time * 0.95 + imgUv.x * 4.8 - imgUv.y * 2.8)
    ) * 0.0048 * depth;

    imgUv += u_tilt * depth * 0.042 + petalRipple + totalDisp * (depth * 0.45);

    // Chromatic dispersion along ripple crests + soft dreamy bloom halo
    vec2 chroma = totalDisp * 0.6;
    float r = sampleFeathered(imgUv + chroma).r;
    float g = sampleFeathered(imgUv).g;
    float b = sampleFeathered(imgUv - chroma).b;
    vec3 color = vec3(r, g, b);

    // 3D surface normal estimation for subtle volumetric petal sheen
    vec2 nStep = vec2(0.003, 0.003 * aspect);
    float lumR = dot(sampleFeathered(imgUv + vec2(nStep.x, 0.0)), vec3(0.299, 0.587, 0.114));
    float lumD = dot(sampleFeathered(imgUv + vec2(0.0, nStep.y)), vec3(0.299, 0.587, 0.114));
    float lumC = dot(color, vec3(0.299, 0.587, 0.114));
    vec3 normal3d = normalize(vec3((lumC - lumR) * 3.2, (lumC - lumD) * 3.2, 0.22));
    vec3 lightDir = normalize(vec3(
      u_pointer.z > 0.5 ? (u_pointer.x - 0.5) * 1.4 : sin(u_time * 0.45) * 0.6,
      u_pointer.z > 0.5 ? (u_pointer.y - 0.5) * 1.4 : cos(u_time * 0.35) * 0.5 + 0.2,
      0.85
    ));
    float spec3d = pow(max(dot(normal3d, lightDir), 0.0), 4.0) * smoothstep(0.15, 0.75, lumC);
    color += vec3(1.0, 0.85, 0.94) * spec3d * 0.18;

    // Dreamy soft-focus bloom (4-tap ethereal glow)
    vec2 bloomStep = vec2(0.0055, 0.0055 * aspect);
    vec3 bloom = (
      sampleFeathered(imgUv + vec2(bloomStep.x, 0.0)) +
      sampleFeathered(imgUv - vec2(bloomStep.x, 0.0)) +
      sampleFeathered(imgUv + vec2(0.0, bloomStep.y)) +
      sampleFeathered(imgUv - vec2(0.0, bloomStep.y))
    ) * 0.25;
    color = mix(color, max(color, bloom * 1.12), 0.36);

    // Bioluminescent petal breathing + subtle underwater caustic shimmer
    float lum = dot(color, vec3(0.299, 0.587, 0.114));
    float petalMask = smoothstep(0.20, 0.90, lum);
    float breath = 0.5 + 0.5 * sin(u_time * 0.95);
    float caustic = 0.5 + 0.5 * sin(v_uv.x * 11.0 + v_uv.y * 8.0 - u_time * 0.85) *
                          cos(v_uv.y * 9.0 - v_uv.x * 6.0 + u_time * 0.65);
    vec3 glowTint = vec3(1.0, 0.74, 0.89);
    color += glowTint * petalMask * (0.055 + breath * 0.06 + caustic * 0.035 + u_pulse * 0.24);

    // Soft pointer light aura
    if (u_pointer.z > 0.5) {
      vec2 pDelta = (v_uv - u_pointer.xy) * vec2(aspect, 1.0);
      float pDist = length(pDelta);
      float aura = exp(-pDist * pDist * 10.5);
      color += vec3(1.0, 0.77, 0.90) * aura * (0.075 + petalMask * 0.16);
    }

    // Pearlescent pink shimmer on water ripple crests
    color += vec3(1.0, 0.84, 0.94) * shimmer * (0.14 + petalMask * 0.30);

    gl_FragColor = vec4(color, 1.0);
  }
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initWebGL() {
  if (!stageCanvas || !image.complete || !image.naturalWidth) return;

  const gl = stageCanvas.getContext("webgl", {
    alpha: false,
    antialias: true,
    powerPreference: "high-performance",
  });
  if (!gl) return;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vs || !fs) return;

  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const posLoc = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  try {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  } catch {
    // Gracefully fall back to CSS/2D image if local file:// origin taints WebGL
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
    return;
  }

  glState.gl = gl;
  glState.program = program;
  glState.texture = texture;
  glState.uniforms = {
    resolution: gl.getUniformLocation(program, "u_resolution"),
    imageSize: gl.getUniformLocation(program, "u_imageSize"),
    time: gl.getUniformLocation(program, "u_time"),
    pointer: gl.getUniformLocation(program, "u_pointer"),
    wind: gl.getUniformLocation(program, "u_wind"),
    tilt: gl.getUniformLocation(program, "u_tilt"),
    pulse: gl.getUniformLocation(program, "u_pulse"),
    ripples: gl.getUniformLocation(program, "u_ripples"),
  };
  glState.ready = true;
  document.body.classList.add("has-webgl");
  resizeCanvases();
}

function resizeCanvases() {
  pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  width = window.innerWidth;
  height = window.innerHeight;

  waterCanvas.width = Math.round(width * pixelRatio);
  waterCanvas.height = Math.round(height * pixelRatio);
  waterCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

  if (glState.ready) {
    const stageRatio = Math.min(window.devicePixelRatio || 1, 1.75);
    const rect = stageCanvas.getBoundingClientRect();
    stageCanvas.width = Math.max(1, Math.round(rect.width * stageRatio));
    stageCanvas.height = Math.max(1, Math.round(rect.height * stageRatio));
    glState.gl.viewport(0, 0, stageCanvas.width, stageCanvas.height);
  }
}

function seedParticles() {
  const count = reducedMotion
    ? 28
    : Math.min(150, Math.max(75, Math.round((width * height) / 10500)));
  while (particles.length < count) {
    const isMicro = Math.random() < 0.65;
    const depth = isMicro ? 0.2 + Math.random() * 0.45 : 0.55 + Math.random() * 0.65;
    particles.push({
      x: Math.random() * width,
      y: Math.random() * height,
      radius: isMicro ? 0.4 + Math.random() * 0.75 : 0.95 + Math.random() * 1.55,
      alpha: isMicro ? 0.14 + Math.random() * 0.28 : 0.2 + Math.random() * 0.38,
      phase: Math.random() * Math.PI * 2,
      speed: (0.1 + Math.random() * 0.34) * depth,
      depth,
      warmth: Math.random(),
    });
  }
  particles.length = count;
}

function addRipple(x, y, strength = 1) {
  if (reducedMotion) return;
  ripples.push({
    x,
    y,
    age: 0,
    strength: Math.min(strength, 1.8),
  });
  if (ripples.length > MAX_RIPPLES) ripples.shift();
}

function spawnBurst(x, y, count = 10) {
  if (reducedMotion) return;
  for (let i = 0; i < count; i += 1) {
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.55;
    const speed = 0.45 + Math.random() * 1.45;
    burstParticles.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 0.35,
      radius: 1.0 + Math.random() * 1.9,
      life: 0,
      maxLife: 900 + Math.random() * 750,
      warmth: Math.random(),
    });
  }
  if (burstParticles.length > 70) {
    burstParticles.splice(0, burstParticles.length - 70);
  }
}

function dismissHint() {
  if (hintDismissed || !hintEl) return;
  hintDismissed = true;
  hintEl.classList.add("hint--hidden");
}

function updatePointerVars(x, y) {
  document.documentElement.style.setProperty("--pointer-x", `${x}px`);
  document.documentElement.style.setProperty("--pointer-y", `${y}px`);

  const focusX = width * 0.5;
  const focusY = height * 0.48;
  const proximity = Math.max(
    0,
    1 - Math.hypot(x - focusX, y - focusY) / (Math.min(width, height) * 0.72),
  );
  document.documentElement.style.setProperty(
    "--diffuse-strength",
    (0.14 + proximity * 0.72).toFixed(2),
  );
  document.documentElement.style.setProperty(
    "--diffuse-blur",
    `${(4 + proximity * 11).toFixed(1)}px`,
  );
}

function onPointerMove(event) {
  dismissHint();
  const prevX = pointer.active ? pointer.x : event.clientX;
  const prevY = pointer.active ? pointer.y : event.clientY;
  const dx = event.clientX - prevX;
  const dy = event.clientY - prevY;

  pointer.x = event.clientX;
  pointer.y = event.clientY;
  pointer.vx = dx;
  pointer.vy = dy;
  pointer.active = true;

  updatePointerVars(pointer.x, pointer.y);

  const speed = Math.hypot(dx, dy);
  const now = performance.now();
  const minInterval = event.pointerType === "touch" ? 72 : 85;
  const minSpeed = event.pointerType === "touch" ? 3.5 : 4.5;

  if (speed > minSpeed && now - lastRipple > minInterval) {
    addRipple(pointer.x, pointer.y, 0.48 + Math.min(speed / 90, 1.05));
    lastRipple = now;
  }
}

function onPointerDown(event) {
  dismissHint();
  pointer.x = event.clientX;
  pointer.y = event.clientY;
  pointer.active = true;
  pointer.down = true;

  updatePointerVars(pointer.x, pointer.y);
  addRipple(pointer.x, pointer.y, 1.45);
  spawnBurst(pointer.x, pointer.y, 12);
  bloomPulse = Math.min(1, bloomPulse + 0.75);
  lastRipple = performance.now();
}

function onPointerUp(event) {
  pointer.down = false;
  if (event.pointerType === "touch") {
    onPointerLeave();
  }
}

function onPointerLeave() {
  pointer.active = false;
  pointer.down = false;
  pointer.vx = 0;
  pointer.vy = 0;
  document.documentElement.style.setProperty("--diffuse-strength", "0");
}

function updateMotion(time, delta) {
  const dt = Math.min(delta / 16.67, 2);
  if (reducedMotion) {
    imageX = 0;
    imageY = 0;
    imageTurn = 0;
    return;
  }

  const focusX = width * 0.5;
  const focusY = height * 0.48;
  const dx = pointer.x - focusX;
  const dy = pointer.y - focusY;
  const distance = Math.hypot(dx, dy);
  const proximity = pointer.active
    ? Math.max(0, 1 - distance / (Math.min(width, height) * 0.82))
    : 0;
  const wind = proximity * Math.min(Math.hypot(pointer.vx, pointer.vy) / 42, 1.5);
  const seconds = time * 0.001;
  // Stronger, buoyant floating-on-water drift + 3D orbital tilt
  const driftX = Math.sin(seconds * 0.42) * 9.5 + Math.sin(seconds * 0.19) * 4.5;
  const driftY = Math.cos(seconds * 0.34) * 8.0 + Math.cos(seconds * 0.15) * 3.8;

  const targetX =
    driftX +
    (pointer.active
      ? (dx / Math.max(distance, 1)) * proximity * 22 - pointer.vx * wind * 0.16
      : 0);
  const targetY =
    driftY +
    (pointer.active
      ? (dy / Math.max(distance, 1)) * proximity * 16 - pointer.vy * wind * 0.13
      : 0);
  const targetTurn =
    Math.sin(seconds * 0.28) * 1.25 +
    (pointer.active
      ? (dx / Math.max(distance, 1)) * proximity * 1.9 - pointer.vx * wind * 0.018
      : 0);

  const targetTiltX =
    Math.sin(seconds * 0.46) * 0.28 +
    (pointer.active ? ((pointer.x / Math.max(width, 1)) - 0.5) * 0.85 : 0);
  const targetTiltY =
    Math.cos(seconds * 0.38) * 0.24 +
    (pointer.active ? ((pointer.y / Math.max(height, 1)) - 0.5) * 0.75 : 0);

  tiltX += (targetTiltX - tiltX) * 0.045 * dt;
  tiltY += (targetTiltY - tiltY) * 0.045 * dt;

  velocityX += (targetX - imageX) * 0.02 * dt;
  velocityY += (targetY - imageY) * 0.02 * dt;
  velocityTurn += (targetTurn - imageTurn) * 0.015 * dt;
  velocityX *= 0.964;
  velocityY *= 0.964;
  velocityTurn *= 0.955;

  imageX += velocityX * dt;
  imageY += velocityY * dt;
  imageTurn += velocityTurn * dt;

  bloomPulse = Math.max(0, bloomPulse - delta * 0.0014);

  if (!glState.ready) {
    image.style.setProperty("--wind-x", `${imageX.toFixed(2)}px`);
    image.style.setProperty("--wind-y", `${imageY.toFixed(2)}px`);
    image.style.setProperty("--wind-turn", `${imageTurn.toFixed(2)}deg`);
  }
}

function renderWebGL(time) {
  if (!glState.ready) return;
  const { gl, program, texture, uniforms } = glState;

  gl.useProgram(program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);

  gl.uniform2f(uniforms.resolution, stageCanvas.width, stageCanvas.height);
  gl.uniform2f(uniforms.imageSize, image.naturalWidth || 736, image.naturalHeight || 1308);
  gl.uniform1f(uniforms.time, reducedMotion ? 0 : time * 0.001);

  const px = pointer.active ? pointer.x / Math.max(width, 1) : 0.5;
  const py = pointer.active ? 1.0 - pointer.y / Math.max(height, 1) : 0.5;
  gl.uniform3f(uniforms.pointer, px, py, pointer.active ? 1.0 : 0.0);

  gl.uniform3f(
    uniforms.wind,
    imageX / Math.max(width, 1),
    -imageY / Math.max(height, 1),
    (imageTurn * Math.PI) / 180,
  );
  gl.uniform2f(uniforms.tilt, tiltX, tiltY);
  gl.uniform1f(uniforms.pulse, bloomPulse);

  const rippleData = new Float32Array(MAX_RIPPLES * 4);
  for (let i = 0; i < ripples.length && i < MAX_RIPPLES; i += 1) {
    const r = ripples[i];
    rippleData[i * 4] = r.x / Math.max(width, 1);
    rippleData[i * 4 + 1] = 1.0 - r.y / Math.max(height, 1);
    rippleData[i * 4 + 2] = r.age;
    rippleData[i * 4 + 3] = r.strength;
  }
  gl.uniform4fv(uniforms.ripples, rippleData);

  gl.drawArrays(gl.TRIANGLES, 0, 6);
}

function drawGlowDot(x, y, radius, alpha, warmth) {
  const glowRadius = radius * 3.4;
  const grad = waterCtx.createRadialGradient(x, y, 0, x, y, glowRadius);
  const coreColor = warmth > 0.65 ? "255, 232, 214" : "255, 224, 240";
  const midColor = warmth > 0.65 ? "255, 194, 218" : "255, 168, 214";

  grad.addColorStop(0, `rgba(${coreColor}, ${Math.min(1, alpha * 1.25)})`);
  grad.addColorStop(0.32, `rgba(${midColor}, ${alpha * 0.62})`);
  grad.addColorStop(1, "rgba(255, 150, 205, 0)");

  waterCtx.fillStyle = grad;
  waterCtx.beginPath();
  waterCtx.arc(x, y, glowRadius, 0, Math.PI * 2);
  waterCtx.fill();
}

function drawParticles(time, delta) {
  const seconds = time * 0.001;
  particles.forEach((p) => {
    if (!reducedMotion) {
      p.y -= p.speed * delta * 0.014;
      p.x += Math.sin(seconds * 0.42 + p.phase) * 0.24 + Math.cos(seconds * 0.24 + p.y * 0.01) * 0.12;
      if (p.y < -8) {
        p.y = height + 8;
        p.x = Math.random() * width;
      }
      if (p.x < -8) p.x = width + 8;
      if (p.x > width + 8) p.x = -8;
    }

    let response = 0;
    if (pointer.active) {
      const dx = p.x - pointer.x;
      const dy = p.y - pointer.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 135) {
        response = 1 - dist / 135;
        if (!reducedMotion && dist > 1) {
          p.x += (dx / dist) * response * 0.35;
          p.y += (dy / dist) * response * 0.25;
        }
      }
    }

    const twinkle = reducedMotion ? 1 : 0.65 + 0.35 * Math.sin(seconds * 1.85 + p.phase);
    const alpha = (p.alpha + response * 0.42) * twinkle;
    const parallaxX = p.x - tiltX * (p.depth || 0.5) * 18;
    const parallaxY = p.y - tiltY * (p.depth || 0.5) * 14;
    drawGlowDot(parallaxX, parallaxY, p.radius + response * 0.85, alpha, p.warmth);
  });

  for (let i = burstParticles.length - 1; i >= 0; i -= 1) {
    const bp = burstParticles[i];
    bp.life += delta;
    if (bp.life >= bp.maxLife) {
      burstParticles.splice(i, 1);
      continue;
    }
    const progress = bp.life / bp.maxLife;
    bp.x += bp.vx * (delta * 0.06);
    bp.y += bp.vy * (delta * 0.06);
    bp.vx *= 0.985;
    bp.vy = bp.vy * 0.985 - 0.004;

    const alpha = (1 - progress) * (1 - progress) * 0.78;
    drawGlowDot(bp.x, bp.y, bp.radius * (1 - progress * 0.35), alpha, bp.warmth);
  }
}

function drawRipples(delta) {
  for (let i = ripples.length - 1; i >= 0; i -= 1) {
    const ripple = ripples[i];
    ripple.age += delta / 2450;
    if (ripple.age >= 1) {
      ripples.splice(i, 1);
      continue;
    }

    const progress = ripple.age;
    const baseAlpha = glState.ready ? 0.11 : 0.22;
    const alpha = (1 - progress) ** 2.2 * baseAlpha * ripple.strength;
    const radius = 10 + progress * Math.min(width, height) * 0.34;

    waterCtx.beginPath();
    waterCtx.strokeStyle = `rgba(255, 206, 229, ${alpha})`;
    waterCtx.lineWidth = 0.75 + (1 - progress) * 1.05;
    waterCtx.shadowBlur = 12;
    waterCtx.shadowColor = `rgba(248, 162, 204, ${alpha * 1.2})`;
    waterCtx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2);
    waterCtx.stroke();

    waterCtx.beginPath();
    waterCtx.strokeStyle = `rgba(255, 238, 246, ${alpha * 0.45})`;
    waterCtx.lineWidth = 0.6;
    waterCtx.arc(ripple.x, ripple.y, radius * 0.88, 0, Math.PI * 2);
    waterCtx.stroke();
  }
  waterCtx.shadowBlur = 0;
}

function animate(time) {
  const delta = lastFrame ? Math.min(time - lastFrame, 40) : 16.67;
  lastFrame = time;

  updateMotion(time, delta);
  renderWebGL(time);

  waterCtx.clearRect(0, 0, width, height);
  drawParticles(time, delta);
  drawRipples(delta);

  pointer.vx *= 0.88;
  pointer.vy *= 0.88;
  requestAnimationFrame(animate);
}

window.addEventListener("resize", () => {
  resizeCanvases();
  seedParticles();
});
window.addEventListener("pointermove", onPointerMove, { passive: true });
window.addEventListener("pointerdown", onPointerDown, { passive: true });
window.addEventListener("pointerup", onPointerUp, { passive: true });
window.addEventListener("pointercancel", onPointerUp, { passive: true });
window.addEventListener("blur", onPointerLeave);
document.documentElement.addEventListener("mouseleave", onPointerLeave);

if (image.complete && image.naturalWidth) {
  initWebGL();
} else {
  image.addEventListener("load", initWebGL, { once: true });
}

resizeCanvases();
seedParticles();
requestAnimationFrame(animate);
