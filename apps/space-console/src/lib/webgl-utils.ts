// Shared WebGL1 shader lifecycle, pure-ASCII GLSL primitives (Metal & WKWebView ANGLE compliant),
// and voice-level clamping utilities for first-party space-console canvases.

export const FULLSCREEN_QUAD_VERT = [
  'attribute vec2 aPos;',
  'varying vec2 vUv;',
  'void main() {',
  '  vUv = aPos * 0.5 + 0.5;',
  '  gl_Position = vec4(aPos, 0.0, 1.0);',
  '}',
].join('\n');

export const GLSL_HASH_NOISE = [
  'float hash(vec2 p) {',
  '  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);',
  '}',
  'float noise(vec2 p) {',
  '  vec2 i = floor(p);',
  '  vec2 f = fract(p);',
  '  vec2 u = f * f * (3.0 - 2.0 * f);',
  '  return mix(',
  '    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),',
  '    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),',
  '    u.y',
  '  );',
  '}',
].join('\n');

export const GLSL_ROT_CCW = [
  'vec2 rotCCW(vec2 v, float a) {',
  '  float c = cos(a), s = sin(a);',
  '  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);',
  '}',
].join('\n');

function formatGlslFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : `${value}`;
}

export function buildGlslFbm(scale: number, offsetX: number, offsetY: number): string {
  return [
    'float fbm(vec2 p) {',
    '  float v = 0.0;',
    '  float a = 0.5;',
    '  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);',
    '  for (int i = 0; i < 3; i++) {',
    '    v += a * noise(p);',
    `    p = m * p * ${formatGlslFloat(scale)} + vec2(${formatGlslFloat(offsetX)}, ${formatGlslFloat(offsetY)});`,
    '    a *= 0.5;',
    '  }',
    '  return v;',
    '}',
  ].join('\n');
}

export function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function linkProgram(
  gl: WebGLRenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

export function readClampedVoiceLevel(
  controlledLevel: number | undefined,
  channel?: { readonly current: number },
): number {
  const raw = controlledLevel !== undefined ? controlledLevel : channel?.current;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
}
