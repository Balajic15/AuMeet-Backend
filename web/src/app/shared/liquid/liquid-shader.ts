/**
 * The ambient backdrop, kept calm on purpose: a few large, soft glows (brand green, teal, a touch of violet)
 * drifting slowly over near-black, bent by one gentle low-frequency warp so the light feels liquid rather than
 * busy. A glass lens follows the pointer on a spring (refraction with per-channel offsets = chromatic
 * aberration, a Fresnel rim, a soft glint), and the field yields slightly in the pointer's wake.
 * One full-screen pass: no textures, no extra draw calls.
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

// Three octaves only: broad, smooth undulation – no fine detail to read as noise.
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 3; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}

const vec3 BASE   = vec3(0.010, 0.012, 0.016);
const vec3 GREEN  = vec3(0.239, 0.949, 0.694);
const vec3 TEAL   = vec3(0.060, 0.470, 0.640);
const vec3 VIOLET = vec3(0.330, 0.260, 0.900);

vec3 glow(vec2 p, vec2 c, float r, vec3 col) {
  vec2 d = p - c;
  return col * exp(-dot(d, d) / (r * r));
}

// The light field at p (aspect-corrected, y up).
vec3 field(vec2 p) {
  float a = uRes.x / uRes.y;
  float t = uTime * 0.05;
  // one gentle liquid warp
  vec2 w = vec2(fbm(p * 0.65 + vec2(0.0, t * 0.6)), fbm(p * 0.65 + vec2(7.3, -t * 0.5))) - 0.5;
  p += w * 0.32;

  vec3 col = BASE;
  // Light sits toward the top; the lower half, where most content is read, stays quiet.
  col += glow(p, vec2(a * 0.80 + 0.07 * sin(t * 1.1), 1.00 + 0.05 * cos(t * 0.9)), 0.55, GREEN * 0.26);
  col += glow(p, vec2(a * 0.22 + 0.09 * cos(t * 0.7), 1.08 + 0.05 * sin(t * 1.3)), 0.62, TEAL * 0.48);
  col += glow(p, vec2(a * 1.05 + 0.05 * sin(t * 0.8 + 1.0), 0.45 + 0.07 * cos(t * 0.6)), 0.48, VIOLET * 0.20);
  col += glow(p, vec2(a * 0.52 + 0.10 * sin(t * 0.5 + 2.0), 0.78 + 0.05 * sin(t * 0.9)), 0.42, mix(TEAL, GREEN, 0.5) * 0.12);
  return col;
}

void main() {
  float aspect = uRes.x / uRes.y;
  vec2 p = vec2(vUv.x * aspect, vUv.y);
  vec2 m = vec2(uMouse.x * aspect, uMouse.y);
  vec2 d = p - m;
  float dist = length(d);

  // The field yields a little in the pointer's wake.
  float fall = exp(-dist * dist * 12.0);
  vec2 q = p - uVel * fall * 0.035;

  vec3 col = field(q);

  // Glass lens.
  float k = dist / uLensR;
  if (uLens > 0.002 && k < 1.0) {
    float h = sqrt(max(1.0 - k * k, 0.0));            // height of a spherical cap
    vec2 n = (d / max(dist, 1e-4)) * k;                 // surface normal (xy)
    vec2 off = n * (1.0 - h) * 0.06 * uLens;
    vec3 lensCol = vec3(field(q - off * 0.85).r, field(q - off).g, field(q - off * 1.25).b);
    lensCol += mix(TEAL, GREEN, 0.6) * pow(1.0 - h, 3.0) * 0.16;   // Fresnel rim
    float spec = pow(max(dot(normalize(vec3(n, h)), normalize(vec3(-0.45, 0.55, 0.7))), 0.0), 60.0);
    lensCol += vec3(spec * 0.22);
    lensCol *= 1.0 + 0.06 * h;
    float edge = smoothstep(1.0, 0.95, k);              // soft, anti-aliased edge
    col = mix(col, lensCol, edge * uLens);
  }

  // Vignette, gentle tone map, and dither against banding.
  vec2 c = (vUv - 0.5) * vec2(aspect, 1.0);
  col *= smoothstep(1.5, 0.3, length(c) * 1.1);
  col = 1.0 - exp(-col * 1.3);
  col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 255.0 * 1.5;

  gl_FragColor = vec4(col, 1.0);
}
`;
