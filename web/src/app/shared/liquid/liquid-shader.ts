/**
 * The ambient backdrop: a slow, domain-warped aurora (brand green, teal, a little violet) over near-black,
 * a glass lens that follows the pointer on a spring (refraction with per-channel offsets = chromatic
 * aberration, a Fresnel rim and a specular glint), a liquid swirl in the pointer's wake, and sparse drifting
 * particles. Everything is one full-screen pass: no textures, no extra draw calls.
 */
export const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const FRAG = /* glsl */ `
precision highp float;

uniform float uTime;
uniform vec2 uRes;      // drawing-buffer size in px
uniform vec2 uMouse;    // 0..1, y up (spring-smoothed)
uniform vec2 uVel;      // pointer velocity, screen-heights per second (spring-smoothed)
uniform float uLens;    // 0..1 lens visibility
uniform float uLensR;   // lens radius in screen heights
varying vec2 vUv;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}

const vec3 BASE   = vec3(0.010, 0.013, 0.018);
const vec3 GREEN  = vec3(0.239, 0.949, 0.694);
const vec3 TEAL   = vec3(0.060, 0.470, 0.640);
const vec3 VIOLET = vec3(0.330, 0.260, 0.900);

// The aurora at point p (aspect-corrected, y up).
vec3 field(vec2 p) {
  float t = uTime * 0.03;
  vec2 q = vec2(fbm(p * 1.05 + vec2(0.0, t)), fbm(p * 1.05 + vec2(5.2, -t * 0.8) + 1.3));
  vec2 r = vec2(fbm(p * 1.35 + 3.0 * q + vec2(1.7, 9.2) + t * 1.3),
                fbm(p * 1.35 + 3.0 * q + vec2(8.3, 2.8) - t));
  float f = fbm(p * 1.15 + 2.4 * r);

  // Light gathers toward the top and the right, so the content side of the page stays calm.
  float reach = smoothstep(-0.25, 1.15, p.y * 0.9 + (p.x / max(uRes.x / uRes.y, 1.0)) * 0.35);

  vec3 col = BASE;
  col += TEAL * smoothstep(0.38, 0.95, f) * 0.55;
  col += VIOLET * smoothstep(0.55, 1.05, length(q)) * 0.26;
  col += GREEN * pow(smoothstep(0.42, 0.92, r.x * f * 1.55), 2.2) * 0.55;
  return mix(BASE, col, 0.35 + 0.65 * reach);
}

float particles(vec2 p) {
  float acc = 0.0;
  for (int l = 0; l < 2; l++) {
    float fl = float(l);
    float sc = 13.0 + fl * 11.0;
    vec2 g = p * sc + vec2(0.0, -uTime * (0.05 + 0.03 * fl) * sc * 0.12);
    vec2 id = floor(g);
    vec2 f = fract(g) - 0.5;
    float h = hash(id + fl * 17.0);
    if (h > 0.88) {
      vec2 o = vec2(hash(id + 3.1), hash(id + 7.7)) - 0.5;
      float d = length(f - o * 0.7);
      float tw = 0.45 + 0.55 * sin(uTime * (0.5 + h) + h * 40.0);
      acc += smoothstep(0.07, 0.0, d) * tw * (l == 0 ? 0.9 : 0.5);
    }
  }
  return acc;
}

void main() {
  float aspect = uRes.x / uRes.y;
  vec2 p = vec2(vUv.x * aspect, vUv.y);
  vec2 m = vec2(uMouse.x * aspect, uMouse.y);
  vec2 d = p - m;
  float dist = length(d);

  // Liquid wake: the field is pushed along the pointer's motion and swirled around it.
  float speed = length(uVel);
  float fall = exp(-dist * dist * 10.0);
  vec2 q = p - uVel * fall * 0.06 + vec2(-d.y, d.x) * fall * min(speed, 3.0) * 0.08;

  vec3 col = field(q);

  // Glass lens.
  float k = dist / uLensR;
  if (uLens > 0.002 && k < 1.0) {
    float h = sqrt(max(1.0 - k * k, 0.0));            // height of a spherical cap
    vec2 n = (d / max(dist, 1e-4)) * k;                 // surface normal (xy)
    vec2 off = n * (1.0 - h) * 0.085 * uLens;
    vec3 lensCol = vec3(field(q - off * 0.85).r, field(q - off).g, field(q - off * 1.3).b);
    float fres = pow(1.0 - h, 3.0);
    lensCol += mix(TEAL, GREEN, 0.6) * fres * 0.35;
    float spec = pow(max(dot(normalize(vec3(n, h)), normalize(vec3(-0.45, 0.55, 0.7))), 0.0), 48.0);
    lensCol += vec3(spec * 0.45);
    lensCol *= 1.0 + 0.10 * h;
    float edge = smoothstep(1.0, 0.965, k);             // anti-aliased rim
    col = mix(col, lensCol, edge * uLens);
  }

  col += mix(vec3(0.75, 1.0, 0.92), GREEN, 0.3) * particles(p) * 0.22;

  // Vignette, gentle tone map, and dither against banding.
  vec2 c = (vUv - 0.5) * vec2(aspect, 1.0);
  col *= smoothstep(1.45, 0.25, length(c) * 1.15);
  col = 1.0 - exp(-col * 1.25);
  col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 255.0 * 1.5;

  gl_FragColor = vec4(col, 1.0);
}
`;
