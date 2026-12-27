import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGlslFbm,
  compileShader,
  FULLSCREEN_QUAD_VERT,
  GLSL_HASH_NOISE,
  GLSL_ROT_CCW,
  linkProgram,
  readClampedVoiceLevel,
} from '../src/lib/webgl-utils';

interface MockWebGLOptions {
  createShaderFailOnTypes?: number[];
  compileFailOnTypes?: number[];
  createProgramFails?: boolean;
  linkFails?: boolean;
}

function createMockWebGL(options: MockWebGLOptions = {}) {
  const VERTEX_SHADER = 0x8b31;
  const FRAGMENT_SHADER = 0x8b30;
  const COMPILE_STATUS = 0x8b81;
  const LINK_STATUS = 0x8b82;

  const events: string[] = [];
  const shaderTypes = new Map<object, number>();
  const shaderSources = new Map<object, string>();
  const deletedShaders: object[] = [];
  const deletedPrograms: object[] = [];
  let shaderSeq = 0;
  let programSeq = 0;

  const gl = {
    VERTEX_SHADER,
    FRAGMENT_SHADER,
    COMPILE_STATUS,
    LINK_STATUS,
    createShader(type: number) {
      events.push(`createShader:${type}`);
      if (options.createShaderFailOnTypes?.includes(type)) {
        return null;
      }
      const shader = { id: ++shaderSeq, type };
      shaderTypes.set(shader, type);
      return shader as unknown as WebGLShader;
    },
    shaderSource(shader: WebGLShader, source: string) {
      events.push(`shaderSource:${(shader as unknown as { id: number }).id}`);
      shaderSources.set(shader as unknown as object, source);
    },
    compileShader(shader: WebGLShader) {
      events.push(`compileShader:${(shader as unknown as { id: number }).id}`);
    },
    getShaderParameter(shader: WebGLShader, pname: number) {
      assert.equal(pname, COMPILE_STATUS);
      const type = shaderTypes.get(shader as unknown as object);
      return !(type !== undefined && options.compileFailOnTypes?.includes(type));
    },
    deleteShader(shader: WebGLShader) {
      events.push(`deleteShader:${(shader as unknown as { id: number }).id}`);
      deletedShaders.push(shader as unknown as object);
    },
    createProgram() {
      events.push('createProgram');
      if (options.createProgramFails) {
        return null;
      }
      return { id: ++programSeq } as unknown as WebGLProgram;
    },
    attachShader(program: WebGLProgram, shader: WebGLShader) {
      events.push(
        `attachShader:${(program as unknown as { id: number }).id}:${(shader as unknown as { id: number }).id}`,
      );
    },
    linkProgram(program: WebGLProgram) {
      events.push(`linkProgram:${(program as unknown as { id: number }).id}`);
    },
    getProgramParameter(_program: WebGLProgram, pname: number) {
      assert.equal(pname, LINK_STATUS);
      return !options.linkFails;
    },
    deleteProgram(program: WebGLProgram) {
      events.push(`deleteProgram:${(program as unknown as { id: number }).id}`);
      deletedPrograms.push(program as unknown as object);
    },
  } as unknown as WebGLRenderingContext;

  return { gl, events, shaderSources, deletedShaders, deletedPrograms };
}

test('compileShader returns compiled shader on success and cleans up on failure', () => {
  const ok = createMockWebGL();
  const shader = compileShader(ok.gl, ok.gl.VERTEX_SHADER, FULLSCREEN_QUAD_VERT);
  assert.ok(shader);
  assert.equal(ok.deletedShaders.length, 0);
  assert.equal(ok.shaderSources.get(shader as unknown as object), FULLSCREEN_QUAD_VERT);

  const nullCreate = createMockWebGL({ createShaderFailOnTypes: [0x8b31] });
  assert.equal(compileShader(nullCreate.gl, nullCreate.gl.VERTEX_SHADER, FULLSCREEN_QUAD_VERT), null);
  assert.equal(nullCreate.deletedShaders.length, 0);

  const compileFail = createMockWebGL({ compileFailOnTypes: [0x8b30] });
  assert.equal(compileShader(compileFail.gl, compileFail.gl.FRAGMENT_SHADER, 'bad glsl'), null);
  assert.equal(compileFail.deletedShaders.length, 1);
  assert.deepEqual(compileFail.events, [
    `createShader:${compileFail.gl.FRAGMENT_SHADER}`,
    'shaderSource:1',
    'compileShader:1',
    'deleteShader:1',
  ]);
});

test('linkProgram deletes both shaders immediately after gl.linkProgram on success', () => {
  const mock = createMockWebGL();
  const program = linkProgram(mock.gl, FULLSCREEN_QUAD_VERT, 'void main() {}');
  assert.ok(program);
  assert.equal(mock.deletedShaders.length, 2);
  assert.equal(mock.deletedPrograms.length, 0);

  const linkIdx = mock.events.indexOf('linkProgram:1');
  const deleteVsIdx = mock.events.indexOf('deleteShader:1');
  const deleteFsIdx = mock.events.indexOf('deleteShader:2');
  assert.ok(linkIdx >= 0);
  assert.equal(deleteVsIdx, linkIdx + 1);
  assert.equal(deleteFsIdx, linkIdx + 2);
});

test('linkProgram cleans up shaders and program on compile, createProgram, and link failures', () => {
  // Fragment shader compile failure must delete both the failed FS and the already-compiled VS
  const fsFail = createMockWebGL({ compileFailOnTypes: [0x8b30] });
  assert.equal(linkProgram(fsFail.gl, FULLSCREEN_QUAD_VERT, 'broken fs'), null);
  assert.equal(fsFail.deletedShaders.length, 2);
  assert.equal(fsFail.deletedPrograms.length, 0);

  // Vertex shader compile failure with valid FS must delete both shaders
  const vsFail = createMockWebGL({ compileFailOnTypes: [0x8b31] });
  assert.equal(linkProgram(vsFail.gl, 'broken vs', 'void main() {}'), null);
  assert.equal(vsFail.deletedShaders.length, 2);
  assert.equal(vsFail.deletedPrograms.length, 0);

  // createProgram returning null must delete both compiled shaders
  const createProgFail = createMockWebGL({ createProgramFails: true });
  assert.equal(linkProgram(createProgFail.gl, FULLSCREEN_QUAD_VERT, 'void main() {}'), null);
  assert.equal(createProgFail.deletedShaders.length, 2);
  assert.equal(createProgFail.deletedPrograms.length, 0);

  // Link failure must delete both shaders immediately after linkProgram and delete the program
  const linkFail = createMockWebGL({ linkFails: true });
  assert.equal(linkProgram(linkFail.gl, FULLSCREEN_QUAD_VERT, 'void main() {}'), null);
  assert.equal(linkFail.deletedShaders.length, 2);
  assert.equal(linkFail.deletedPrograms.length, 1);
  const linkIdx = linkFail.events.indexOf('linkProgram:1');
  assert.equal(linkFail.events[linkIdx + 1], 'deleteShader:1');
  assert.equal(linkFail.events[linkIdx + 2], 'deleteShader:2');
  assert.equal(linkFail.events[linkIdx + 3], 'deleteProgram:1');
});

test('shared GLSL snippets are pure ASCII and buildGlslFbm emits exact per-shader constants', () => {
  const isPureAscii = (s: string) => /^[\x00-\x7f]*$/.test(s);

  assert.ok(isPureAscii(FULLSCREEN_QUAD_VERT));
  assert.match(FULLSCREEN_QUAD_VERT, /attribute vec2 aPos;/);
  assert.match(FULLSCREEN_QUAD_VERT, /varying vec2 vUv;/);
  assert.match(FULLSCREEN_QUAD_VERT, /gl_Position = vec4\(aPos, 0\.0, 1\.0\);/);

  assert.ok(isPureAscii(GLSL_HASH_NOISE));
  assert.match(GLSL_HASH_NOISE, /float hash\(vec2 p\)/);
  assert.match(GLSL_HASH_NOISE, /float noise\(vec2 p\)/);

  assert.ok(isPureAscii(GLSL_ROT_CCW));
  assert.match(GLSL_ROT_CCW, /vec2 rotCCW\(vec2 v, float a\)/);

  const orbFbm = buildGlslFbm(2.02, 1.7, 9.2);
  assert.ok(isPureAscii(orbFbm));
  assert.match(orbFbm, /float fbm\(vec2 p\)/);
  assert.match(orbFbm, /p = m \* p \* 2\.02 \+ vec2\(1\.7, 9\.2\);/);

  const horizonFbm = buildGlslFbm(2.03, 2.7, 6.1);
  assert.ok(isPureAscii(horizonFbm));
  assert.match(horizonFbm, /float fbm\(vec2 p\)/);
  assert.match(horizonFbm, /p = m \* p \* 2\.03 \+ vec2\(2\.7, 6\.1\);/);

  // Whole-number arguments still emit valid GLSL float literals
  const intFbm = buildGlslFbm(2, 1, 3);
  assert.match(intFbm, /p = m \* p \* 2\.0 \+ vec2\(1\.0, 3\.0\);/);
});

test('readClampedVoiceLevel prefers controlledLevel, falls back to channel, clamps [0, 1], and handles non-finite inputs', () => {
  assert.equal(readClampedVoiceLevel(undefined, undefined), 0);
  assert.equal(readClampedVoiceLevel(0.42, { current: 0.9 }), 0.42);
  assert.equal(readClampedVoiceLevel(0, { current: 0.8 }), 0);
  assert.equal(readClampedVoiceLevel(undefined, { current: 0.65 }), 0.65);

  // Clamping out-of-range finite values
  assert.equal(readClampedVoiceLevel(-0.5, { current: 0.5 }), 0);
  assert.equal(readClampedVoiceLevel(1.75, { current: 0.2 }), 1);
  assert.equal(readClampedVoiceLevel(undefined, { current: -2 }), 0);
  assert.equal(readClampedVoiceLevel(undefined, { current: 3.5 }), 1);

  // Non-finite controlledLevel does not fall back to channel and returns 0
  assert.equal(readClampedVoiceLevel(Number.NaN, { current: 0.7 }), 0);
  assert.equal(readClampedVoiceLevel(Number.POSITIVE_INFINITY, { current: 0.7 }), 0);
  assert.equal(readClampedVoiceLevel(Number.NEGATIVE_INFINITY, { current: 0.7 }), 0);

  // Non-finite channel values return 0
  assert.equal(readClampedVoiceLevel(undefined, { current: Number.NaN }), 0);
  assert.equal(readClampedVoiceLevel(undefined, { current: Number.POSITIVE_INFINITY }), 0);
  assert.equal(readClampedVoiceLevel(undefined, { current: Number.NEGATIVE_INFINITY }), 0);
});
